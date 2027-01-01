use super::Result;
use std::{
    collections::BTreeMap,
    ffi::OsStr,
    fs::OpenOptions,
    io::{self, BufRead, BufReader, PipeReader, PipeWriter, Read, Write},
    mem::{size_of, size_of_val},
    os::windows::{
        ffi::{OsStrExt, OsStringExt},
        io::{AsRawHandle, FromRawHandle, OwnedHandle},
    },
    path::{Path, PathBuf},
    ptr::{null, null_mut},
    sync::mpsc::{self, Receiver},
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::{
    Foundation::{
        GetLastError, SetHandleInformation, ERROR_MORE_DATA, FILETIME, HANDLE, HANDLE_FLAG_INHERIT,
        WAIT_OBJECT_0, WAIT_TIMEOUT,
    },
    System::{
        JobObjects::{
            CreateJobObjectW, IsProcessInJob, JobObjectBasicAccountingInformation,
            JobObjectBasicProcessIdList, JobObjectExtendedLimitInformation,
            QueryInformationJobObject, SetInformationJobObject, TerminateJobObject,
            JOBOBJECT_BASIC_ACCOUNTING_INFORMATION, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
            JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        },
        ProcessStatus::{K32GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        Threading::{
            CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess, GetProcessTimes,
            InitializeProcThreadAttributeList, OpenProcess, QueryFullProcessImageNameW,
            ResumeThread, UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW,
            CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, EXTENDED_STARTUPINFO_PRESENT,
            LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION, PROCESS_QUERY_LIMITED_INFORMATION,
            PROCESS_SYNCHRONIZE, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, PROC_THREAD_ATTRIBUTE_JOB_LIST,
            STARTF_USESTDHANDLES, STARTUPINFOEXW,
        },
    },
};

const FORCE_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Marker {
    Ready,
    Closed,
    Eof,
    Invalid,
}

pub(super) struct Child {
    job: OwnedHandle,
    process: OwnedHandle,
    pid: u32,
    input: PipeWriter,
    output: Receiver<(Marker, Instant)>,
    pub started: Instant,
}

impl Child {
    pub(super) fn launch(exe: &Path, env: &[(&str, PathBuf)]) -> Result<Self> {
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        let job =
            owned(unsafe { CreateJobObjectW(null(), null()) }).ok_or("create benchmark job")?;
        if unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                size_of_val(&limits) as u32,
            )
        } == 0
        {
            return Err("configure benchmark job");
        }

        let (child_input, input) = io::pipe().map_err(|_| "open stdin pipe")?;
        let (output, child_output) = io::pipe().map_err(|_| "open stdout pipe")?;
        let child_error = OpenOptions::new()
            .write(true)
            .open("NUL")
            .map_err(|_| "open stderr sink")?;
        let stdio = [
            child_input.as_raw_handle(),
            child_output.as_raw_handle(),
            child_error.as_raw_handle(),
        ];
        for handle in stdio {
            if unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) }
                == 0
            {
                return Err("configure benchmark pipes");
            }
        }
        let jobs = [job.as_raw_handle()];
        let mut attributes = Attributes::new()?;
        attributes.set(PROC_THREAD_ATTRIBUTE_HANDLE_LIST, &stdio)?;
        // At creation time, so an interrupted runner cannot leave a suspended, unowned child.
        attributes.set(PROC_THREAD_ATTRIBUTE_JOB_LIST, &jobs)?;
        let mut startup = STARTUPINFOEXW::default();
        startup.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = stdio[0];
        startup.StartupInfo.hStdOutput = stdio[1];
        startup.StartupInfo.hStdError = stdio[2];
        startup.lpAttributeList = attributes.list();

        let expected = exe
            .canonicalize()
            .map_err(|_| "resolve isolated executable")?;
        let cwd = wide(
            exe.parent()
                .ok_or("missing isolated executable directory")?
                .as_os_str(),
        );
        let exe = wide(exe.as_os_str());
        let mut command = wide(OsStr::new("aliasmode-m1.exe --benchmark"));
        let mut environment = Vec::new();
        // The caller supplies a case-insensitively sorted environment block.
        for (key, value) in env {
            environment.extend(OsStr::new(key).encode_wide());
            environment.push(u16::from(b'='));
            environment.extend(wide(value.as_os_str()));
        }
        environment.push(0);

        let output = read_markers(output)?;
        let mut info = PROCESS_INFORMATION::default();
        let started = Instant::now();
        if unsafe {
            CreateProcessW(
                exe.as_ptr(),
                command.as_mut_ptr(),
                null(),
                null(),
                1,
                CREATE_NO_WINDOW
                    | CREATE_SUSPENDED
                    | CREATE_UNICODE_ENVIRONMENT
                    | EXTENDED_STARTUPINFO_PRESENT,
                environment.as_ptr().cast(),
                cwd.as_ptr(),
                &startup.StartupInfo,
                &mut info,
            )
        } == 0
        {
            return Err("launch isolated child in benchmark job");
        }
        // CreateProcessW returned the two handles on success.
        let process = unsafe { OwnedHandle::from_raw_handle(info.hProcess) };
        let primary = unsafe { OwnedHandle::from_raw_handle(info.hThread) };
        // The list retains pointers to stdio and jobs and borrows these handles through creation.
        drop(attributes);
        drop((child_input, child_output, child_error));
        let child = Self {
            job,
            process,
            pid: info.dwProcessId,
            input,
            output,
            started,
        };
        let image_matches = image_path(&child.process)
            .and_then(|path| {
                path.canonicalize()
                    .map_err(|_| "resolve launched process image")
            })
            .is_ok_and(|path| path == expected);
        if !image_matches || unsafe { ResumeThread(primary.as_raw_handle()) } != 1 {
            child
                .terminate()
                .map_err(|_| "failed to clean up suspended benchmark child")?;
            return Err(if image_matches {
                "resume benchmark child"
            } else {
                "launched process image identity mismatch"
            });
        }
        Ok(child)
    }

    pub(super) fn send(&mut self, command: &[u8]) -> Result<Instant> {
        let sent = Instant::now();
        self.input
            .write_all(command)
            .map_err(|_| "write benchmark command")?;
        self.input.flush().map_err(|_| "flush benchmark command")?;
        Ok(sent)
    }

    pub(super) fn expect(
        &self,
        marker: Marker,
        since: Instant,
        deadline: Instant,
    ) -> Result<Duration> {
        let (actual, received) = self
            .output
            .recv_timeout(deadline.saturating_duration_since(Instant::now()))
            .map_err(|error| match error {
                mpsc::RecvTimeoutError::Timeout => "timed out waiting for benchmark output",
                mpsc::RecvTimeoutError::Disconnected => "benchmark output reader stopped",
            })?;
        if actual != marker || received < since {
            return Err("unexpected benchmark stdout marker");
        }
        if received > deadline {
            return Err("benchmark stdout marker arrived after deadline");
        }
        Ok(received - since)
    }

    pub(super) fn wait_for_exit(&self, deadline: Instant) -> Result<Instant> {
        let milliseconds = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u32;
        match unsafe { WaitForSingleObject(self.process.as_raw_handle(), milliseconds) } {
            WAIT_OBJECT_0 => {
                let exited = Instant::now();
                if exited > deadline {
                    return Err("benchmark child exit occurred after deadline");
                }
                if self.exit_code() != Some(0) {
                    return Err("benchmark child exited unsuccessfully");
                }
                Ok(exited)
            }
            WAIT_TIMEOUT => Err("timed out waiting for benchmark child exit"),
            _ => Err("wait for benchmark child exit"),
        }
    }

    pub(super) fn exit_code(&self) -> Option<u32> {
        let process = self.process.as_raw_handle();
        let mut code = 0;
        (unsafe { WaitForSingleObject(process, 0) } == WAIT_OBJECT_0
            && unsafe { GetExitCodeProcess(process, &mut code) } != 0)
            .then_some(code)
    }

    pub(super) fn wait_empty(&self, deadline: Instant) -> Result<Instant> {
        loop {
            let active = self.accounting()?.ActiveProcesses;
            let now = Instant::now();
            if now > deadline {
                return Err("benchmark job did not empty before deadline");
            }
            if active == 0 {
                return Ok(now);
            }
            thread::sleep((deadline - now).min(Duration::from_millis(20)));
        }
    }

    pub(super) fn terminate(&self) -> Result<()> {
        // A handle-owned job is the only termination target. Closing it is the last-resort guard.
        if self
            .accounting()
            .is_ok_and(|info| info.ActiveProcesses == 0)
        {
            return Ok(());
        }
        if unsafe { TerminateJobObject(self.job.as_raw_handle(), 1) } == 0 {
            return Err("terminate benchmark job");
        }
        self.wait_empty(Instant::now() + FORCE_CLEANUP_TIMEOUT)?;
        Ok(())
    }

    fn accounting(&self) -> Result<JOBOBJECT_BASIC_ACCOUNTING_INFORMATION> {
        let mut info = JOBOBJECT_BASIC_ACCOUNTING_INFORMATION::default();
        self.query(JobObjectBasicAccountingInformation, &mut info)?;
        Ok(info)
    }

    fn query<T>(&self, class: i32, value: &mut T) -> Result<()> {
        if unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                class,
                (value as *mut T).cast(),
                size_of::<T>() as u32,
                null_mut(),
            )
        } == 0
        {
            return Err("query benchmark job");
        }
        Ok(())
    }

    pub(super) fn tree(&self) -> Result<Option<Tree>> {
        if self.exit_code().is_some() {
            return Err("benchmark child exited during process sampling");
        }
        let before = self.accounting()?;
        if before.ActiveProcesses == 0 {
            return Err("benchmark job has no active processes");
        }
        // On x64 the two DWORD counts occupy the first word, followed by ULONG_PTR IDs.
        let mut ids = vec![0usize; 1 + before.ActiveProcesses as usize];
        let bytes =
            u32::try_from(size_of_val(ids.as_slice())).map_err(|_| "invalid benchmark job size")?;
        if unsafe {
            QueryInformationJobObject(
                self.job.as_raw_handle(),
                JobObjectBasicProcessIdList,
                ids.as_mut_ptr().cast(),
                bytes,
                null_mut(),
            )
        } == 0
        {
            if unsafe { GetLastError() } == ERROR_MORE_DATA {
                return Ok(None);
            }
            return Err("query benchmark job process IDs");
        }
        let assigned = ids[0] as u32;
        let listed = (ids[0] >> 32) as u32;
        if assigned != listed {
            return Ok(None);
        }
        let pids = ids
            .get(1..1 + listed as usize)
            .ok_or("invalid benchmark job process count")?;
        let mut processes = BTreeMap::new();
        for &pid in pids {
            let pid = u32::try_from(pid).map_err(|_| "invalid benchmark process ID")?;
            let snapshot = if pid == self.pid {
                process_sample(&self.process)
            } else {
                let process = owned(unsafe {
                    OpenProcess(
                        PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                        0,
                        pid,
                    )
                });
                let Some(process) = process else {
                    // A process may have exited between reading the PID list and opening it.
                    let after = self.accounting()?;
                    if after.ActiveProcesses != before.ActiveProcesses
                        || after.TotalProcesses != before.TotalProcesses
                    {
                        return Ok(None);
                    }
                    return Err("open benchmark process for sampling");
                };
                let mut member = 0;
                if unsafe {
                    IsProcessInJob(
                        process.as_raw_handle(),
                        self.job.as_raw_handle(),
                        &mut member,
                    )
                } == 0
                {
                    return Err("verify benchmark process ownership");
                }
                // The PID may have been reused by a process outside the job.
                if member == 0 {
                    return Ok(None);
                }
                process_sample(&process)
            }?;
            let Some((created, sample)) = snapshot else {
                return Ok(None);
            };
            processes.insert((pid, created), sample);
        }
        let after = self.accounting()?;
        if !processes.keys().any(|&(pid, _)| pid == self.pid)
            || after.ActiveProcesses != before.ActiveProcesses
            || after.TotalProcesses != before.TotalProcesses
        {
            return Ok(None);
        }
        Ok(Some(Tree {
            processes,
            total_created: after.TotalProcesses,
        }))
    }
}

fn read_markers(output: PipeReader) -> Result<Receiver<(Marker, Instant)>> {
    let (tx, rx) = mpsc::sync_channel(4);
    thread::Builder::new()
        .spawn(move || {
            let mut reader = BufReader::new(output);
            let mut bytes = Vec::with_capacity(8);
            loop {
                bytes.clear();
                let marker = match reader.by_ref().take(8).read_until(b'\n', &mut bytes) {
                    Ok(0) => Marker::Eof,
                    Ok(_) if matches!(bytes.as_slice(), b"READY\n" | b"READY\r\n") => Marker::Ready,
                    Ok(_) if matches!(bytes.as_slice(), b"CLOSED\n" | b"CLOSED\r\n") => {
                        Marker::Closed
                    }
                    _ => Marker::Invalid,
                };
                if tx.send((marker, Instant::now())).is_err()
                    || matches!(marker, Marker::Eof | Marker::Invalid)
                {
                    break;
                }
            }
        })
        .map_err(|_| "start benchmark stdout reader")?;
    Ok(rx)
}

// The backing storage remains aligned and alive until DeleteProcThreadAttributeList.
struct Attributes(Vec<usize>);

impl Attributes {
    fn new() -> Result<Self> {
        let mut bytes = 0;
        unsafe { InitializeProcThreadAttributeList(null_mut(), 2, 0, &mut bytes) };
        if bytes == 0 {
            return Err("size benchmark process attributes");
        }
        let mut storage = vec![0; bytes.div_ceil(size_of::<usize>())];
        let list = storage.as_mut_ptr().cast();
        if unsafe { InitializeProcThreadAttributeList(list, 2, 0, &mut bytes) } == 0 {
            return Err("initialize benchmark process attributes");
        }
        Ok(Self(storage))
    }

    fn list(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
        self.0.as_mut_ptr().cast()
    }

    fn set(&mut self, key: u32, handles: &[HANDLE]) -> Result<()> {
        if unsafe {
            UpdateProcThreadAttribute(
                self.list(),
                0,
                key as usize,
                handles.as_ptr().cast(),
                size_of_val(handles),
                null_mut(),
                null(),
            )
        } == 0
        {
            return Err("configure benchmark process attributes");
        }
        Ok(())
    }
}

impl Drop for Attributes {
    fn drop(&mut self) {
        unsafe { DeleteProcThreadAttributeList(self.list()) }
    }
}

fn owned(handle: HANDLE) -> Option<OwnedHandle> {
    (!handle.is_null()).then(|| unsafe { OwnedHandle::from_raw_handle(handle) })
}

fn wide(value: &OsStr) -> Vec<u16> {
    value.encode_wide().chain([0]).collect()
}

fn image_path(process: &OwnedHandle) -> Result<PathBuf> {
    let mut path = vec![0; 32_768];
    let mut length = path.len() as u32;
    if unsafe {
        QueryFullProcessImageNameW(process.as_raw_handle(), 0, path.as_mut_ptr(), &mut length)
    } == 0
    {
        return Err("query benchmark process image");
    }
    Ok(PathBuf::from(std::ffi::OsString::from_wide(
        &path[..length as usize],
    )))
}

fn is_webview2(path: &Path) -> bool {
    let mut names = path
        .components()
        .rev()
        .map(|component| component.as_os_str());
    let file = names.next();
    let version = names.next().and_then(OsStr::to_str);
    let application = names.next();
    let edge = names.next();
    let microsoft = names.next();
    let matches = |actual: Option<&OsStr>, expected| {
        actual.is_some_and(|name| name.eq_ignore_ascii_case(expected))
    };
    matches(file, "msedgewebview2.exe")
        && matches(application, "Application")
        && matches(edge, "EdgeWebView")
        && matches(microsoft, "Microsoft")
        && version.is_some_and(|value| {
            value.split('.').count() == 4
                && value.split('.').all(|part| part.parse::<u32>().is_ok())
        })
}

struct ProcessSample {
    cpu_ticks: u64,
    private_bytes: u64,
    webview2: bool,
}

fn process_sample(process: &OwnedHandle) -> Result<Option<(u64, ProcessSample)>> {
    let handle = process.as_raw_handle();
    let capture = || {
        let mut created = FILETIME::default();
        let mut exited = FILETIME::default();
        let mut kernel = FILETIME::default();
        let mut user = FILETIME::default();
        if unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) }
            == 0
        {
            return Err("query benchmark process creation and CPU times");
        }
        let mut memory = PROCESS_MEMORY_COUNTERS_EX {
            cb: size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32,
            ..Default::default()
        };
        if unsafe {
            K32GetProcessMemoryInfo(
                handle,
                (&mut memory as *mut PROCESS_MEMORY_COUNTERS_EX).cast(),
                memory.cb,
            )
        } == 0
        {
            return Err("query benchmark process private bytes");
        }
        let ticks =
            |time: FILETIME| u64::from(time.dwHighDateTime) << 32 | u64::from(time.dwLowDateTime);
        Ok((
            ticks(created),
            ProcessSample {
                cpu_ticks: ticks(kernel) + ticks(user),
                private_bytes: memory.PrivateUsage as u64,
                webview2: is_webview2(&image_path(process)?),
            },
        ))
    };

    let result = capture();
    if unsafe { WaitForSingleObject(handle, 0) } == WAIT_OBJECT_0 {
        // Discard the whole snapshot, even if a partial read succeeded before exit.
        return Ok(None);
    }
    let sample = result?;
    if sample.1.private_bytes == 0 {
        return Err("invalid benchmark process private bytes");
    }
    Ok(Some(sample))
}

pub(super) struct Tree {
    processes: BTreeMap<(u32, u64), ProcessSample>,
    total_created: u32,
}

impl Tree {
    pub(super) fn cpu_delta(&self, before: &Self) -> Option<u64> {
        if self.total_created != before.total_created
            || self.processes.len() != before.processes.len()
        {
            return None;
        }
        self.processes
            .iter()
            .try_fold(0, |total, (identity, process)| {
                let earlier = before.processes.get(identity)?;
                Some(total + process.cpu_ticks.checked_sub(earlier.cpu_ticks)?)
            })
    }

    pub(super) fn private_bytes(&self) -> u64 {
        self.processes
            .values()
            .map(|process| process.private_bytes)
            .sum()
    }

    pub(super) fn process_count(&self) -> u32 {
        self.processes.len() as u32
    }

    pub(super) fn webview2_count(&self) -> u32 {
        self.processes
            .values()
            .filter(|process| process.webview2)
            .count() as u32
    }
}
