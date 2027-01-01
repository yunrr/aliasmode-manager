use std::collections::HashSet;
use std::ffi::c_void;
use std::mem::{offset_of, size_of, size_of_val};
use std::net::{Ipv4Addr, Ipv6Addr, SocketAddr};
use std::os::windows::io::AsRawSocket;
use std::ptr::null_mut;

use socket2::{Domain, Protocol, Socket, Type};
use windows_sys::Win32::Foundation::ERROR_INSUFFICIENT_BUFFER;
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, GetExtendedUdpTable, MIB_TCP6ROW_OWNER_PID, MIB_TCP6TABLE_OWNER_PID,
    MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, MIB_UDP6ROW_OWNER_PID, MIB_UDP6TABLE_OWNER_PID,
    MIB_UDPROW_OWNER_PID, MIB_UDPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
    UDP_TABLE_OWNER_PID,
};
use windows_sys::Win32::Networking::WinSock::{
    setsockopt, AF_INET, AF_INET6, SOL_SOCKET, SO_EXCLUSIVEADDRUSE, WSAEACCES, WSAEADDRINUSE,
};

use super::Deadline;

const MAX_TABLE_BYTES: usize = 16 * 1024 * 1024;

fn rows<R>(
    offset: usize,
    query: impl Fn(*mut c_void, &mut u32) -> u32,
    deadline: &Deadline<'_>,
    mut read: impl FnMut(&R) -> Result<(), &'static str>,
) -> Result<(), &'static str> {
    let mut size = 0;
    let mut storage = Vec::<usize>::new();
    for _ in 0..8 {
        deadline.check("verifyFailed")?;
        let ptr = if storage.is_empty() {
            null_mut()
        } else {
            storage.as_mut_ptr().cast()
        };
        match query(ptr, &mut size) {
            ERROR_INSUFFICIENT_BUFFER if (offset..=MAX_TABLE_BYTES).contains(&(size as usize)) => {
                storage.resize((size as usize).div_ceil(size_of::<usize>()), 0);
            }
            0 if !ptr.is_null() => {
                let available = size as usize;
                if available < offset || available > size_of_val(storage.as_slice()) {
                    return Err("verifyFailed");
                }
                // SAFETY: the owner tables start with one DWORD, and their C rows
                // contain only integer fields. The slice is checked against the buffer.
                let count = unsafe { *ptr.cast::<u32>() } as usize;
                if count > (available - offset) / size_of::<R>() {
                    return Err("verifyFailed");
                }
                let slice = unsafe {
                    std::slice::from_raw_parts(ptr.cast::<u8>().add(offset).cast::<R>(), count)
                };
                for row in slice {
                    read(row)?;
                }
                return deadline.check("verifyFailed");
            }
            _ => return Err("verifyFailed"),
        }
    }
    Err("verifyFailed")
}

fn tcp(family: u16, buffer: *mut c_void, size: &mut u32) -> u32 {
    // SAFETY: rows() supplies sufficient aligned storage or a null sizing pointer.
    unsafe {
        GetExtendedTcpTable(
            buffer,
            size,
            0,
            u32::from(family),
            TCP_TABLE_OWNER_PID_LISTENER,
            0,
        )
    }
}

fn udp(family: u16, buffer: *mut c_void, size: &mut u32) -> u32 {
    // SAFETY: rows() supplies sufficient aligned storage or a null sizing pointer.
    unsafe { GetExtendedUdpTable(buffer, size, 0, u32::from(family), UDP_TABLE_OWNER_PID, 0) }
}

pub(super) fn observe(
    ports: &HashSet<u16>,
    pid: Option<u32>,
    deadline: &Deadline<'_>,
) -> Result<usize, &'static str> {
    let mut seen = HashSet::new();
    let mut observe = |network_port: u32, owner: u32, loopback_tcp: bool| {
        let port = u16::from_be(network_port as u16);
        if ports.contains(&port) {
            let Some(pid) = pid else {
                return Err("occupied");
            };
            if owner != pid || !loopback_tcp || !seen.insert(port) {
                return Err("verifyFailed");
            }
        }
        Ok(())
    };
    rows(
        offset_of!(MIB_TCPTABLE_OWNER_PID, table),
        |buf, size| tcp(AF_INET, buf, size),
        deadline,
        |row: &MIB_TCPROW_OWNER_PID| {
            observe(
                row.dwLocalPort,
                row.dwOwningPid,
                row.dwLocalAddr.to_ne_bytes() == Ipv4Addr::LOCALHOST.octets(),
            )
        },
    )?;
    rows(
        offset_of!(MIB_TCP6TABLE_OWNER_PID, table),
        |buf, size| tcp(AF_INET6, buf, size),
        deadline,
        |row: &MIB_TCP6ROW_OWNER_PID| observe(row.dwLocalPort, row.dwOwningPid, false),
    )?;
    rows(
        offset_of!(MIB_UDPTABLE_OWNER_PID, table),
        |buf, size| udp(AF_INET, buf, size),
        deadline,
        |row: &MIB_UDPROW_OWNER_PID| observe(row.dwLocalPort, row.dwOwningPid, false),
    )?;
    rows(
        offset_of!(MIB_UDP6TABLE_OWNER_PID, table),
        |buf, size| udp(AF_INET6, buf, size),
        deadline,
        |row: &MIB_UDP6ROW_OWNER_PID| observe(row.dwLocalPort, row.dwOwningPid, false),
    )?;
    Ok(seen.len())
}

pub(super) fn preflight(
    ports: &[u16],
    requested: &HashSet<u16>,
    deadline: &Deadline<'_>,
) -> Result<(), &'static str> {
    observe(requested, None, deadline)?;
    for &port in ports {
        for (family, address) in [
            (Domain::IPV4, SocketAddr::from((Ipv4Addr::LOCALHOST, port))),
            (Domain::IPV6, SocketAddr::from((Ipv6Addr::LOCALHOST, port))),
        ] {
            for (kind, protocol) in [(Type::STREAM, Protocol::TCP), (Type::DGRAM, Protocol::UDP)] {
                deadline.check("verifyFailed")?;
                let socket =
                    Socket::new(family, kind, Some(protocol)).map_err(|_| "verifyFailed")?;
                if family == Domain::IPV6 {
                    socket.set_only_v6(true).map_err(|_| "verifyFailed")?;
                }
                let exclusive = 1_i32;
                // SAFETY: the socket is live and exclusive is the correctly sized option value.
                let result = unsafe {
                    setsockopt(
                        socket.as_raw_socket() as usize,
                        SOL_SOCKET,
                        SO_EXCLUSIVEADDRUSE,
                        (&exclusive as *const i32).cast(),
                        size_of::<i32>() as i32,
                    )
                };
                if result != 0 {
                    return Err("verifyFailed");
                }
                // An exclusive bind asks Winsock to enforce reserved ranges and catches
                // sockets that have bound the port but have not started listening.
                if let Err(error) = socket.bind(&address.into()) {
                    return Err(match error.raw_os_error() {
                        Some(WSAEACCES | WSAEADDRINUSE) => "occupied",
                        _ => "verifyFailed",
                    });
                }
            }
        }
    }
    deadline.check("verifyFailed")
}
