#![cfg(windows)]

#[path = "process/windows.rs"]
mod windows;

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Write};
use std::net::{Ipv4Addr, TcpListener};
use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
use std::path::{Path, PathBuf};
use std::thread;
use std::time::{Duration, Instant};

use tempfile::TempDir;
use windows_sys::Win32::Foundation::ERROR_SHARING_VIOLATION;
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_ATTRIBUTE_REPARSE_POINT, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
};

use windows::{
    listener, open_image, stamp, ImageStamp, Job, LaunchError, Listener, Process, WAIT_MS,
};

const IMAGE: &str = "m1-process-fixture.exe";
const LISTENER_ROLE: &str = "fixture_listener";
const HOST_ROLE: &str = "fixture_host";
const CONFLICT_EXIT: u32 = 31;
const HOST_ABORT: u32 = 73;
const WAIT: Duration = Duration::from_millis(WAIT_MS as u64);

fn runtime_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("workspace directory")
        .join(".runtime")
        .join("m1-process")
}

fn check_directory(path: &Path) -> io::Result<()> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_dir() || meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err(io::Error::other(
            "fixture directory is not a plain directory",
        ));
    }
    Ok(())
}

fn image_stamp(path: &Path) -> io::Result<ImageStamp> {
    stamp(&open_image(path)?)
}

struct Sandbox {
    directory: TempDir,
    source: PathBuf,
    source_digest: [u8; 32],
}

impl Sandbox {
    fn new() -> Self {
        let root = runtime_root();
        check_directory(root.parent().unwrap()).expect("runtime parent");
        match fs::create_dir(&root) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => panic!("create fixture root: {error}"),
        }
        check_directory(&root).expect("fixture root");
        let source = env::current_exe().expect("running integration test executable");
        let source_digest = image_stamp(&source)
            .expect("stamp integration test executable")
            .digest;
        Self {
            directory: tempfile::Builder::new()
                .prefix("fixture-")
                .tempdir_in(root)
                .expect("unique process fixture directory"),
            source,
            source_digest,
        }
    }

    fn copy_self(&self, name: &str, port: u16) -> Slot {
        let slot = Slot {
            directory: self.directory.path().join(name),
            source_digest: self.source_digest,
        };
        fs::create_dir(&slot.directory).expect("fixture slot");
        fs::copy(&self.source, slot.image()).expect("copy integration test executable");
        fs::write(slot.directory.join("port"), port.to_string())
            .expect("write requested test port");
        slot
    }

    fn close(self) {
        self.directory
            .close()
            .expect("remove isolated process fixtures");
    }
}

struct Slot {
    directory: PathBuf,
    source_digest: [u8; 32],
}

impl Slot {
    fn image(&self) -> PathBuf {
        self.directory.join(IMAGE)
    }

    fn trusted(&self) -> Result<ImageStamp, LaunchError> {
        let candidate = image_stamp(&self.image())?;
        if candidate.digest != self.source_digest {
            return Err(LaunchError::DigestChanged);
        }
        Ok(candidate)
    }

    fn launch(&self, role: &str, job: &Job) -> Result<Process, LaunchError> {
        windows::launch(&self.image(), &self.trusted()?, role, job)
    }

    fn start(&self, role: &str) -> Running {
        let job = Job::new().expect("create kill-on-close job");
        let process = self
            .launch(role, &job)
            .unwrap_or_else(|error| panic!("start fixture: {error}"));
        Running {
            job: Some(job),
            process,
        }
    }

    fn ready(&self, process: &Process) -> Ready {
        poll(|| match fs::read_to_string(self.directory.join("ready")) {
            Ok(marker) => {
                let (pid, port) = marker.split_once(' ').expect("fixture readiness format");
                let ready = Ready {
                    pid: pid.parse().expect("fixture listener PID"),
                    port: port.parse().expect("fixture listener port"),
                };
                assert_ne!(ready.port, 0);
                Some(ready)
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                assert_eq!(process.exit_status(0).expect("sample process status"), None);
                None
            }
            Err(error) => panic!("read fixture readiness: {error}"),
        })
    }

    fn publish_ready(&self, pid: u32, port: u16) {
        let pending = self.directory.join("ready.pending");
        fs::write(&pending, format!("{pid} {port}")).expect("write readiness");
        fs::rename(pending, self.directory.join("ready")).expect("publish readiness");
    }
}

struct Ready {
    pid: u32,
    port: u16,
}

impl Ready {
    fn verify(&self, process: &Process) {
        assert_eq!(self.pid, process.pid, "fixture must report its own PID");
        self.verify_listener();
        assert_eq!(
            process.exit_status(0).expect("sample listener status"),
            None
        );
    }

    fn verify_listener(&self) {
        poll(
            || match listener(self.port, self.pid).expect("query IPv4 TCP listeners") {
                Listener::Owned => Some(()),
                Listener::Missing => None,
                Listener::WrongOwner => panic!("loopback listener belongs to a different process"),
            },
        );
    }

    fn assert_released(&self) {
        poll(
            || match listener(self.port, self.pid).expect("query released listener") {
                Listener::Missing => Some(()),
                Listener::Owned => None,
                Listener::WrongOwner => panic!("released port acquired a different listener"),
            },
        );
        let rebound = TcpListener::bind((Ipv4Addr::LOCALHOST, self.port))
            .expect("reuse the exact released loopback port");
        assert_eq!(rebound.local_addr().unwrap().port(), self.port);
    }
}

struct Running {
    job: Option<Job>,
    process: Process,
}

impl Running {
    fn job(&self) -> &Job {
        self.job.as_ref().expect("live fixture job")
    }

    fn cancel(mut self) {
        drop(self.job.take());
        self.process.wait().expect("wait for job cancellation");
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        if let Some(job) = self.job.take() {
            drop(job);
            // Keep the sandbox alive until cleanup completes, even on assertion failure.
            let _ = self.process.wait();
        }
    }
}

fn poll<T>(mut observation: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + WAIT;
    loop {
        if let Some(value) = observation() {
            return value;
        }
        assert!(Instant::now() < deadline, "timed out waiting for fixture");
        thread::sleep(Duration::from_millis(20));
    }
}

fn child_slot(allowed_names: &[&str]) -> Slot {
    let root = runtime_root();
    check_directory(root.parent().unwrap()).expect("runtime parent");
    check_directory(&root).expect("fixture root");
    let root = root.canonicalize().expect("resolve fixture root");
    let cwd = env::current_dir()
        .unwrap()
        .canonicalize()
        .expect("resolve fixture slot");
    let sandbox = cwd.parent().expect("fixture sandbox");
    let name = cwd.file_name().and_then(|name| name.to_str()).unwrap();
    assert_eq!(sandbox.parent(), Some(root.as_path()));
    assert!(sandbox
        .file_name()
        .unwrap()
        .to_string_lossy()
        .starts_with("fixture-"));
    assert!(allowed_names.contains(&name));
    let running_image = env::current_exe().expect("running child fixture");
    assert_eq!(
        running_image.canonicalize().unwrap(),
        cwd.join(IMAGE).canonicalize().unwrap(),
        "child roles must execute an isolated copy of this test binary",
    );
    // The parent checked this image against its own and holds the launch lock until exit.
    Slot {
        directory: cwd,
        source_digest: image_stamp(&running_image)
            .expect("stamp verified running child")
            .digest,
    }
}

#[test]
#[ignore = "child-only loopback listener"]
fn fixture_listener() {
    let slot = child_slot(&["owned", "external", "conflict"]);
    let requested: u16 = fs::read_to_string(slot.directory.join("port"))
        .unwrap()
        .parse()
        .unwrap();
    let socket = match TcpListener::bind((Ipv4Addr::LOCALHOST, requested)) {
        Ok(socket) => socket,
        Err(error) if error.kind() == io::ErrorKind::AddrInUse => {
            std::process::exit(CONFLICT_EXIT as i32)
        }
        Err(error) => panic!("bind fixture loopback listener: {error}"),
    };
    slot.publish_ready(std::process::id(), socket.local_addr().unwrap().port());
    thread::sleep(WAIT * 3);
    panic!("listener outlived its expected supervision interval");
}

#[test]
#[ignore = "child-only abnormal-exit host"]
fn fixture_host() {
    let host = child_slot(&["host"]);
    let worker = Slot {
        directory: host.directory.parent().unwrap().join("owned"),
        source_digest: host.source_digest,
    };
    let running = worker.start(LISTENER_ROLE);
    let ready = worker.ready(&running.process);
    ready.verify(&running.process);
    host.publish_ready(ready.pid, ready.port);
    thread::sleep(WAIT * 3);
    panic!("host did not receive the expected abnormal termination");
}

#[test]
fn rejects_modified_self_copy_at_first_trust() {
    let sandbox = Sandbox::new();
    let slot = sandbox.copy_self("owned", 0);
    OpenOptions::new()
        .append(true)
        .open(slot.image())
        .unwrap()
        .write_all(b"modified before first trust")
        .unwrap();
    assert!(
        matches!(slot.trusted(), Err(LaunchError::DigestChanged)),
        "the first trust check must reject the modified fixture"
    );
    let job = Job::new().unwrap();
    assert!(matches!(
        slot.launch(LISTENER_ROLE, &job),
        Err(LaunchError::DigestChanged)
    ));
    assert_eq!(job.accounting().unwrap().TotalProcesses, 0);
    assert!(!slot.directory.join("ready").exists());
    sandbox.close();
}

#[test]
fn locks_and_rechecks_image_before_process_creation() {
    let sandbox = Sandbox::new();
    let slot = sandbox.copy_self("owned", 0);
    let path = slot.image();
    let locked = open_image(&path).expect("lock original image");
    let trusted = stamp(&locked).expect("read original identity and SHA-256");
    let all_shares = FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE;
    let write = OpenOptions::new()
        .write(true)
        .share_mode(all_shares)
        .open(&path);
    let delete = OpenOptions::new()
        .access_mode(DELETE)
        .share_mode(all_shares)
        .open(&path);
    for attempt in [write, delete] {
        assert_eq!(
            attempt
                .expect_err("locked image must deny mutation")
                .raw_os_error(),
            Some(ERROR_SHARING_VIOLATION as i32)
        );
    }
    drop(locked);

    let replacement = slot.directory.join("replacement.exe");
    fs::copy(&path, &replacement).expect("prepare byte-identical replacement");
    fs::rename(&path, slot.directory.join("original.exe")).expect("retain original file identity");
    fs::rename(replacement, &path).expect("swap fixture image at its original path");
    let replacement_stamp = slot.trusted().expect("read byte-identical replacement");
    assert_eq!(replacement_stamp.digest, trusted.digest);

    let job = Job::new().unwrap();
    assert!(matches!(
        windows::launch(&path, &trusted, LISTENER_ROLE, &job),
        Err(LaunchError::IdentityChanged)
    ));
    assert_eq!(job.accounting().unwrap().TotalProcesses, 0);

    OpenOptions::new()
        .append(true)
        .open(&path)
        .unwrap()
        .write_all(b"fixture mutation")
        .unwrap();
    assert!(matches!(
        windows::launch(&path, &replacement_stamp, LISTENER_ROLE, &job),
        Err(LaunchError::DigestChanged)
    ));
    assert_eq!(job.accounting().unwrap().TotalProcesses, 0);
    assert!(!slot.directory.join("ready").exists());
    sandbox.close();
}

#[test]
fn verifies_loopback_owner_and_preserves_same_name_listener_after_conflict_and_cancel() {
    let sandbox = Sandbox::new();
    let outside = sandbox.copy_self("external", 0);
    let owned = sandbox.copy_self("owned", 0);
    assert_eq!(owned.image().file_name(), outside.image().file_name());

    let external = outside.start(LISTENER_ROLE);
    let outside_ready = outside.ready(&external.process);
    outside_ready.verify(&external.process);

    let running = owned.start(LISTENER_ROLE);
    let ready = owned.ready(&running.process);
    ready.verify(&running.process);
    assert_ne!(ready.pid, outside_ready.pid);
    assert_ne!(ready.port, outside_ready.port);
    running
        .job()
        .verify_images(&[(running.process.pid, &owned.image())])
        .expect("exact owned fixture job membership");
    let before = running.job().accounting().unwrap();
    assert_eq!(before.ActiveProcesses, 1);
    assert_eq!(before.TotalProcesses, 1);
    assert_eq!(
        listener(outside_ready.port, running.process.pid).unwrap(),
        Listener::WrongOwner
    );

    let conflict_slot = sandbox.copy_self("conflict", outside_ready.port);
    let conflict = conflict_slot.start(LISTENER_ROLE);
    assert_eq!(conflict.process.wait().unwrap(), CONFLICT_EXIT);
    assert!(!conflict_slot.directory.join("ready").exists());
    conflict.cancel();
    outside_ready.verify(&external.process);

    ready.verify(&running.process);
    running.cancel();
    ready.assert_released();
    outside_ready.verify(&external.process);
    external.cancel();
    outside_ready.assert_released();
    sandbox.close();
}

#[test]
fn abnormal_host_exit_kills_nested_listener_without_closing_outer_guard() {
    let sandbox = Sandbox::new();
    let host_slot = sandbox.copy_self("host", 0);
    let worker = sandbox.copy_self("owned", 0);

    let host = host_slot.start(HOST_ROLE);
    let ready = host_slot.ready(&host.process);
    assert_ne!(ready.pid, host.process.pid);
    ready.verify_listener();
    host.job()
        .verify_images(&[
            (host.process.pid, &host_slot.image()),
            (ready.pid, &worker.image()),
        ])
        .expect("exact host and nested worker membership");
    let before = host.job().accounting().unwrap();
    assert_eq!(
        before.ActiveProcesses, 2,
        "host and nested listener must be supervised"
    );
    assert_eq!(before.TotalProcesses, 2);

    host.process
        .terminate(HOST_ABORT)
        .expect("terminate only the retained fixture host handle");
    assert_eq!(host.process.wait().unwrap(), HOST_ABORT);
    poll(|| (host.job().accounting().unwrap().ActiveProcesses == 0).then_some(()));
    assert!(host.job().active_pids().unwrap().is_empty());
    ready.assert_released();

    host.cancel();
    sandbox.close();
}
