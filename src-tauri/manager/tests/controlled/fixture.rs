use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, Ipv6Addr, TcpListener, UdpSocket};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::os::windows::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{self, Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use aliasmode_manager::{
    core,
    model::{Cancel, TrustedCore},
};
use sha2::{Digest, Sha256};
use tempfile::TempDir;
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};
use windows_sys::Win32::System::JobObjects::IsProcessInJob;
use windows_sys::Win32::System::Threading::{GetCurrentProcess, DETACHED_PROCESS};

pub(super) const WAIT: Duration = Duration::from_secs(10);
const MAX_CHILD_LIFE: Duration = Duration::from_secs(45);
const IMAGE: &str = "mihomo-windows-amd64-v1.2.3.exe";

pub(super) fn runtime() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .join(".runtime")
        .join("rust-full")
}

fn plain_directory(path: &Path) {
    let info = fs::symlink_metadata(path).unwrap();
    assert!(info.is_dir());
    assert_eq!(info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT, 0);
}

fn ensure_directory(path: &Path) {
    match fs::create_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(error) => panic!("create test root: {error}"),
    }
    plain_directory(path);
}

fn lock(path: &Path) -> File {
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .expect("lock fixture origin for reading");
    let meta = file.metadata().unwrap();
    assert!(meta.is_file());
    assert_eq!(meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT, 0);
    file
}

fn digest(path: &Path) -> String {
    let mut hash = Sha256::new();
    io::copy(&mut lock(path), &mut hash).expect("hash known fixture executable");
    hex::encode(hash.finalize())
}

pub(super) struct Sandbox {
    directory: TempDir,
    expected: String,
}

impl Sandbox {
    pub(super) fn new() -> Self {
        let root = runtime();
        let parent = root.parent().unwrap();
        ensure_directory(parent);
        ensure_directory(&root);
        let directory = tempfile::Builder::new()
            .prefix("controlled-")
            .tempdir_in(root)
            .unwrap();
        let source = env::current_exe().expect("running test executable");
        let expected = digest(&source);
        fs::copy(source, directory.path().join(IMAGE))
            .expect("copy the running integration test executable");
        Self {
            directory,
            expected,
        }
    }

    pub(super) fn path(&self) -> &Path {
        self.directory.path()
    }
    pub(super) fn image(&self) -> PathBuf {
        self.path().join(IMAGE)
    }
    pub(super) fn home(&self) -> PathBuf {
        self.path().join("home")
    }

    pub(super) fn trust(&self) -> Result<TrustedCore, &'static str> {
        // Never form the trust record for a first-use copy whose digest differs from our test binary.
        if digest(&self.image()) != self.expected {
            return Err("fixtureDigestChanged");
        }
        let trusted = core::pin(&self.image())?;
        if trusted.sha256 != self.expected {
            return Err("fixtureDigestChanged");
        }
        Ok(trusted)
    }

    pub(super) fn expect_clean(&self) {
        if self.home().exists() {
            assert_eq!(
                self.home().read_dir().unwrap().count(),
                0,
                "run directory must be released"
            );
        }
    }

    pub(super) fn close(self) {
        self.directory
            .close()
            .expect("remove isolated suite directory");
    }
}

pub(super) fn await_condition(mut ready: impl FnMut() -> bool) {
    let expires = Instant::now() + WAIT;
    while !ready() {
        assert!(Instant::now() < expires, "controlled fixture timed out");
        thread::sleep(Duration::from_millis(20));
    }
}

pub(super) fn released(port: u16) {
    await_condition(|| TcpListener::bind((Ipv4Addr::LOCALHOST, port)).is_ok());
}

pub(super) fn ports<const N: usize>() -> [u16; N] {
    // Hold all test ports simultaneously until their distinct numbers are known.
    let sockets: [TcpListener; N] =
        std::array::from_fn(|_| TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap());
    sockets
        .each_ref()
        .map(|socket| socket.local_addr().unwrap().port())
}

fn basename(path: &Path) -> &str {
    path.file_name().and_then(|name| name.to_str()).unwrap()
}

fn context() -> (PathBuf, PathBuf, PathBuf) {
    let root = runtime();
    plain_directory(root.parent().unwrap());
    plain_directory(&root);
    let image = env::current_exe().unwrap();
    let slot = image.parent().unwrap().to_owned();
    plain_directory(&slot);
    assert_eq!(
        slot.parent().unwrap().canonicalize().unwrap(),
        root.canonicalize().unwrap()
    );
    assert!(basename(&slot).starts_with("controlled-"));
    assert_eq!(basename(&image), IMAGE);
    let cwd = env::current_dir().unwrap();
    plain_directory(&cwd);
    let canonical = cwd.canonicalize().unwrap();
    assert!(canonical.starts_with(slot.canonicalize().unwrap().join("home")));
    assert!(basename(&cwd).starts_with("run-"));
    assert!(env::var_os("PATH").is_none());
    assert!(env::var_os("APPDATA").is_none());
    assert!(env::var_os("USERPROFILE").is_none());
    assert!(env::var_os("SystemRoot").is_some());
    let mut member = 0;
    // SAFETY: the current process pseudo-handle is valid and member is a writable BOOL.
    let observed =
        unsafe { IsProcessInJob(GetCurrentProcess(), std::ptr::null_mut(), &mut member) };
    assert_ne!(observed, 0);
    assert_ne!(
        member, 0,
        "fixture execution must already be contained in a job"
    );
    (slot, image, cwd)
}

fn verified_running_copy(image: &Path, expected: &str) -> TrustedCore {
    assert_eq!(digest(image), expected);
    let trusted = core::pin(image).expect("pin the verified running test copy");
    assert_eq!(trusted.sha256, expected);
    trusted
}

fn port(arg: &str) -> u16 {
    arg.parse().expect("valid synthetic loopback port")
}

fn listen(arg: &str) -> TcpListener {
    TcpListener::bind((Ipv4Addr::LOCALHOST, port(arg))).expect("bind requested test port")
}

fn publish(path: &Path, role: &str) {
    // The marker carries no payload. Publish its existence atomically while the
    // production path locks deny rename access on the fixture directory.
    File::create_new(path.join(role)).expect("publish controlled fixture marker");
}

fn stay() -> ! {
    thread::sleep(MAX_CHILD_LIFE);
    process::exit(71);
}

fn pause_for_cleanup_lock(slot: &Path, cwd: &Path) {
    publish(cwd, "cleanup-witness");
    publish(slot, "cleanup-prepared");
    await_condition(|| slot.join("cleanup-proceed").is_file());
}

pub(super) fn child(args: &[String]) -> ! {
    let (slot, image, cwd) = context();
    if let [role, listen_arg] = args {
        assert_eq!(role, "--fixture-listener");
        publish(&slot, "descendant-started");
        let _socket = listen(listen_arg);
        publish(&slot, "descendant-ready");
        stay();
    }
    let (check, launch_args) = match args {
        [mode, rest @ ..] if mode == "-t" => (true, rest),
        _ => (false, args),
    };
    let [directory, value, file, dash] = launch_args else {
        panic!("unexpected core arguments")
    };
    assert_eq!(
        [directory.as_str(), file.as_str(), dash.as_str()],
        ["-d", "-f", "-"]
    );
    assert_eq!(
        Path::new(value).canonicalize().unwrap(),
        cwd.canonicalize().unwrap()
    );
    assert_eq!(
        cwd.read_dir().unwrap().count(),
        0,
        "new run directory starts empty"
    );
    if slot.join("force-blocked-stdin").exists() {
        publish(&slot, "blocked-ready");
        stay();
    }
    let mut data = String::new();
    io::stdin().read_to_string(&mut data).unwrap();
    if data.starts_with('{') {
        if check && slot.join("block-check-cleanup").is_file() {
            assert!(super::manager::config_port(&data).is_some());
            pause_for_cleanup_lock(&slot, &cwd);
            process::exit(0);
        }
        if !check && slot.join("block-launch-cleanup").is_file() {
            let port = super::manager::config_port(&data).expect("valid compiler listener");
            pause_for_cleanup_lock(&slot, &cwd);
            let _socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, port)).unwrap();
            stay();
        }
        if !check {
            let _socket = super::manager::listen_compiled(&slot, &cwd, &data);
            stay();
        }
    }
    if check {
        match data.as_str() {
            "valid fixture" => {
                // Force bounded output handling to drain several pipe buffers.
                io::stdout().write_all(&[b'x'; 64 * 1024]).unwrap();
                process::exit(0);
            }
            "rejected fixture" => {
                println!("diagnostic for synthetic test input\r\nconfiguration test failed");
                io::stdout().flush().unwrap();
                process::exit(1);
            }
            "ambiguous fixture" => {
                println!("configuration test failed: more text");
                io::stdout().flush().unwrap();
                process::exit(1);
            }
            _ => panic!("unexpected synthetic check input"),
        }
    }
    let args: Vec<_> = data.split_ascii_whitespace().collect();
    match args.as_slice() {
        ["serve", first, second] => {
            let _sockets = [listen(first), listen(second)];
            stay();
        }
        ["serve", listen_arg] => {
            let _socket = listen(listen_arg);
            stay();
        }
        ["none"] => {
            publish(&slot, "waiting-ready");
            stay();
        }
        ["early-exit"] => process::exit(42),
        ["tcp6", listen_arg] => {
            let _socket = TcpListener::bind((Ipv6Addr::LOCALHOST, port(listen_arg))).unwrap();
            stay();
        }
        ["udp", listen_arg] => {
            let _socket = UdpSocket::bind((Ipv4Addr::LOCALHOST, port(listen_arg))).unwrap();
            stay();
        }
        ["nested", own_port, child_port, expected] => {
            let _socket = listen(own_port);
            // As for first trust, compare this exact test copy to the original test digest.
            let guard = lock(&image);
            let trusted = verified_running_copy(&image, expected);
            let mut worker = Command::new(&trusted.path)
                .args(["--fixture-listener", child_port])
                .current_dir(&cwd)
                .env_clear()
                .env("SystemRoot", env::var_os("SystemRoot").unwrap())
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .creation_flags(DETACHED_PROCESS)
                .spawn()
                .expect("spawn a verified copy as a job descendant");
            drop(guard);
            let status = worker.wait().expect("wait for controlled descendant");
            panic!("controlled descendant exited before its job: {status}");
        }
        ["abnormal", own_port, child_port, expected] => {
            let _socket = listen(own_port);
            let trusted = verified_running_copy(&image, expected);
            let _worker = core::launch(
                &trusted,
                &cwd.join("inner"),
                &format!("serve {child_port}"),
                &[port(child_port)],
                &Cancel::default(),
            )
            .unwrap_or_else(|issue| panic!("nested launch: {issue}"));
            publish(&slot, "inner-ready");
            await_condition(|| slot.join("exit-now").exists());
            // Skip Rust destructors, including Owned::drop, so the kernel must reap the inner job.
            process::exit(73);
        }
        _ => panic!("unexpected synthetic launch input"),
    }
}
