use std::ffi::{c_void, OsStr, OsString};
use std::fs::{File, OpenOptions};
use std::io;
use std::mem::{offset_of, size_of, size_of_val};
use std::net::Ipv4Addr;
use std::os::windows::ffi::{OsStrExt, OsStringExt};
use std::os::windows::fs::OpenOptionsExt;
use std::os::windows::io::{AsHandle, AsRawHandle, BorrowedHandle, FromRawHandle, OwnedHandle};
use std::path::{Path, PathBuf};
use std::ptr::{null, null_mut};

use sha2::{Digest, Sha256};
use windows_sys::Win32::Foundation::{
    ERROR_INSUFFICIENT_BUFFER, HANDLE, WAIT_OBJECT_0, WAIT_TIMEOUT,
};
use windows_sys::Win32::NetworkManagement::IpHelper::{
    GetExtendedTcpTable, MIB_TCPROW_OWNER_PID, MIB_TCPTABLE_OWNER_PID, TCP_TABLE_OWNER_PID_LISTENER,
};
use windows_sys::Win32::Networking::WinSock::AF_INET;
use windows_sys::Win32::Storage::FileSystem::{
    FileIdInfo, GetFileInformationByHandleEx, FILE_FLAG_OPEN_REPARSE_POINT, FILE_ID_INFO,
    FILE_SHARE_READ,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
    JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation, QueryInformationJobObject,
    SetInformationJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
    InitializeProcThreadAttributeList, OpenProcess, QueryFullProcessImageNameW, ResumeThread,
    TerminateProcess, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_SUSPENDED,
    DETACHED_PROCESS, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROCESS_INFORMATION, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTUPINFOEXW,
};

pub(super) const WAIT_MS: u32 = 15_000;

fn check(result: i32) -> io::Result<()> {
    if result == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

#[derive(Debug, PartialEq, Eq)]
pub(super) struct ImageStamp {
    identity: (u64, [u8; 16]),
    pub(super) digest: [u8; 32],
}

pub(super) fn open_image(path: &Path) -> io::Result<File> {
    use std::os::windows::fs::MetadataExt;
    use windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT;

    // Deny both write and delete sharing until CreateProcessW has loaded the image.
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)?;
    let metadata = file.metadata()?;
    if !metadata.is_file() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::other("fixture image must be a regular file"));
    }
    Ok(file)
}

pub(super) fn stamp(mut file: &File) -> io::Result<ImageStamp> {
    let mut info = FILE_ID_INFO::default();
    // SAFETY: the file is open and info provides a writable FILE_ID_INFO buffer.
    check(unsafe {
        GetFileInformationByHandleEx(
            file.as_raw_handle(),
            FileIdInfo,
            (&mut info as *mut FILE_ID_INFO).cast(),
            size_of::<FILE_ID_INFO>() as u32,
        )
    })?;
    let mut digest = Sha256::new();
    io::copy(&mut file, &mut digest)?;
    Ok(ImageStamp {
        identity: (info.VolumeSerialNumber, info.FileId.Identifier),
        digest: digest.finalize().into(),
    })
}

#[derive(Debug)]
pub(super) enum LaunchError {
    Os(io::Error),
    IdentityChanged,
    DigestChanged,
}

impl From<io::Error> for LaunchError {
    fn from(error: io::Error) -> Self {
        Self::Os(error)
    }
}

impl std::fmt::Display for LaunchError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Os(error) => write!(formatter, "{error}"),
            Self::IdentityChanged => formatter.write_str("fixture file identity changed"),
            Self::DigestChanged => formatter.write_str("fixture SHA-256 changed"),
        }
    }
}

#[derive(Debug)]
pub(super) struct Job(OwnedHandle);

impl Job {
    pub(super) fn new() -> io::Result<Self> {
        // SAFETY: null attributes and name create a private, non-inheritable job.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: CreateJobObjectW returned a newly owned handle.
        let job = Self(unsafe { OwnedHandle::from_raw_handle(handle) });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: this job is open and limits is the specified information type.
        check(unsafe {
            SetInformationJobObject(
                job.0.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            )
        })?;
        Ok(job)
    }

    fn contains(&self, process: BorrowedHandle<'_>) -> io::Result<bool> {
        let mut member = 0;
        // SAFETY: both handles are live and member is a writable BOOL.
        check(unsafe {
            IsProcessInJob(process.as_raw_handle(), self.0.as_raw_handle(), &mut member)
        })?;
        Ok(member != 0)
    }

    pub(super) fn active_pids(&self) -> io::Result<Vec<u32>> {
        // JOBOBJECT_BASIC_PROCESS_ID_LIST with room for every expected fixture and helpers.
        #[repr(C)]
        struct PidList {
            assigned: u32,
            count: u32,
            pids: [usize; 16],
        }
        let mut list = PidList {
            assigned: 0,
            count: 0,
            pids: [0; 16],
        };
        // SAFETY: list matches the variable-length Win32 layout and supplies its full size.
        check(unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicProcessIdList,
                (&mut list as *mut PidList).cast(),
                size_of::<PidList>() as u32,
                null_mut(),
            )
        })?;
        let count = list.count as usize;
        if list.assigned != list.count || count > list.pids.len() {
            return Err(io::Error::other("incomplete fixture job member list"));
        }
        list.pids[..count]
            .iter()
            .map(|&pid| u32::try_from(pid).map_err(|_| io::Error::other("invalid fixture job PID")))
            .collect()
    }

    pub(super) fn verify_images(&self, expected: &[(u32, &Path)]) -> io::Result<()> {
        let pids = self.active_pids()?;
        let mut unexpected = Vec::new();
        for &pid in &pids {
            // SAFETY: only a PID listed by this job is queried, with no process control rights.
            let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
            if handle.is_null() {
                return Err(io::Error::last_os_error());
            }
            // SAFETY: OpenProcess returned a newly owned handle.
            let handle = unsafe { OwnedHandle::from_raw_handle(handle) };
            if !self.contains(handle.as_handle())? {
                return Err(io::Error::other(
                    "queried process is no longer in the fixture job",
                ));
            }
            let image = process_image(handle.as_handle())?;
            if let Some((_, path)) = expected
                .iter()
                .find(|(expected_pid, _)| *expected_pid == pid)
            {
                if image.canonicalize()? != path.canonicalize()? {
                    return Err(io::Error::other(
                        "fixture job member image differs from the expected copy",
                    ));
                }
            } else {
                unexpected.push(image.file_name().unwrap_or_default().to_os_string());
            }
        }
        if !unexpected.is_empty() || pids.len() != expected.len() {
            return Err(io::Error::other(format!(
                "fixture job membership mismatch; unexpected images: {unexpected:?}"
            )));
        }
        Ok(())
    }

    pub(super) fn accounting(&self) -> io::Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: this job is open and info is the specified output type.
        check(unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut info as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of::<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION>() as u32,
                null_mut(),
            )
        })?;
        Ok(info)
    }
}

fn process_image(handle: BorrowedHandle<'_>) -> io::Result<PathBuf> {
    let mut name = vec![0_u16; 32_768];
    let mut length = name.len() as u32;
    // SAFETY: the live query handle and writable UTF-16 buffer meet the API's requirements.
    check(unsafe {
        QueryFullProcessImageNameW(
            handle.as_raw_handle(),
            PROCESS_NAME_WIN32,
            name.as_mut_ptr(),
            &mut length,
        )
    })?;
    Ok(PathBuf::from(OsString::from_wide(&name[..length as usize])))
}

struct JobAttributeList {
    // Keep the aligned buffer alive until DeleteProcThreadAttributeList runs.
    _buffer: Vec<usize>,
    ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl JobAttributeList {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        // SAFETY: a null list with a live size pointer queries the allocation size.
        let result = unsafe { InitializeProcThreadAttributeList(null_mut(), 1, 0, &mut size) };
        let error = io::Error::last_os_error();
        if result != 0
            || error.raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
            || size == 0
        {
            return Err(io::Error::other("cannot size process attribute list"));
        }
        let mut buffer = vec![0_usize; size.div_ceil(size_of::<usize>())];
        let ptr = buffer.as_mut_ptr().cast();
        // SAFETY: the aligned buffer holds at least size bytes.
        check(unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &mut size) })?;
        Ok(Self {
            _buffer: buffer,
            ptr,
        })
    }
}

impl Drop for JobAttributeList {
    fn drop(&mut self) {
        // SAFETY: the list was initialized and its backing buffer is still live.
        unsafe { DeleteProcThreadAttributeList(self.ptr) };
    }
}

#[derive(Debug)]
pub(super) struct Process {
    handle: OwnedHandle,
    // A child host can use its running image to anchor the worker's digest.
    _image_lock: File,
    pub(super) pid: u32,
}

impl Process {
    pub(super) fn exit_status(&self, timeout_ms: u32) -> io::Result<Option<u32>> {
        // SAFETY: the handle is owned and refers to this launched process.
        match unsafe { WaitForSingleObject(self.handle.as_raw_handle(), timeout_ms) } {
            WAIT_TIMEOUT => Ok(None),
            WAIT_OBJECT_0 => {
                let mut code = 0;
                // SAFETY: the handle is live and code is a writable DWORD.
                check(unsafe { GetExitCodeProcess(self.handle.as_raw_handle(), &mut code) })?;
                Ok(Some(code))
            }
            _ => Err(io::Error::last_os_error()),
        }
    }

    pub(super) fn wait(&self) -> io::Result<u32> {
        self.exit_status(WAIT_MS)?
            .ok_or_else(|| io::Error::new(io::ErrorKind::TimedOut, "fixture did not exit"))
    }

    pub(super) fn terminate(&self, code: u32) -> io::Result<()> {
        // SAFETY: the handle came from our own CreateProcessW call, never from a PID lookup.
        check(unsafe { TerminateProcess(self.handle.as_raw_handle(), code) })
    }
}

pub(super) fn launch(
    image: &Path,
    trusted: &ImageStamp,
    role: &str,
    job: &Job,
) -> Result<Process, LaunchError> {
    let cwd = image.parent().expect("fixture image directory");
    let wide = |text: &OsStr| text.encode_wide().chain([0]).collect::<Vec<_>>();
    let application = wide(image.as_os_str());
    let cwd = wide(cwd.as_os_str());
    // argv[0] is a fixed basename. The fully qualified application is explicit.
    let mut command = wide(OsStr::new(&format!(
        "m1-process-fixture.exe --exact {role} --ignored"
    )));
    let handles: [HANDLE; 1] = [job.0.as_raw_handle()];
    let attributes = JobAttributeList::new()?;
    // SAFETY: the job and handles array outlive attributes and CreateProcessW.
    check(unsafe {
        UpdateProcThreadAttribute(
            attributes.ptr,
            0,
            PROC_THREAD_ATTRIBUTE_JOB_LIST as usize,
            handles.as_ptr().cast(),
            size_of_val(&handles),
            null_mut(),
            null(),
        )
    })?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.lpAttributeList = attributes.ptr;
    let mut info = PROCESS_INFORMATION::default();

    let locked = open_image(image)?;
    let current = stamp(&locked)?;
    if current.identity != trusted.identity {
        return Err(LaunchError::IdentityChanged);
    }
    if current.digest != trusted.digest {
        return Err(LaunchError::DigestChanged);
    }

    // Detached startup avoids the conhost.exe helper observed with CREATE_NO_WINDOW.
    // SAFETY: all input buffers and the writable PROCESS_INFORMATION are live.
    // The kernel assigns the job during creation, with no inherited handles.
    check(unsafe {
        CreateProcessW(
            application.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            0,
            CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT | DETACHED_PROCESS,
            null(),
            cwd.as_ptr(),
            (&startup as *const STARTUPINFOEXW).cast(),
            &mut info,
        )
    })?;
    // SAFETY: successful creation returns both handles owned by this caller.
    let process = Process {
        handle: unsafe { OwnedHandle::from_raw_handle(info.hProcess) },
        _image_lock: locked,
        pid: info.dwProcessId,
    };
    let thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
    let resume = (|| {
        if !job.contains(process.handle.as_handle())? {
            return Err(io::Error::other(
                "suspended fixture lacks its exact job membership",
            ));
        }
        // SAFETY: this is the initial thread returned by CreateProcessW.
        match unsafe { ResumeThread(thread.as_raw_handle()) } {
            1 => Ok(()),
            u32::MAX => Err(io::Error::last_os_error()),
            _ => Err(io::Error::other("unexpected fixture thread suspend count")),
        }
    })();
    if let Err(error) = resume {
        // Direct handle cleanup covers even unexpected failure of membership verification.
        process
            .terminate(1)
            .and_then(|()| process.wait().map(|_| ()))
            .map_err(|cleanup| {
                io::Error::other(format!("{error}; fixture cleanup failed: {cleanup}"))
            })?;
        return Err(error.into());
    }
    Ok(process)
}

#[derive(Debug, PartialEq, Eq)]
pub(super) enum Listener {
    Missing,
    Owned,
    WrongOwner,
}

pub(super) fn listener(port: u16, pid: u32) -> io::Result<Listener> {
    let mut size = 0_u32;
    let mut buffer = Vec::<u32>::new();
    let rows_offset = offset_of!(MIB_TCPTABLE_OWNER_PID, table);
    debug_assert_eq!(
        std::mem::align_of::<MIB_TCPROW_OWNER_PID>(),
        std::mem::align_of::<u32>()
    );
    for _ in 0..8 {
        let ptr: *mut c_void = if buffer.is_empty() {
            null_mut()
        } else {
            buffer.as_mut_ptr().cast()
        };
        // SAFETY: the buffer is either null for sizing or holds at least size bytes.
        let result = unsafe {
            GetExtendedTcpTable(
                ptr,
                &mut size,
                0,
                u32::from(AF_INET),
                TCP_TABLE_OWNER_PID_LISTENER,
                0,
            )
        };
        match result {
            ERROR_INSUFFICIENT_BUFFER => {
                buffer.resize((size as usize).div_ceil(size_of::<u32>()), 0);
            }
            0 => {
                let Some(&count) = buffer.first() else {
                    return Err(io::Error::other("TCP table lacks its entry count"));
                };
                let available = (size as usize).min(size_of_val(buffer.as_slice()));
                if count as usize
                    > available.saturating_sub(rows_offset) / size_of::<MIB_TCPROW_OWNER_PID>()
                    || available < rows_offset
                {
                    return Err(io::Error::other("truncated TCP listener table"));
                }
                // SAFETY: row bounds were verified against the initialized aligned buffer.
                let rows = unsafe {
                    std::slice::from_raw_parts(
                        ptr.cast::<u8>()
                            .add(rows_offset)
                            .cast::<MIB_TCPROW_OWNER_PID>(),
                        count as usize,
                    )
                };
                let mut listener = Listener::Missing;
                for row in rows {
                    if row.dwLocalAddr.to_ne_bytes() == Ipv4Addr::LOCALHOST.octets()
                        && u16::from_be(row.dwLocalPort as u16) == port
                    {
                        if row.dwOwningPid != pid {
                            return Ok(Listener::WrongOwner);
                        }
                        listener = Listener::Owned;
                    }
                }
                return Ok(listener);
            }
            error => return Err(io::Error::from_raw_os_error(error as i32)),
        }
    }
    Err(io::Error::other("TCP listener table did not stabilize"))
}
