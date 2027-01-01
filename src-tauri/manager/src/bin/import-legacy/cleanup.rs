use super::{
    check_idle, checked_info, normalized, pin_record, pinned_file, require_absent, wide, Directory,
    Result, LIMITS, RECORDS,
};
use sha2::{Digest, Sha256};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Seek, SeekFrom};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::AsRawHandle;
use std::path::Path;
use windows_sys::Win32::Foundation::{GENERIC_READ, HANDLE, INVALID_HANDLE_VALUE, WAIT_TIMEOUT};
use windows_sys::Win32::Storage::FileSystem::{
    FileDispositionInfo, FindCloseChangeNotification, FindFirstChangeNotificationW,
    SetFileInformationByHandle, DELETE, FILE_ATTRIBUTE_READONLY, FILE_DISPOSITION_INFO,
    FILE_NOTIFY_CHANGE_DIR_NAME, FILE_NOTIFY_CHANGE_FILE_NAME,
};
use windows_sys::Win32::System::Threading::WaitForSingleObject;

pub(super) struct LegacyRecord {
    pub(super) file: File,
    pub(super) digest: [u8; 32],
    can_delete: bool,
}

impl LegacyRecord {
    pub(super) fn open(path: &Path) -> Result<Option<Self>> {
        // Exclusive data access also excludes compatible readers that could defer deletion.
        // Never close a read-only pin to retry by path after consent.
        let mut options = OpenOptions::new();
        options.access_mode(GENERIC_READ | DELETE).share_mode(0);
        let (file, can_delete) = match pin_record(path, &mut options) {
            Ok(file) => (file, true),
            Err(_) => match pinned_file(path) {
                Ok(file) => (file, false),
                Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
                Err(_) => return Err("LEGACY_READ_FAILED"),
            },
        };
        Ok(Some(Self {
            file,
            digest: [0; 32],
            can_delete,
        }))
    }

    fn verify(&self, path: &Path, limit: u64) -> Result<()> {
        if !self.can_delete {
            return Err("LEGACY_CLEANUP_ACCESS");
        }
        let changed = "LEGACY_CLEANUP_SOURCE_CHANGED";
        let info = checked_info(&self.file, false).map_err(|_| changed)?;
        if info.dwFileAttributes & FILE_ATTRIBUTE_READONLY != 0 {
            return Err("LEGACY_CLEANUP_ACCESS");
        }
        if normalized(&self.file, false).map_err(|_| changed)? != path {
            return Err(changed);
        }
        let mut file = &self.file;
        file.seek(SeekFrom::Start(0)).map_err(|_| changed)?;
        (ciphertext_digest(file, limit).map_err(|_| changed)? == self.digest)
            .then_some(())
            .ok_or(changed)
    }
}

pub(super) fn ciphertext_digest(file: &File, limit: u64) -> io::Result<[u8; 32]> {
    let mut input = BufReader::with_capacity(64 * 1024, file.take(limit + 1));
    let mut digest = Sha256::new();
    let len = io::copy(&mut input, &mut digest)?;
    if len == 0 || len > limit {
        return Err(super::unsafe_path());
    }
    Ok(digest.finalize().into())
}

pub(super) enum Confirmation {
    Keep,
    Delete,
    Unavailable,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum RecordStatus {
    Absent,
    Present,
    Unknown,
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Cleanup {
    Kept,
    Removed,
    Unfinished(&'static str, [Option<RecordStatus>; 2]),
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum MigrationError {
    Code(&'static str),
    DestinationRollbackFailed([Option<RecordStatus>; 2]),
}

impl From<&'static str> for MigrationError {
    fn from(code: &'static str) -> Self {
        Self::Code(code)
    }
}

// The store directory is pinned by the caller, but its entries can still change.
struct StoreChanges(HANDLE);

impl StoreChanges {
    fn watch(store_root: &Path) -> Result<Self> {
        let path = wide(store_root);
        // SAFETY: The absolute store path is null-terminated and live for the call.
        let handle = unsafe {
            FindFirstChangeNotificationW(
                path.as_ptr(),
                1,
                FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME,
            )
        };
        if handle == INVALID_HANDLE_VALUE {
            return Err("DESTINATION_VERIFY_FAILED");
        }
        Ok(Self(handle))
    }

    fn require_quiet(&self) -> Result<()> {
        // SAFETY: The notification handle remains open for the nonblocking wait.
        let status = unsafe { WaitForSingleObject(self.0, 0) };
        // Do not reset the notification. A change at any point blocks cleanup.
        (status == WAIT_TIMEOUT)
            .then_some(())
            .ok_or("DESTINATION_VERIFY_FAILED")
    }
}

impl Drop for StoreChanges {
    fn drop(&mut self) {
        // SAFETY: This is the notification handle owned by this guard.
        unsafe { FindCloseChangeNotification(self.0) };
    }
}

pub(super) fn after_import(
    source: &Directory,
    store_root: &Path,
    records: [Option<LegacyRecord>; 2],
    confirmation: Confirmation,
    verify_destination: impl Fn() -> Result<()>,
    set: impl FnMut(&File, bool) -> bool,
) -> Result<Cleanup, MigrationError> {
    match confirmation {
        Confirmation::Keep => Ok(Cleanup::Kept),
        Confirmation::Unavailable => finish(
            source,
            records,
            Err(MarkFailure::Cleanup("LEGACY_CLEANUP_CONFIRMATION_FAILED")),
        ),
        Confirmation::Delete => {
            let changes = StoreChanges::watch(store_root)?;
            let verify = || {
                verify_destination()?;
                changes.require_quiet()
            };
            let source_check = preflight(source, &records);
            verify()?;
            let result = source_check
                .map_err(MarkFailure::Cleanup)
                .and_then(|()| mark_records(&records, set, verify));
            finish(source, records, result)
        }
    }
}

fn preflight(source: &Directory, records: &[Option<LegacyRecord>; 2]) -> Result<()> {
    let changed = "LEGACY_CLEANUP_SOURCE_CHANGED";
    for (path, directory) in source.path.ancestors().zip(source._pins.iter().rev()) {
        if normalized(directory, true).map_err(|_| changed)? != path {
            return Err(changed);
        }
    }
    for (index, record) in records.iter().enumerate() {
        let path = source.path.join(RECORDS[index]);
        match record {
            Some(record) => record.verify(&path, LIMITS[index])?,
            None => require_absent(&path, changed)?,
        }
    }
    check_idle(&source.path).map_err(|_| "LEGACY_CLEANUP_SOURCE_BUSY")
}

pub(super) fn set_disposition(file: &File, delete: bool) -> bool {
    let info = FILE_DISPOSITION_INFO { DeleteFile: delete };
    // SAFETY: The pin remains open and info matches the requested information class.
    (unsafe {
        SetFileInformationByHandle(
            file.as_raw_handle(),
            FileDispositionInfo,
            (&info as *const FILE_DISPOSITION_INFO).cast(),
            std::mem::size_of_val(&info) as u32,
        )
    }) != 0
}

enum MarkFailure {
    Cleanup(&'static str),
    Destination(&'static str),
    DestinationRollback,
}

fn mark_records(
    records: &[Option<LegacyRecord>; 2],
    mut set: impl FnMut(&File, bool) -> bool,
    verify_destination: impl FnOnce() -> Result<()>,
) -> Result<(), MarkFailure> {
    let mut marked = 0;
    for record in records.iter().flatten() {
        if !set(&record.file, true) {
            break;
        }
        marked += 1;
    }

    let mut withdraw = || {
        let mut withdrawn = true;
        for record in records.iter().flatten().take(marked) {
            withdrawn &= set(&record.file, false);
        }
        withdrawn
    };
    // Check once for the whole batch while every successful mark is still reversible.
    let (verified, withdrawn) = if marked == records.iter().flatten().count() {
        let verified = verify_destination();
        if verified.is_ok() {
            return Ok(());
        }
        (verified, withdraw())
    } else {
        let withdrawn = withdraw();
        (verify_destination(), withdrawn)
    };
    Err(match (verified, withdrawn) {
        (Err(code), true) => MarkFailure::Destination(code),
        (Err(_), false) => MarkFailure::DestinationRollback,
        (Ok(()), true) => MarkFailure::Cleanup("LEGACY_CLEANUP_MARK_FAILED"),
        (Ok(()), false) => MarkFailure::Cleanup("LEGACY_CLEANUP_ROLLBACK_FAILED"),
    })
}

fn finish(
    source: &Directory,
    records: [Option<LegacyRecord>; 2],
    result: Result<(), MarkFailure>,
) -> Result<Cleanup, MigrationError> {
    let present = records.each_ref().map(Option::is_some);
    drop(records);
    let status = std::array::from_fn(|index| {
        present[index].then(
            || match fs::symlink_metadata(source.path.join(RECORDS[index])) {
                Ok(_) => RecordStatus::Present,
                Err(error) if error.kind() == io::ErrorKind::NotFound => RecordStatus::Absent,
                Err(_) => RecordStatus::Unknown,
            },
        )
    });
    match result {
        Err(MarkFailure::Cleanup(code)) => Ok(Cleanup::Unfinished(code, status)),
        Err(MarkFailure::Destination(code)) => Err(code.into()),
        Err(MarkFailure::DestinationRollback) => {
            Err(MigrationError::DestinationRollbackFailed(status))
        }
        Ok(())
            if status
                .iter()
                .flatten()
                .all(|entry| *entry == RecordStatus::Absent) =>
        {
            Ok(Cleanup::Removed)
        }
        Ok(()) => Ok(Cleanup::Unfinished("LEGACY_CLEANUP_UNVERIFIED", status)),
    }
}

#[cfg(not(test))]
pub(super) fn dialog(text: &str, flags: u32) -> i32 {
    use windows_sys::Win32::UI::WindowsAndMessaging::{MessageBoxW, MB_SETFOREGROUND};

    let text = wide(text);
    let title = wide("AliasMode Manager 迁移");
    // SAFETY: Both strings are terminated and the dialog has no owner window.
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            text.as_ptr(),
            title.as_ptr(),
            flags | MB_SETFOREGROUND,
        )
    }
}

#[cfg(not(test))]
pub(super) fn confirm_dialog(present: [bool; 2]) -> Confirmation {
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        IDCANCEL, IDNO, IDYES, MB_DEFBUTTON2, MB_ICONWARNING, MB_YESNOCANCEL,
    };
    let names = RECORDS
        .into_iter()
        .zip(present)
        .filter_map(|(name, exists)| exists.then_some(name))
        .collect::<Vec<_>>()
        .join("\n");
    let prompt = format!(
        "导入已成功，并已读回核验。是否永久删除本次导入的旧配置文件？\n\n{names}\n\n删除后，旧版无法再读取这些配置。旧程序和缓存会保留。\n\n未备份且可能回退，请选“否”。备份后可重新运行导入器。选“否”或取消会保留旧配置，导入仍成功。"
    );
    match dialog(&prompt, MB_YESNOCANCEL | MB_DEFBUTTON2 | MB_ICONWARNING) {
        IDYES => Confirmation::Delete,
        IDNO | IDCANCEL => Confirmation::Keep,
        _ => Confirmation::Unavailable,
    }
}

#[cfg(not(test))]
impl Cleanup {
    pub(super) fn report(self) {
        match self {
            Self::Kept => (),
            Self::Removed => eprintln!("LEGACY_CLEANUP_COMPLETE"),
            Self::Unfinished(code, status) => {
                eprintln!("{code}");
                report_status(
                    "导入已成功，旧配置清理未完成。",
                    code,
                    status,
                    "新版可继续使用。若要回退，请先检查旧配置并用自己的备份恢复缺失文件。",
                );
            }
        }
    }
}

pub(super) const ROLLBACK_CODE: &str = "DESTINATION_VERIFY_ROLLBACK_FAILED";
pub(super) const ROLLBACK_ADVICE: &str =
    "请先检查新版和旧版配置。若要回退，请用自己的备份恢复缺失文件。";

#[cfg(not(test))]
impl MigrationError {
    pub(super) fn report(self) -> &'static str {
        use windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONWARNING;
        match self {
            Self::Code(code) => {
                if code == "DESTINATION_VERIFY_FAILED" {
                    let message = "新版配置核验失败。旧配置未删除。请检查新版配置后再重试。";
                    eprintln!("{message}");
                    dialog(message, MB_ICONWARNING);
                }
                code
            }
            Self::DestinationRollbackFailed(status) => {
                let message = "新版配置核验失败，部分旧配置的删除标记无法撤销。";
                eprintln!("{message}");
                report_status(message, ROLLBACK_CODE, status, ROLLBACK_ADVICE);
                ROLLBACK_CODE
            }
        }
    }
}

fn observed_records(
    status: [Option<RecordStatus>; 2],
) -> impl Iterator<Item = (&'static str, &'static str, &'static str)> {
    RECORDS
        .into_iter()
        .zip(status)
        .filter_map(|(name, status)| {
            let (token, label) = match status? {
                RecordStatus::Absent => ("ABSENT", "文件已不存在"),
                RecordStatus::Present => ("PRESENT", "文件名仍存在"),
                RecordStatus::Unknown => ("UNKNOWN", "无法确认"),
            };
            Some((name, token, label))
        })
}

pub(super) fn status_message(
    header: &str,
    code: &str,
    status: [Option<RecordStatus>; 2],
    advice: &str,
) -> String {
    let mut message = format!("{header}\n{code}\n");
    for (name, _, label) in observed_records(status) {
        message.push_str(&format!("\n{name}  {label}"));
    }
    message.push_str(&format!("\n\n{advice}"));
    message
}

#[cfg(not(test))]
fn report_status(header: &str, code: &str, status: [Option<RecordStatus>; 2], advice: &str) {
    use windows_sys::Win32::UI::WindowsAndMessaging::MB_ICONWARNING;

    for (name, token, _) in observed_records(status) {
        eprintln!("{name} {token}");
    }
    dialog(
        &status_message(header, code, status, advice),
        MB_ICONWARNING,
    );
}

#[cfg(test)]
#[path = "cleanup_tests.rs"]
mod tests;
