#[cfg(all(windows, target_arch = "x86_64"))]
#[path = "import-legacy"]
mod migration {
    mod cleanup;

    use aliasmode_manager::model::{validate_preferences, validate_state, Preferences, State};
    use aliasmode_manager::store::Store;
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use cleanup::{Cleanup, Confirmation, LegacyRecord, MigrationError};
    use serde::{de::DeserializeOwned, Deserialize, Serialize};
    use sha2::{Digest, Sha256};
    use std::ffi::{OsStr, OsString};
    use std::fs::{self, File, OpenOptions};
    use std::io::{self, BufRead, BufReader, Read, Write};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::os::windows::fs::OpenOptionsExt;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::os::windows::process::CommandExt;
    use std::path::{Component, Path, PathBuf, Prefix};
    use std::process::{Command, Stdio};
    use std::ptr::null;
    use std::sync::mpsc;
    use std::thread;
    use std::time::{Duration, Instant};
    use windows_sys::Win32::Foundation::{WAIT_ABANDONED, WAIT_OBJECT_0};
    use windows_sys::Win32::Storage::FileSystem::{
        GetDriveTypeW, GetFileInformationByHandle, GetFileType, GetFinalPathNameByHandleW,
        FILE_ATTRIBUTE_DIRECTORY, FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS,
        FILE_FLAG_OPEN_REPARSE_POINT, FILE_READ_ATTRIBUTES, FILE_SHARE_READ, FILE_TYPE_PIPE,
        VOLUME_NAME_DOS,
    };
    use windows_sys::Win32::System::JobObjects::{
        AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
        SetInformationJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
        JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
    };
    use windows_sys::Win32::System::SystemInformation::GetSystemWindowsDirectoryW;
    use windows_sys::Win32::System::Threading::{
        CreateMutexW, ReleaseMutex, WaitForSingleObject, CREATE_NO_WINDOW,
    };

    // Electron uses the packaged manifest's name. electron-builder removes the build section.
    const LEGACY_NAME: &str = "aliasmode-manager";
    const APP_ID: &str = "local.aliasmode.manager.rust";
    const RECORDS: [&str; 2] = ["subscriptions-v2.bin", "standalone-v1.bin"];
    const LIMITS: [u64; 2] = [512 * 1024 * 1024, 256 * 1024];
    const LOCAL_STATE: &str = "Local State";
    const LOCAL_STATE_LIMIT: u64 = 4 * 1024 * 1024;
    const FIXED_DRIVE: u32 = 3;
    const STOCK_BYTES: u64 = 375_096_692;
    const STOCK_HASH: &str = "ebb796d619f77a8aea147caef01cde2f3dbcceb9b3deb7fee655afa9ca40d612";
    const REQUEST: &[u8] = b"AM-LEGACY-V1\n";
    const RESPONSE: &[u8] = b"AM-LEGACY-REPLY-V1\n";
    const HELPER: &[u8] = include_bytes!("../../../../scripts/rust/migration/legacy-helper.cjs");
    const TIMEOUT: Duration = Duration::from_secs(120);

    type Result<T, E = &'static str> = std::result::Result<T, E>;
    type Pair = (Option<State>, Option<Preferences>);

    fn wide(text: impl AsRef<OsStr>) -> Vec<u16> {
        text.as_ref().encode_wide().chain(Some(0)).collect()
    }

    // Use paths derived from handles while keeping each ancestor pinned against rename/reparse.
    struct Directory {
        path: PathBuf,
        _pins: Vec<File>,
    }

    impl Directory {
        fn open(path: &Path) -> io::Result<Self> {
            let mut parts = path.components();
            let drive = match parts.next() {
                Some(Component::Prefix(prefix)) => match prefix.kind() {
                    Prefix::Disk(drive) | Prefix::VerbatimDisk(drive) => drive.to_ascii_uppercase(),
                    _ => return Err(unsafe_path()),
                },
                _ => return Err(unsafe_path()),
            };
            if parts.next() != Some(Component::RootDir) {
                return Err(unsafe_path());
            }
            let root = PathBuf::from(format!("{}:\\", char::from(drive)));
            // SAFETY: The drive root is a terminated UTF-16 string.
            if unsafe { GetDriveTypeW(wide(&root).as_ptr()) } != FIXED_DRIVE {
                return Err(unsafe_path());
            }
            let (pin, mut path) = pin_directory(&root)?;
            if path != root {
                return Err(unsafe_path());
            }
            let mut pins = vec![pin];
            for part in parts {
                let Component::Normal(name) = part else {
                    return Err(unsafe_path());
                };
                let (pin, child) = pin_directory(&path.join(checked_name(name)?))?;
                if child.parent() != Some(path.as_path()) {
                    return Err(unsafe_path());
                }
                pins.push(pin);
                path = child;
            }
            Ok(Self { path, _pins: pins })
        }
    }

    fn unsafe_path() -> io::Error {
        io::Error::new(io::ErrorKind::InvalidData, "unsafe migration path")
    }

    fn checked_name(name: &OsStr) -> io::Result<&OsStr> {
        let chars: Vec<_> = name.encode_wide().collect();
        if matches!(chars.last(), None | Some(32 | 46)) || chars.iter().any(|c| matches!(c, 0 | 58))
        {
            return Err(unsafe_path());
        }
        Ok(name)
    }

    fn checked_info(
        file: &File,
        directory: bool,
    ) -> io::Result<windows_sys::Win32::Storage::FileSystem::BY_HANDLE_FILE_INFORMATION> {
        let mut info = Default::default();
        // SAFETY: info is writable and file keeps the borrowed handle valid.
        if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY != 0) != directory
            || (!directory && info.nNumberOfLinks != 1)
        {
            return Err(unsafe_path());
        }
        Ok(info)
    }

    fn normalized(file: &File, directory: bool) -> io::Result<PathBuf> {
        checked_info(file, directory)?;
        let mut buffer = vec![0; 32_768];
        // SAFETY: The buffer and handle remain valid for the call.
        let size = unsafe {
            GetFinalPathNameByHandleW(
                file.as_raw_handle(),
                buffer.as_mut_ptr(),
                buffer.len() as u32,
                VOLUME_NAME_DOS,
            )
        } as usize;
        let prefix = wide(r"\\?\");
        if size < prefix.len() || size >= buffer.len() {
            return Err(unsafe_path());
        }
        let path = buffer[..size]
            .strip_prefix(&prefix[..prefix.len() - 1])
            .ok_or_else(unsafe_path)?;
        Ok(PathBuf::from(OsString::from_wide(path)))
    }

    fn pin_directory(path: &Path) -> io::Result<(File, PathBuf)> {
        let file = OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        let path = normalized(&file, true)?;
        Ok((file, path))
    }

    fn pinned_file(path: &Path) -> io::Result<File> {
        pin_record(
            path,
            OpenOptions::new().read(true).share_mode(FILE_SHARE_READ),
        )
    }

    fn pin_record(path: &Path, options: &mut OpenOptions) -> io::Result<File> {
        let file = options
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        if normalized(&file, false)? != path {
            return Err(unsafe_path());
        }
        Ok(file)
    }

    fn optional_file(path: &Path) -> Result<Option<File>> {
        match pinned_file(path) {
            Ok(file) => Ok(Some(file)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(_) => Err("LEGACY_READ_FAILED"),
        }
    }

    // Electron 45 holds this Windows mutex while acquiring the profile's lockfile. Hold the
    // same startup fence and refuse any pre-existing lockfile, without creating one in the source.
    struct SourceLock(OwnedHandle);

    impl SourceLock {
        fn acquire(app_name: &str) -> Result<Self> {
            let name = wide(format!(r"Local\{app_name}ProcessSingletonStartup"));
            // SAFETY: A null security descriptor uses the current user's default descriptor.
            let handle = unsafe { CreateMutexW(null(), 0, name.as_ptr()) };
            if handle.is_null() {
                return Err("LEGACY_BUSY");
            }
            // SAFETY: CreateMutexW returned a new owned handle, even for an existing mutex.
            let mutex = unsafe { OwnedHandle::from_raw_handle(handle) };
            // SAFETY: The current thread holds the handle for the entire migration.
            match unsafe { WaitForSingleObject(mutex.as_raw_handle(), 0) } {
                WAIT_OBJECT_0 | WAIT_ABANDONED => Ok(Self(mutex)),
                _ => Err("LEGACY_BUSY"),
            }
        }
    }

    impl Drop for SourceLock {
        fn drop(&mut self) {
            // SAFETY: This private guard is acquired and dropped on the same thread.
            unsafe { ReleaseMutex(self.0.as_raw_handle()) };
        }
    }

    fn check_idle(source: &Path) -> Result<()> {
        require_absent(&source.join("lockfile"), "LEGACY_BUSY")
    }

    fn require_absent(path: &Path, fault: &'static str) -> Result<()> {
        match fs::symlink_metadata(path) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            _ => Err(fault),
        }
    }

    #[derive(Deserialize, Serialize)]
    struct KeyPreference {
        os_crypt: ProtectedKey,
    }

    #[derive(Deserialize, Serialize)]
    struct ProtectedKey {
        encrypted_key: String,
    }

    fn stage_key(mut source: &File, dest: &Path) -> Result<()> {
        let size = source.metadata().map_err(|_| "LEGACY_KEY_INVALID")?.len();
        if size == 0 || size > LOCAL_STATE_LIMIT {
            return Err("LEGACY_KEY_INVALID");
        }
        // Only the existing DPAPI-wrapped Chromium preference goes into the isolated profile.
        let key: KeyPreference = serde_json::from_reader(BufReader::new(&mut source))
            .map_err(|_| "LEGACY_KEY_INVALID")?;
        let protected = STANDARD
            .decode(&key.os_crypt.encrypted_key)
            .map_err(|_| "LEGACY_KEY_INVALID")?;
        if protected.len() > 4096 || protected.len() <= 5 || !protected.starts_with(b"DPAPI") {
            return Err("LEGACY_KEY_INVALID");
        }
        let file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dest)
            .map_err(|_| "WORKSPACE_FAILED")?;
        serde_json::to_writer(file, &key).map_err(|_| "WORKSPACE_FAILED")
    }

    fn stage_ciphertext(source: &File, dest: &Path, limit: u64) -> Result<[u8; 32]> {
        let size = source.metadata().map_err(|_| "LEGACY_READ_FAILED")?.len();
        if size == 0 || size > limit {
            return Err("LEGACY_READ_FAILED");
        }
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(dest)
            .map_err(|_| "WORKSPACE_FAILED")?;
        let mut source = BufReader::with_capacity(64 * 1024, source.take(size + 1));
        let mut digest = Sha256::new();
        let mut copied = 0;
        loop {
            let chunk = source.fill_buf().map_err(|_| "LEGACY_READ_FAILED")?;
            if chunk.is_empty() {
                break;
            }
            file.write_all(chunk).map_err(|_| "WORKSPACE_FAILED")?;
            digest.update(chunk);
            let len = chunk.len();
            copied += len as u64;
            source.consume(len);
        }
        (copied == size)
            .then(|| digest.finalize().into())
            .ok_or("LEGACY_READ_FAILED")
    }

    fn stage_electron(source: &Path, dest: &Path) -> Result<Vec<File>> {
        let stock = Directory::open(source).map_err(|_| "ELECTRON_DIST_INVALID")?;
        let mut version = String::new();
        pinned_file(&stock.path.join("version"))
            .and_then(|file| file.take(32).read_to_string(&mut version))
            .map_err(|_| "ELECTRON_DIST_INVALID")?;
        if version.trim().trim_start_matches('v') != "45.8.2" {
            return Err("ELECTRON_DIST_INVALID");
        }
        let mut stock_copy = StockCopy {
            hash: Sha256::new(),
            remaining_bytes: STOCK_BYTES,
            remaining_entries: 512,
            pins: Vec::new(),
        };
        fs::create_dir(dest).map_err(|_| "WORKSPACE_FAILED")?;
        stock_copy
            .stage(&stock.path, dest, "", 0)
            .map_err(|_| "ELECTRON_DIST_INVALID")?;
        if stock_copy.remaining_bytes != 0 || hex::encode(stock_copy.hash.finalize()) != STOCK_HASH
        {
            return Err("ELECTRON_DIST_INVALID");
        }
        Ok(stock_copy.pins)
    }

    struct StockCopy {
        hash: Sha256,
        remaining_bytes: u64,
        remaining_entries: usize,
        pins: Vec<File>,
    }

    impl StockCopy {
        fn stage(
            &mut self,
            source: &Path,
            dest: &Path,
            prefix: &str,
            depth: usize,
        ) -> io::Result<()> {
            if depth > 4 {
                return Err(unsafe_path());
            }
            let (_source_pin, resolved) = pin_directory(source)?;
            let (dest_pin, resolved_dest) = pin_directory(dest)?;
            if resolved != source || resolved_dest != dest {
                return Err(unsafe_path());
            }
            self.pins.push(dest_pin);
            let mut names = fs::read_dir(source)?
                .take(self.remaining_entries + 1)
                .map(|entry| entry.map(|entry| entry.file_name()))
                .collect::<io::Result<Vec<_>>>()?;
            self.remaining_entries = self
                .remaining_entries
                .checked_sub(names.len())
                .ok_or_else(unsafe_path)?;
            names.sort();
            for name in names {
                let name = checked_name(&name)?
                    .to_str()
                    .filter(|name| name.is_ascii())
                    .ok_or_else(unsafe_path)?;
                let entry = format!("{prefix}{name}");
                let from = source.join(name);
                let to = dest.join(name);
                if fs::symlink_metadata(&from)?.is_dir() {
                    fs::create_dir(&to)?;
                    self.hash
                        .update(serde_json::to_vec(&["directory", &entry])?);
                    self.hash.update(b"\n");
                    self.stage(&from, &to, &format!("{entry}/"), depth + 1)?;
                } else {
                    let mut file = pinned_file(&from)?;
                    let size = file.metadata()?.len();
                    self.remaining_bytes = self
                        .remaining_bytes
                        .checked_sub(size)
                        .ok_or_else(unsafe_path)?;
                    let mut out = OpenOptions::new().write(true).create_new(true).open(&to)?;
                    if io::copy(&mut file, &mut out)? != size {
                        return Err(unsafe_path());
                    }
                    drop(out);
                    // Pin and hash the actual copy that will be loaded, including DLLs and resources.
                    let mut copied = pinned_file(&to)?;
                    let mut digest = Sha256::new();
                    io::copy(&mut copied, &mut digest)?;
                    self.pins.push(copied);
                    self.hash.update(serde_json::to_vec(&[
                        "file",
                        &entry,
                        &hex::encode(digest.finalize()),
                    ])?);
                    self.hash.update(b"\n");
                }
            }
            Ok(())
        }
    }

    fn workspace(parent: &Path) -> Result<tempfile::TempDir> {
        let root = tempfile::Builder::new()
            .prefix("aliasmode-import-")
            .tempdir_in(parent)
            .map_err(|_| "WORKSPACE_FAILED")?;
        for name in [
            "profile", "logs", "crashes", "tmp", "roaming", "local", "home",
        ] {
            fs::create_dir(root.path().join(name)).map_err(|_| "WORKSPACE_FAILED")?;
        }
        Ok(root)
    }

    fn electron_command(
        runtime: &Path,
        script: &Path,
        root: &Path,
        profile: &Path,
    ) -> Result<Command> {
        let mut buffer = vec![0; 32_768];
        // SAFETY: The Windows directory is obtained from the OS, and the buffer is writable.
        let size = unsafe { GetSystemWindowsDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) }
            as usize;
        if size == 0 || size >= buffer.len() {
            return Err("HELPER_FAILED");
        }
        let windows = PathBuf::from(OsString::from_wide(&buffer[..size]));
        let temp = root.join("tmp");
        let mut user_data_arg = OsString::from("--user-data-dir=");
        user_data_arg.push(profile);
        let mut command = Command::new(runtime.join("electron.exe"));
        command
            .arg(script)
            .arg(user_data_arg)
            .args([
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-crashpad-for-testing",
                "--disable-gpu",
                "--disable-software-rasterizer",
                "--no-proxy-server",
                "--host-resolver-rules=MAP * ~NOTFOUND",
            ])
            .current_dir(root)
            .env_clear()
            .env("SystemRoot", &windows)
            .env("WINDIR", &windows)
            .env("PATH", windows.join("System32"))
            .env("APPDATA", root.join("roaming"))
            .env("LOCALAPPDATA", root.join("local"))
            .env("USERPROFILE", root.join("home"))
            .env("TEMP", &temp)
            .env("TMP", &temp)
            .env("TMPDIR", &temp)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        Ok(command)
    }

    fn own_job() -> Result<OwnedHandle> {
        // SAFETY: Create a private, non-inheritable, unnamed job.
        let handle = unsafe { CreateJobObjectW(null(), null()) };
        if handle.is_null() {
            return Err("HELPER_FAILED");
        }
        // SAFETY: The returned handle is uniquely owned.
        let job = unsafe { OwnedHandle::from_raw_handle(handle) };
        let mut limits = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        // SAFETY: The live handle and writable limits structure match the information class.
        let ok = unsafe {
            SetInformationJobObject(
                job.as_raw_handle(),
                JobObjectExtendedLimitInformation,
                (&limits as *const JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast(),
                std::mem::size_of_val(&limits) as u32,
            )
        };
        (ok != 0).then_some(job).ok_or("HELPER_FAILED")
    }

    fn run_child<T: Send + 'static>(
        mut command: Command,
        read: impl FnOnce(BufReader<std::process::ChildStdout>) -> Result<T> + Send + 'static,
    ) -> Result<T> {
        let job = own_job()?;
        let mut child = command.spawn().map_err(|_| "HELPER_FAILED")?;
        // The fixed script waits for the pipe handshake before loading or decrypting either record.
        // SAFETY: Both handles remain open during assignment.
        if unsafe { AssignProcessToJobObject(job.as_raw_handle(), child.as_raw_handle()) } == 0 {
            let _ = child.kill();
            let _ = child.wait();
            return Err("HELPER_FAILED");
        }
        let mut stdin = child.stdin.take().ok_or("HELPER_PIPE_FAILED")?;
        let stdout = child.stdout.take().ok_or("HELPER_PIPE_FAILED")?;
        // SAFETY: These are borrowed live handles returned by Command::spawn.
        if unsafe { GetFileType(stdin.as_raw_handle()) } != FILE_TYPE_PIPE
            || unsafe { GetFileType(stdout.as_raw_handle()) } != FILE_TYPE_PIPE
        {
            return Err("HELPER_PIPE_FAILED");
        }
        let (sender, receiver) = mpsc::sync_channel(1);
        thread::Builder::new()
            .spawn(move || {
                let mut pipe = BufReader::new(stdout);
                let _ = sender.send(read_response_header(&mut pipe).and_then(|()| read(pipe)));
            })
            .map_err(|_| "HELPER_PIPE_FAILED")?;
        let wrote = stdin.write_all(REQUEST);
        drop(stdin);
        let start = Instant::now();
        let status = loop {
            match child.try_wait() {
                Ok(Some(status)) => break status,
                Ok(None) if start.elapsed() < TIMEOUT => thread::sleep(Duration::from_millis(20)),
                _ => {
                    drop(job);
                    let _ = child.wait();
                    return Err("HELPER_TIMEOUT");
                }
            }
        };
        drop(job);
        if !status.success() {
            return Err(match status.code() {
                Some(21) => "LEGACY_READ_FAILED",
                Some(22) => "LEGACY_DECRYPT_FAILED",
                Some(23) => "LEGACY_INVALID",
                Some(25) => "LEGACY_ENCRYPTION_UNAVAILABLE",
                _ => "HELPER_FAILED",
            });
        }
        wrote.map_err(|_| "HELPER_PIPE_FAILED")?;
        receiver
            .recv_timeout(Duration::from_secs(2))
            .map_err(|_| "HELPER_PIPE_FAILED")?
    }

    fn read_response_header(mut pipe: impl Read) -> Result<()> {
        let mut header = [0; RESPONSE.len()];
        pipe.read_exact(&mut header)
            .map_err(|_| "HELPER_PIPE_FAILED")?;
        // The pinned Windows runtime can emit a blank line before the script's first write.
        // Accept exactly one CRLF before the fixed version marker, with no other leading bytes.
        if header.starts_with(b"\r\n") {
            header.copy_within(2.., 0);
            pipe.read_exact(&mut header[RESPONSE.len() - 2..])
                .map_err(|_| "HELPER_PIPE_FAILED")?;
        }
        if header != RESPONSE {
            return Err("HELPER_PIPE_FAILED");
        }
        Ok(())
    }

    fn read_record<T: DeserializeOwned>(
        mut pipe: impl Read,
        present: bool,
        limit: u64,
    ) -> Result<Option<T>> {
        let mut length = [0; 4];
        pipe.read_exact(&mut length)
            .map_err(|_| "HELPER_PIPE_FAILED")?;
        let length = u64::from(u32::from_le_bytes(length));
        if present != (length != 0) || length > limit {
            return Err("HELPER_PIPE_FAILED");
        }
        if !present {
            return Ok(None);
        }
        let mut data = pipe.take(length);
        let value = serde_json::from_reader(&mut data).map_err(|_| "LEGACY_INVALID");
        io::copy(&mut data, &mut io::sink()).map_err(|_| "HELPER_PIPE_FAILED")?;
        if data.limit() != 0 {
            return Err("HELPER_PIPE_FAILED");
        }
        value.map(Some)
    }

    fn check_eof(mut pipe: impl Read) -> Result<()> {
        match pipe.read(&mut [0]) {
            Ok(0) => Ok(()),
            _ => Err("HELPER_PIPE_FAILED"),
        }
    }

    fn export(runtime: &Path, root: &Path, present: [bool; 2]) -> Result<Pair> {
        let script = root.join("legacy-helper.cjs");
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&script)
            .map_err(|_| "WORKSPACE_FAILED")?;
        file.write_all(HELPER).map_err(|_| "WORKSPACE_FAILED")?;
        drop(file);
        let mut pin = pinned_file(&script).map_err(|_| "WORKSPACE_FAILED")?;
        let mut staged = Vec::new();
        pin.read_to_end(&mut staged)
            .map_err(|_| "WORKSPACE_FAILED")?;
        if staged != HELPER {
            return Err("WORKSPACE_FAILED");
        }
        let command = electron_command(runtime, &script, root, &root.join("profile"))?;
        run_child(command, move |mut pipe| {
            let state = read_record(&mut pipe, present[0], LIMITS[0]);
            let prefs = read_record(&mut pipe, present[1], LIMITS[1]);
            check_eof(pipe)?;
            Ok((state?, prefs?))
        })
    }

    fn destination_error(fault: aliasmode_manager::model::Fault) -> &'static str {
        match fault.code {
            "BUSY" => "DESTINATION_BUSY",
            "REVISION_CONFLICT" => "DESTINATION_ALREADY_USED",
            "STORAGE_CORRUPT" | "STORAGE_DECRYPT_FAILED" => "DESTINATION_DAMAGED",
            _ => "DESTINATION_FAILED",
        }
    }

    fn pair_digest(state: &State, prefs: &Preferences) -> Result<[u8; 32]> {
        // These types serialize in a stable order, including their serde_json object maps.
        // Stream the full pair so the caller can move it to Store without cloning the state.
        let mut digest = Sha256::new();
        serde_json::to_writer(&mut digest, &(state, prefs))
            .map_err(|_| "DESTINATION_VERIFY_FAILED")?;
        Ok(digest.finalize().into())
    }

    fn verify_pair(store: &Store, expected: [u8; 32]) -> Result<()> {
        let (state, prefs) = store.read().map_err(|_| "DESTINATION_VERIFY_FAILED")?;
        (pair_digest(&state, &prefs)? == expected)
            .then_some(())
            .ok_or("DESTINATION_VERIFY_FAILED")
    }

    fn with_verified_destination<T>(
        destination: &Path,
        store: &Store,
        expected: [u8; 32],
        finish: impl FnOnce(&Path) -> Result<T, MigrationError>,
    ) -> Result<T, MigrationError> {
        let failure = "DESTINATION_VERIFY_FAILED";
        let current =
            Directory::open(&destination.join("store").join("current")).map_err(|_| failure)?;
        // Keep the directory and ciphertext handles open across the read and all cleanup checks.
        let _pair = pinned_file(&current.path.join("pair.dpapi")).map_err(|_| failure)?;
        verify_pair(store, expected)?;
        finish(current.path.parent().ok_or(failure)?)
    }

    fn migrate(
        roaming: &Path,
        local: &Path,
        distribution: &Path,
        confirm: impl FnOnce([bool; 2]) -> Confirmation,
    ) -> Result<Cleanup, MigrationError> {
        let roaming = Directory::open(roaming).map_err(|_| "LEGACY_PROFILE_INVALID")?;
        let local = Directory::open(local).map_err(|_| "DESTINATION_FAILED")?;
        let source = Directory::open(&roaming.path.join(LEGACY_NAME))
            .map_err(|_| "LEGACY_PROFILE_INVALID")?;
        // The lookup is a fixed app name, including after canonicalization.
        if source.path != roaming.path.join(LEGACY_NAME) {
            return Err("LEGACY_PROFILE_INVALID".into());
        }
        check_idle(&source.path)?;
        let mut records = [
            LegacyRecord::open(&source.path.join(RECORDS[0]))?,
            LegacyRecord::open(&source.path.join(RECORDS[1]))?,
        ];
        let present = records.each_ref().map(Option::is_some);
        let key = if present.contains(&true) {
            Some(optional_file(&source.path.join(LOCAL_STATE))?.ok_or("LEGACY_KEY_INVALID")?)
        } else {
            None
        };
        let destination = local.path.join(APP_ID).join("data");
        let store = Store::open(&destination).map_err(destination_error)?;
        let (state, prefs) = if let Some(key) = &key {
            let stage = workspace(&local.path)?;
            let profile =
                Directory::open(&stage.path().join("profile")).map_err(|_| "WORKSPACE_FAILED")?;
            let runtime = stage.path().join("electron");
            let mut pins = stage_electron(distribution, &runtime)?;
            stage_key(key, &profile.path.join(LOCAL_STATE))?;
            for (index, record) in records.iter_mut().enumerate() {
                if let Some(record) = record {
                    let path = profile.path.join(RECORDS[index]);
                    record.digest = stage_ciphertext(&record.file, &path, LIMITS[index])?;
                    let pin = pinned_file(&path).map_err(|_| "WORKSPACE_FAILED")?;
                    if cleanup::ciphertext_digest(&pin, LIMITS[index])
                        .map_err(|_| "WORKSPACE_FAILED")?
                        != record.digest
                    {
                        return Err("WORKSPACE_FAILED".into());
                    }
                    pins.push(pin);
                }
            }
            let result = export(&runtime, stage.path(), present);
            drop(pins);
            drop(profile);
            stage.close().map_err(|_| "WORKSPACE_FAILED")?;
            result?
        } else {
            (None, None)
        };
        if let Some(value) = &state {
            validate_state(value).map_err(|_| "LEGACY_INVALID")?;
        }
        if let Some(value) = &prefs {
            validate_preferences(value).map_err(|_| "LEGACY_INVALID")?;
        }
        check_idle(&source.path)?;
        for (index, present) in present.into_iter().enumerate() {
            if !present {
                require_absent(&source.path.join(RECORDS[index]), "LEGACY_BUSY")?;
            }
        }
        let state = state.unwrap_or_default();
        let prefs = prefs.unwrap_or_default();
        let expected = pair_digest(&state, &prefs)?;
        store
            .import_legacy(Some(state), Some(prefs))
            .map_err(destination_error)?;
        verify_pair(&store, expected)?;
        if !present.contains(&true) {
            return Ok(Cleanup::Kept);
        }
        let confirmation = confirm(present);
        with_verified_destination(&destination, &store, expected, |store_root| {
            cleanup::after_import(
                &source,
                store_root,
                records,
                confirmation,
                || verify_pair(&store, expected),
                cleanup::set_disposition,
            )
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use serde_json::json;

        const SOURCE_FILES: [&str; 3] = [RECORDS[0], RECORDS[1], LOCAL_STATE];
        const FIXTURE: &[u8] = include_bytes!("../../../../tests/rust/migration/fixture.cjs");

        fn bytes(path: &Path) -> Vec<u8> {
            fs::read(path).expect("read owned synthetic file")
        }

        fn run_fixture(root: &Path, project: &Path, runtime: &Path, mode: &str) -> [u8; 32] {
            let script = root.join("test-fixture.cjs");
            let mut command = electron_command(
                runtime,
                &script,
                root,
                &root.join("roaming").join(LEGACY_NAME),
            )
            .expect("isolated fixture command");
            command.env("ALIASMODE_SYNTHETIC_MODE", mode).env(
                "ALIASMODE_SYNTHETIC_ORACLE",
                project.join("tests/performance/migration/fixture.cjs"),
            );
            run_child(command, |mut pipe| {
                let mut digest = [0; 32];
                pipe.read_exact(&mut digest)
                    .map_err(|_| "FIXTURE_DIGEST_MISSING")?;
                check_eof(pipe)?;
                Ok(digest)
            })
            .expect("stock safeStorage fixture child")
        }

        fn digest_for(store: &Store) -> [u8; 32] {
            let (state, preferences) = store.read().expect("read imported pair via DPAPI Store");
            let mut value = json!({"state": state, "preferences": preferences});
            value.sort_all_objects();
            Sha256::digest(serde_json::to_vec(&value).expect("serialize synthetic pair")).into()
        }

        fn assert_encrypted(data: &[u8]) {
            for marker in [b"fixture-m1-".as_slice(), b"M1 synthetic".as_slice()] {
                assert!(
                    !data.windows(marker.len()).any(|part| part == marker),
                    "cleartext persisted"
                );
            }
        }

        #[test]
        fn windows_roundtrip() {
            let project = Path::new(env!("CARGO_MANIFEST_DIR"))
                .ancestors()
                .nth(2)
                .expect("workspace root");
            let base = Directory::open(&project.join(".runtime/rust-full"))
                .expect("prepare .runtime/rust-full before running the fixture");
            let distribution = base.path.join("electron-45.8.2-win32-x64");
            let fixture = workspace(&base.path).expect("fresh synthetic workspace");
            let root = fixture.path();
            let runtime = root.join("electron-fixture");
            let runtime_pins =
                stage_electron(&distribution, &runtime).expect("approved workspace stock Electron");
            let roaming = root.join("roaming");
            let local = root.join("local");
            let source = roaming.join(LEGACY_NAME);
            let destination = local.join(APP_ID).join("data");
            let pair_path = destination.join("store/current/pair.dpapi");
            fs::create_dir(&source).expect("synthetic legacy profile");
            fs::write(root.join("test-fixture.cjs"), FIXTURE).expect("stage embedded test fixture");
            let expected = run_fixture(root, project, &runtime, "seed");
            let original = SOURCE_FILES.map(|name| bytes(&source.join(name)));
            for data in &original {
                assert_encrypted(data);
            }
            const TEST_MUTEX: &str = "AliasMode Migration Synthetic Only";
            let _test_mutex = SourceLock::acquire(TEST_MUTEX).expect("synthetic startup mutex");
            let migrate = || {
                super::migrate(&roaming, &local, &distribution, |_| {
                    panic!("failed migration must not ask to delete legacy records")
                })
            };

            let legacy_lock = source.join("lockfile");
            fs::write(&legacy_lock, b"synthetic old instance lock").expect("stage legacy lock");
            assert_eq!(migrate(), Err("LEGACY_BUSY".into()));
            fs::remove_file(&legacy_lock).expect("release synthetic old instance lock");
            assert!(
                !destination.exists(),
                "source in use must fail before opening destination"
            );

            let alias = root.join("ciphertext-alias.bin");
            fs::hard_link(source.join(RECORDS[0]), &alias)
                .expect("create synthetic ciphertext alias");
            assert_eq!(migrate(), Err("LEGACY_READ_FAILED".into()));
            fs::remove_file(alias).expect("remove synthetic alias");

            for (record, damaged, error) in [
                (0, b"invalid ciphertext".to_vec(), "LEGACY_DECRYPT_FAILED"),
                (0, bytes(&root.join("bad-state.bin")), "LEGACY_INVALID"),
                (
                    1,
                    bytes(&root.join("bad-preferences.bin")),
                    "LEGACY_INVALID",
                ),
            ] {
                let path = source.join(RECORDS[record]);
                fs::write(&path, &damaged).expect("damage synthetic source");
                assert_eq!(migrate(), Err(error.into()));
                assert!(
                    !pair_path.exists(),
                    "invalid legacy pair must never publish"
                );
                assert!(bytes(&path) == damaged, "damaged original was modified");
                fs::write(&path, &original[record]).expect("restore synthetic source");
            }

            let keep = || {
                super::migrate(&roaming, &local, &distribution, |present| {
                    assert_eq!(present, [true; 2]);
                    Confirmation::Keep
                })
            };
            assert!(matches!(keep(), Ok(Cleanup::Kept)));
            let store = Store::open(&destination).expect("reopen published destination");
            assert!(
                digest_for(&store) == expected,
                "typed pair differs from legacy oracle"
            );
            assert_eq!(migrate(), Err("DESTINATION_BUSY".into()));
            drop(store);
            let committed = bytes(&pair_path);
            assert_encrypted(&committed);
            assert!(
                SOURCE_FILES.map(|name| bytes(&source.join(name))) == original,
                "migration changed the legacy profile"
            );

            assert!(matches!(keep(), Ok(Cleanup::Kept)));
            assert!(
                bytes(&pair_path) == committed,
                "retry rewrote the destination"
            );
            fs::write(&pair_path, b"damaged synthetic destination")
                .expect("damage synthetic destination");
            assert_eq!(migrate(), Err("DESTINATION_DAMAGED".into()));
            assert!(
                bytes(&pair_path) == b"damaged synthetic destination",
                "damaged destination was overwritten"
            );
            fs::write(&pair_path, &committed).expect("restore synthetic destination");

            // Restore the old encrypted snapshot and reopen it using the old real store and API.
            for (name, data) in SOURCE_FILES.into_iter().zip(&original) {
                fs::write(source.join(name), data).expect("restore synthetic legacy snapshot");
            }
            assert!(run_fixture(root, project, &runtime, "rollback") == expected);
            assert!(
                bytes(&pair_path) == committed,
                "rollback changed the Rust store"
            );
            assert!(
                fs::read_dir(&local)
                    .expect("inspect owned local directory")
                    .all(|entry| { entry.is_ok_and(|entry| entry.file_name() == APP_ID) }),
                "temporary migration files were retained"
            );
            use cleanup::RecordStatus::Present;
            let cache = source.join("synthetic-cache.bin");
            fs::write(&cache, b"cached ping").unwrap();
            let unrelated = root.join("synthetic-old-app");
            fs::write(&unrelated, b"old program placeholder").unwrap();

            let alternate_path = root.join("alternate-store");
            let alternate = Store::open(&alternate_path).unwrap();
            alternate.import_legacy(None, None).unwrap();
            assert_ne!(digest_for(&alternate), expected);
            drop(alternate);
            let mismatched = bytes(&alternate_path.join("store/current/pair.dpapi"));
            for (payload, confirmation) in [
                (
                    Some(b"changed during confirmation".as_slice()),
                    Confirmation::Delete,
                ),
                (None, Confirmation::Keep),
                (Some(mismatched.as_slice()), Confirmation::Unavailable),
            ] {
                let result = super::migrate(&roaming, &local, &distribution, |_| {
                    if let Some(data) = payload {
                        fs::write(&pair_path, data).unwrap();
                    } else {
                        fs::remove_file(&pair_path).unwrap();
                    }
                    confirmation
                });
                match payload {
                    Some(data) => assert_eq!(bytes(&pair_path), data),
                    None => require_absent(&pair_path, "unexpected repair").unwrap(),
                }
                assert_eq!(SOURCE_FILES.map(|name| bytes(&source.join(name))), original);
                assert_eq!(result, Err("DESTINATION_VERIFY_FAILED".into()));
                fs::write(&pair_path, &committed).unwrap();
            }

            let reader = File::open(source.join(RECORDS[1])).unwrap();
            assert_eq!(
                super::migrate(&roaming, &local, &distribution, |present| {
                    assert_eq!(present, [true; 2]);
                    Confirmation::Delete
                }),
                Ok(Cleanup::Unfinished(
                    "LEGACY_CLEANUP_ACCESS",
                    [Some(Present), Some(Present)],
                ))
            );
            drop(reader);
            assert_eq!(SOURCE_FILES.map(|name| bytes(&source.join(name))), original);

            assert_eq!(
                super::migrate(&roaming, &local, &distribution, |present| {
                    assert_eq!(present, [true; 2]);
                    assert!(
                        matches!(Store::open(&destination), Err(fault) if fault.code == "BUSY")
                    );
                    assert!(thread::spawn(|| matches!(
                        SourceLock::acquire(TEST_MUTEX),
                        Err("LEGACY_BUSY")
                    ))
                    .join()
                    .unwrap());
                    for name in RECORDS {
                        let original = source.join(name);
                        let renamed = source.join("attempted-rename.bin");
                        assert!(fs::rename(&original, &renamed).is_err());
                        assert!(OpenOptions::new().write(true).open(&original).is_err());
                        assert!(File::open(&original).is_err());
                        require_absent(&renamed, "unexpected replacement").unwrap();
                    }
                    Confirmation::Delete
                }),
                Ok(Cleanup::Removed)
            );
            for name in RECORDS {
                require_absent(&source.join(name), "record still exists after consent").unwrap();
            }
            let store = Store::open(&destination).unwrap();
            assert_eq!(digest_for(&store), expected);
            let (_, seeded_prefs) = store.read().unwrap();
            drop(store);
            assert_eq!(bytes(&pair_path), committed);

            fs::write(source.join(RECORDS[1]), &original[1]).unwrap();
            assert_eq!(migrate(), Err("DESTINATION_ALREADY_USED".into()));
            assert_eq!(bytes(&source.join(RECORDS[1])), original[1]);
            let single_local = root.join("single-local");
            fs::create_dir(&single_local).unwrap();
            assert_eq!(
                super::migrate(&roaming, &single_local, &distribution, |present| {
                    assert_eq!(present, [false, true]);
                    Confirmation::Delete
                }),
                Ok(Cleanup::Removed)
            );
            let single = Store::open(&single_local.join(APP_ID).join("data")).unwrap();
            let (default_state, prefs) = single.read().unwrap();
            assert!(default_state == State::default());
            assert!(prefs == seeded_prefs);
            drop(single);
            assert_eq!(
                verify_pair(&Store::open(&destination).unwrap(), [0; 32]),
                Err("DESTINATION_VERIFY_FAILED")
            );
            for name in RECORDS {
                require_absent(&source.join(name), "unexpected old record").unwrap();
            }

            let empty_local = root.join("empty-local");
            fs::create_dir(&empty_local).unwrap();
            assert_eq!(
                super::migrate(&roaming, &empty_local, &distribution, |_| panic!(
                    "no records"
                )),
                Ok(Cleanup::Kept)
            );
            let empty = Store::open(&empty_local.join(APP_ID).join("data")).unwrap();
            let (state, prefs) = empty.read().unwrap();
            assert!(state == State::default());
            assert!(prefs == Preferences::default());
            drop(empty);

            assert_eq!(bytes(&source.join(LOCAL_STATE)), original[2]);
            assert_eq!(bytes(&cache), b"cached ping");
            assert_eq!(bytes(&unrelated), b"old program placeholder");
            drop(runtime_pins);
            fixture
                .close()
                .expect("remove isolated runtime and profiles");
        }
    }

    #[cfg(not(test))]
    pub fn entry() -> Result<()> {
        use std::ptr::null_mut;
        use windows_sys::Win32::System::Com::CoTaskMemFree;
        use windows_sys::Win32::UI::Shell::{
            FOLDERID_LocalAppData, FOLDERID_RoamingAppData, SHGetKnownFolderPath,
        };

        let mut args = std::env::args_os().skip(1);
        if args.next().as_deref() != Some(OsStr::new("--electron-dist")) {
            return Err(
                "USAGE: import-legacy --electron-dist <absolute-stock-electron-45.8.2-directory>",
            );
        }
        let distribution = args
            .next()
            .map(PathBuf::from)
            .ok_or("ELECTRON_DIST_INVALID")?;
        if args.next().is_some() || !distribution.is_absolute() {
            return Err("ELECTRON_DIST_INVALID");
        }
        use windows_sys::Win32::UI::WindowsAndMessaging::{IDYES, MB_DEFBUTTON2, MB_YESNO};
        if cleanup::dialog(
            "要导入当前 Windows 用户的旧版 AliasMode Manager 配置吗？\n\n请先退出两个版本并断开网络。若可能需要回退，请先备份旧配置。导入并核验成功后，将另行询问是否删除本次导入的旧配置。",
            MB_YESNO | MB_DEFBUTTON2,
        ) != IDYES {
            return Err("MIGRATION_CANCELLED");
        }
        let folder = |id: &_| -> Result<PathBuf> {
            let mut result = null_mut();
            // SAFETY: The known-folder ID and output pointer are valid. Use the calling user's token.
            let status = unsafe { SHGetKnownFolderPath(id, 0, null_mut(), &mut result) };
            if status < 0 || result.is_null() {
                return Err("PROFILE_UNAVAILABLE");
            }
            // SAFETY: A successful call returns an allocated, null-terminated UTF-16 path.
            let mut size = 0;
            unsafe {
                while *result.add(size) != 0 {
                    size += 1;
                }
                let path = OsString::from_wide(std::slice::from_raw_parts(result, size));
                CoTaskMemFree(result.cast());
                Ok(PathBuf::from(path))
            }
        };
        let _mutex = SourceLock::acquire(LEGACY_NAME)?;
        let result = migrate(
            &folder(&FOLDERID_RoamingAppData)?,
            &folder(&FOLDERID_LocalAppData)?,
            &distribution,
            cleanup::confirm_dialog,
        );
        // Release the old profile startup fence before showing an informational warning.
        drop(_mutex);
        result.map_err(MigrationError::report)?.report();
        Ok(())
    }
}

#[cfg(all(windows, target_arch = "x86_64", not(test)))]
fn main() -> std::process::ExitCode {
    match migration::entry() {
        Ok(()) => {
            println!("MIGRATION_COMPLETE");
            std::process::ExitCode::SUCCESS
        }
        Err(code) => {
            eprintln!("{code}");
            std::process::ExitCode::FAILURE
        }
    }
}

#[cfg(not(all(windows, target_arch = "x86_64")))]
fn main() -> std::process::ExitCode {
    eprintln!("MIGRATION_REQUIRES_WINDOWS_X64");
    std::process::ExitCode::FAILURE
}
