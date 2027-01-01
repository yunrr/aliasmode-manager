use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::io::{self, PipeReader, Read, Write};
use std::mem::{size_of, size_of_val};
use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle, RawHandle};
use std::path::Path;
use std::ptr::{null, null_mut};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    DuplicateHandle, DUPLICATE_SAME_ACCESS, ERROR_INSUFFICIENT_BUFFER, HANDLE, WAIT_OBJECT_0,
    WAIT_TIMEOUT,
};
use windows_sys::Win32::System::JobObjects::{
    CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
    JobObjectExtendedLimitInformation, QueryInformationJobObject, SetInformationJobObject,
    TerminateJobObject, JOBOBJECT_BASIC_ACCOUNTING_INFORMATION,
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
};
use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
use windows_sys::Win32::System::Threading::{
    CreateProcessW, DeleteProcThreadAttributeList, GetCurrentProcess, GetExitCodeProcess,
    InitializeProcThreadAttributeList, QueryFullProcessImageNameW, ResumeThread, TerminateProcess,
    UpdateProcThreadAttribute, WaitForSingleObject, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT,
    DETACHED_PROCESS, EXTENDED_STARTUPINFO_PRESENT, LPPROC_THREAD_ATTRIBUTE_LIST,
    PROCESS_INFORMATION, PROCESS_NAME_WIN32, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
    PROC_THREAD_ATTRIBUTE_JOB_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
};

use super::image::{dos_path, same_path, wide, Image, RunDir};
use super::{stop_after_startup, Deadline, StartFailure};

fn ok(value: i32) -> io::Result<()> {
    if value == 0 {
        Err(io::Error::last_os_error())
    } else {
        Ok(())
    }
}

struct Job(OwnedHandle);

impl Job {
    fn new() -> io::Result<Self> {
        // SAFETY: null name and attributes make a private, non-inheritable job.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: successful creation returned an owned job handle.
        let job = Self(unsafe { OwnedHandle::from_raw_handle(handle) });
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: the job is live and the buffer matches the requested information class.
        ok(unsafe {
            SetInformationJobObject(
                job.0.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )
        })?;
        Ok(job)
    }

    fn contains(&self, process: &OwnedHandle) -> io::Result<bool> {
        let mut member = 0;
        // SAFETY: both handles are live and member is a writable BOOL.
        ok(unsafe {
            IsProcessInJob(process.as_raw_handle(), self.0.as_raw_handle(), &mut member)
        })?;
        Ok(member != 0)
    }

    fn empty(&self) -> io::Result<bool> {
        let mut accounting = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        // SAFETY: the job is live and the buffer matches the requested information class.
        ok(unsafe {
            QueryInformationJobObject(
                self.0.as_raw_handle(),
                JobObjectBasicAccountingInformation,
                (&mut accounting as *mut JOBOBJECT_BASIC_ACCOUNTING_INFORMATION).cast(),
                size_of_val(&accounting) as u32,
                null_mut(),
            )
        })?;
        Ok(accounting.ActiveProcesses == 0)
    }

    fn terminate(&self) -> io::Result<()> {
        // SAFETY: this is the private job created for this invocation.
        ok(unsafe { TerminateJobObject(self.0.as_raw_handle(), 1) })
    }
}

struct Attributes {
    _storage: Vec<usize>,
    ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
}

impl Attributes {
    fn new() -> io::Result<Self> {
        let mut size = 0;
        // SAFETY: the null list requests the required size.
        let rc = unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut size) };
        if rc != 0
            || io::Error::last_os_error().raw_os_error() != Some(ERROR_INSUFFICIENT_BUFFER as i32)
            || size == 0
            || size > 65_536
        {
            return Err(io::Error::other("invalid process attribute sizing"));
        }
        let mut storage = vec![0_usize; size.div_ceil(size_of::<usize>())];
        let ptr = storage.as_mut_ptr().cast();
        // SAFETY: this aligned allocation holds at least size bytes.
        ok(unsafe { InitializeProcThreadAttributeList(ptr, 2, 0, &mut size) })?;
        Ok(Self {
            _storage: storage,
            ptr,
        })
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        // SAFETY: the initialized list and its storage are still live.
        unsafe { DeleteProcThreadAttributeList(self.ptr) };
    }
}

fn inherit(handle: RawHandle) -> io::Result<OwnedHandle> {
    let mut child = null_mut();
    // SAFETY: the source handle is live in this process and child receives an owned duplicate.
    unsafe {
        let here = GetCurrentProcess();
        ok(DuplicateHandle(
            here,
            handle,
            here,
            &mut child,
            0,
            1,
            DUPLICATE_SAME_ACCESS,
        ))?;
        Ok(OwnedHandle::from_raw_handle(child))
    }
}

fn environment() -> io::Result<Vec<u16>> {
    let mut buf = [0_u16; 1024];
    // SAFETY: buf contains the specified number of writable WCHARs.
    let length = unsafe { GetSystemWindowsDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
    if length == 0 || length >= buf.len() {
        return Err(io::Error::other("missing Windows system directory"));
    }
    Ok("SystemRoot="
        .encode_utf16()
        .chain(buf[..length].iter().copied())
        .chain([0, 0])
        .collect())
}

pub struct Owned {
    job: Job,
    process: OwnedHandle,
    pid: u32,
    member: bool,
    directory: RunDir,
}

impl Owned {
    pub(super) fn pid(&self) -> u32 {
        self.pid
    }

    pub(super) fn running(&self) -> Result<bool, &'static str> {
        // SAFETY: the handle came from this invocation of CreateProcessW and remains open.
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } {
            WAIT_OBJECT_0 => Ok(false),
            WAIT_TIMEOUT => Ok(true),
            _ => Err("verifyFailed"),
        }
    }

    pub fn alive(&self) -> bool {
        if self.running() != Ok(false) {
            return true;
        }
        if matches!(self.job.empty(), Ok(true)) {
            return false;
        }
        // The root already exited. Reap its descendants and keep ownership until proven empty.
        let _ = self.job.terminate();
        !matches!(self.job.empty(), Ok(true))
    }

    pub fn stop(&mut self) -> Result<(), &'static str> {
        let expires = Instant::now() + Duration::from_secs(4);
        if !self.member && self.running() != Ok(false) {
            // SAFETY: only our own still-suspended handle is used if membership proof failed.
            let _ = unsafe { TerminateProcess(self.process.as_raw_handle(), 1) };
        }
        if !matches!(self.job.empty(), Ok(true)) {
            // Termination may race the last natural exit. Confirm independently below.
            let _ = self.job.terminate();
        }
        loop {
            if self.running() == Ok(false) && matches!(self.job.empty(), Ok(true)) {
                return self.directory.clean().map_err(|_| "stopFailed");
            }
            if Instant::now() >= expires {
                return Err("stopFailed");
            }
            thread::sleep(Duration::from_millis(15));
        }
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        let _ = self.stop();
        // The job field closes before the process and directory fields. Kill-on-close
        // also covers process abort and host termination, which do not run destructors.
    }
}

fn spawn(
    image: &Image,
    directory: RunDir,
    stdin: RawHandle,
    stdout: RawHandle,
    stderr: RawHandle,
    check: bool,
    deadline: &Deadline<'_>,
) -> Result<(Owned, OwnedHandle), &'static str> {
    let job = Job::new().map_err(|_| "launchFailed")?;
    let jobs: [HANDLE; 1] = [job.0.as_raw_handle()];
    let mut handles = vec![stdin, stdout];
    if stdout != stderr {
        handles.push(stderr);
    }
    let attributes = Attributes::new().map_err(|_| "launchFailed")?;
    for (kind, list) in [
        (PROC_THREAD_ATTRIBUTE_JOB_LIST, jobs.as_slice()),
        (PROC_THREAD_ATTRIBUTE_HANDLE_LIST, handles.as_slice()),
    ] {
        // SAFETY: both lists and all handles outlive the attribute list and creation.
        ok(unsafe {
            UpdateProcThreadAttribute(
                attributes.ptr,
                0,
                kind as usize,
                list.as_ptr().cast(),
                size_of_val(list),
                null_mut(),
                null(),
            )
        })
        .map_err(|_| "launchFailed")?;
    }
    let cwd = directory.path().as_os_str();
    let mode = if check { " -t" } else { "" };
    let mut command = wide(OsStr::new(&format!(
        "\"{}\"{mode} -d \"{}\" -f -",
        image.path,
        cwd.to_str().ok_or("launchFailed")?
    )));
    let app = wide(OsStr::new(&image.path));
    let cwd = wide(cwd);
    let env = environment().map_err(|_| "launchFailed")?;
    let mut startup = STARTUPINFOEXW::default();
    startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
    startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
    startup.StartupInfo.hStdInput = stdin;
    startup.StartupInfo.hStdOutput = stdout;
    startup.StartupInfo.hStdError = stderr;
    startup.lpAttributeList = attributes.ptr;
    let mut info = PROCESS_INFORMATION::default();
    deadline.check("launchFailed")?;
    // SAFETY: all buffers, handles and the image/ancestor locks are still live. The
    // kernel attaches the suspended process atomically to our job during creation.
    ok(unsafe {
        CreateProcessW(
            app.as_ptr(),
            command.as_mut_ptr(),
            null(),
            null(),
            1,
            CREATE_SUSPENDED
                | CREATE_UNICODE_ENVIRONMENT
                | EXTENDED_STARTUPINFO_PRESENT
                | DETACHED_PROCESS,
            env.as_ptr().cast(),
            cwd.as_ptr(),
            (&startup as *const STARTUPINFOEXW).cast(),
            &mut info,
        )
    })
    .map_err(|_| "launchFailed")?;
    // SAFETY: successful process creation returned these two owned handles.
    let child = Owned {
        job,
        process: unsafe { OwnedHandle::from_raw_handle(info.hProcess) },
        pid: info.dwProcessId,
        member: false,
        directory,
    };
    let thread = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
    Ok((child, thread))
}

fn prove_and_resume(
    owner: &mut Owned,
    thread: &OwnedHandle,
    image: &Image,
) -> Result<(), &'static str> {
    owner.member = owner
        .job
        .contains(&owner.process)
        .map_err(|_| "launchFailed")?;
    if !owner.member || owner.pid == 0 {
        return Err("launchFailed");
    }
    let mut buf = [0_u16; 1030];
    let mut len = buf.len() as u32;
    // SAFETY: the process is still suspended and the path buffer has the stated length.
    ok(unsafe {
        QueryFullProcessImageNameW(
            owner.process.as_raw_handle(),
            PROCESS_NAME_WIN32,
            buf.as_mut_ptr(),
            &mut len,
        )
    })
    .map_err(|_| "launchFailed")?;
    let actual = String::from_utf16(&buf[..len as usize]).map_err(|_| "launchFailed")?;
    if !same_path(dos_path(&actual), &image.path) {
        return Err("launchFailed");
    }
    // SAFETY: this is the primary thread of the already verified, suspended process.
    if unsafe { ResumeThread(thread.as_raw_handle()) } != 1 {
        return Err("launchFailed");
    }
    Ok(())
}

pub(super) struct Child {
    pub(super) owner: Owned,
    output: Option<JoinHandle<io::Result<bool>>>,
}

pub(super) fn start(
    image: &Image,
    home: &Path,
    config: &str,
    check: bool,
    deadline: &Deadline<'_>,
) -> Result<Child, StartFailure> {
    let directory = RunDir::new(home).map_err(|_| "launchFailed")?;
    let (read, mut write) = io::pipe().map_err(|_| "launchFailed")?;
    let stdin = inherit(read.as_raw_handle()).map_err(|_| "launchFailed")?;
    drop(read);
    let sink = OpenOptions::new()
        .write(true)
        .open(r"\\.\NUL")
        .map_err(|_| "launchFailed")?;
    let sink = inherit(sink.as_raw_handle()).map_err(|_| "launchFailed")?;
    let output = if check {
        let (read, write) = io::pipe().map_err(|_| "launchFailed")?;
        let stdout = inherit(write.as_raw_handle()).map_err(|_| "launchFailed")?;
        Some((read, stdout))
    } else {
        None
    };
    let stdout = output
        .as_ref()
        .map_or(sink.as_raw_handle(), |(_, stdout)| stdout.as_raw_handle());
    let (mut owner, thread) = spawn(
        image,
        directory,
        stdin.as_raw_handle(),
        stdout,
        sink.as_raw_handle(),
        check,
        deadline,
    )?;
    drop(stdin);
    drop(sink);
    let result = (|| -> Result<_, &'static str> {
        deadline.check("launchFailed")?;
        prove_and_resume(&mut owner, &thread, image)?;
        let output = if let Some((read, stdout)) = output {
            drop(stdout);
            Some(
                thread::Builder::new()
                    .spawn(move || rejected(read))
                    .map_err(|_| "launchFailed")?,
            )
        } else {
            None
        };
        // If the core stops reading, the job closes every child pipe endpoint on cancellation.
        let bytes = config.as_bytes().to_vec();
        let feed = thread::Builder::new()
            .spawn(move || write.write_all(&bytes))
            .map_err(|_| "launchFailed")?;
        finish(feed, deadline)?;
        Ok(output)
    })();
    match result {
        Ok(output) => Ok(Child { owner, output }),
        Err(issue) => {
            stop_after_startup(owner)?;
            Err(issue.into())
        }
    }
}

fn finish<T>(
    worker: JoinHandle<io::Result<T>>,
    deadline: &Deadline<'_>,
) -> Result<T, &'static str> {
    while !worker.is_finished() {
        deadline.pause("launchFailed")?;
    }
    deadline.check("launchFailed")?;
    worker
        .join()
        .map_err(|_| "launchFailed")?
        .map_err(|_| "launchFailed")
}

fn rejected(mut stdout: PipeReader) -> io::Result<bool> {
    const LINE: &[u8] = b"configuration test failed";
    let mut tail = [0_u8; 32];
    let mut len = 0;
    let mut buffer = [0_u8; 4096];
    loop {
        let received = stdout.read(&mut buffer)?;
        if received == 0 {
            let text = &tail[..len];
            let line = text
                .strip_suffix(b"\r\n")
                .or_else(|| text.strip_suffix(b"\n"));
            return Ok(line.is_some_and(|line| {
                line == LINE || line.ends_with(b"\nconfiguration test failed")
            }));
        }
        let kept = received.min(tail.len());
        let prior = len.min(tail.len() - kept);
        tail.copy_within(len - prior..len, 0);
        tail[prior..prior + kept].copy_from_slice(&buffer[received - kept..received]);
        len = prior + kept;
    }
}

impl Child {
    pub(super) fn check(&mut self, deadline: &Deadline<'_>) -> Result<(), &'static str> {
        while self.owner.running().map_err(|_| "launchFailed")? {
            deadline.pause("launchFailed")?;
        }
        let mut code = 0;
        // SAFETY: the process handle is live and code is a writable DWORD.
        ok(unsafe { GetExitCodeProcess(self.owner.process.as_raw_handle(), &mut code) })
            .map_err(|_| "launchFailed")?;
        let output = self.output.take().ok_or("launchFailed")?;
        let rejected = finish(output, deadline)?;
        deadline.check("launchFailed")?;
        match (code, rejected) {
            (0, false) => Ok(()),
            (1, true) => Err("invalid"),
            _ => Err("launchFailed"),
        }
    }
}
