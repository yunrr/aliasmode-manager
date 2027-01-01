use super::{deadline::Deadline, fetch};
use crate::model::Api;
use std::net::IpAddr;

#[cfg(windows)]
pub(super) fn resolve(hostname: &str, deadline: &Deadline) -> Api<Vec<IpAddr>> {
    use windows_sys::Win32::NetworkManagement::Dns::{DNS_TYPE_A, DNS_TYPE_AAAA};

    resolve_both(hostname, |name, ipv6| {
        let kind = if ipv6 { DNS_TYPE_AAAA } else { DNS_TYPE_A };
        query(name, kind, deadline)
    })
}

#[cfg(any(windows, test))]
pub(super) fn resolve_both(
    hostname: &str,
    mut query: impl FnMut(&[u16], bool) -> Api<Vec<IpAddr>>,
) -> Api<Vec<IpAddr>> {
    let name: Vec<u16> = hostname
        .encode_utf16()
        .chain([u16::from(b'.'), 0])
        .collect();
    // Resolve both absolute-name families explicitly. Failure of either query
    // (as opposed to a confirmed absence of records) invalidates the whole set.
    let mut addresses = query(&name, false)?;
    addresses.extend(query(&name, true)?);
    Ok(addresses)
}

#[cfg(windows)]
fn query(name: &[u16], kind: u16, deadline: &Deadline) -> Api<Vec<IpAddr>> {
    use std::net::{Ipv4Addr, Ipv6Addr};
    use std::ptr::null_mut;
    use windows_sys::Win32::Foundation::{DNS_INFO_NO_RECORDS, ERROR_SUCCESS};
    use windows_sys::Win32::NetworkManagement::Dns::{
        DnsQuery_W, DNSREC_ANSWER, DNSREC_SECTION, DNS_AAAA_DATA, DNS_A_DATA,
        DNS_QUERY_NO_HOSTS_FILE, DNS_QUERY_NO_LOCAL_NAME, DNS_QUERY_NO_MULTICAST,
        DNS_QUERY_NO_NETBT, DNS_QUERY_TREAT_AS_FQDN, DNS_TYPE_A, DNS_TYPE_AAAA,
    };

    deadline.check().map_err(|_| fetch())?;
    let mut records = Records(null_mut());
    // SAFETY: name is a NUL-terminated normalized absolute name. The output is
    // owned by Records; the unused and reserved arguments are null.
    let status = unsafe {
        DnsQuery_W(
            name.as_ptr(),
            kind,
            DNS_QUERY_TREAT_AS_FQDN
                | DNS_QUERY_NO_HOSTS_FILE
                | DNS_QUERY_NO_LOCAL_NAME
                | DNS_QUERY_NO_NETBT
                | DNS_QUERY_NO_MULTICAST,
            null_mut(),
            &mut records.0,
            null_mut(),
        )
    };
    deadline.check().map_err(|_| fetch())?;
    if status == DNS_INFO_NO_RECORDS as u32 {
        return Ok(Vec::new());
    }
    if status != ERROR_SUCCESS {
        return Err(fetch());
    }
    let mut addresses = Vec::new();
    let mut next = records.0;
    // SAFETY: records owns this Windows-allocated linked list throughout the
    // traversal. A/AAAA have identical layouts in the ANSI and Unicode records.
    while let Some(record) = unsafe { next.as_ref() } {
        deadline.check().map_err(|_| fetch())?;
        next = record.pNext;
        // SAFETY: DW is the bit storage of the record's initialized flags.
        if unsafe { record.Flags.DW } & DNSREC_SECTION != DNSREC_ANSWER
            || !matches!(record.wType, DNS_TYPE_A | DNS_TYPE_AAAA)
        {
            continue;
        }
        if record.wType != kind {
            return Err(fetch());
        }
        // SAFETY: the record type and length select the matching union member.
        let address = unsafe {
            match kind {
                DNS_TYPE_A if usize::from(record.wDataLength) == size_of::<DNS_A_DATA>() => {
                    IpAddr::V4(Ipv4Addr::from(record.Data.A.IpAddress.to_ne_bytes()))
                }
                DNS_TYPE_AAAA if usize::from(record.wDataLength) == size_of::<DNS_AAAA_DATA>() => {
                    IpAddr::V6(Ipv6Addr::from(record.Data.AAAA.Ip6Address.IP6Byte))
                }
                _ => return Err(fetch()),
            }
        };
        addresses.push(address);
    }
    Ok(addresses)
}

#[cfg(windows)]
struct Records(*mut windows_sys::Win32::NetworkManagement::Dns::DNS_RECORDA);

#[cfg(windows)]
impl Drop for Records {
    fn drop(&mut self) {
        use windows_sys::Win32::NetworkManagement::Dns::{DnsFree, DnsFreeRecordList};
        if !self.0.is_null() {
            // SAFETY: the list is the owned output of DnsQuery_W.
            unsafe { DnsFree(self.0.cast(), DnsFreeRecordList) };
        }
    }
}

// The shipped backend is Windows-only. Other targets can still run the pure
// parser and injected transport tests without a platform DNS implementation.
#[cfg(not(windows))]
pub(super) fn resolve(_: &str, _: &Deadline) -> Api<Vec<IpAddr>> {
    Err(fetch())
}
