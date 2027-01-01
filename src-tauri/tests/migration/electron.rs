use super::{Error, Pair};
use std::{
    env, fs,
    io::{Read, Write},
    os::windows::{fs::MetadataExt, process::CommandExt},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

const CREATE_NO_WINDOW: u32 = 0x08000000;
const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
const RESPONSE_LIMIT: u64 = 128 * 1024;

pub struct Electron {
    root: tempfile::TempDir,
    project: PathBuf,
    windows: PathBuf,
}

impl Electron {
    pub fn prepare() -> Result<Self, Error> {
        let project = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .ok_or(Error::Setup)?
            .to_path_buf();
        let runtime = project.join(".runtime");
        let parent = runtime.join("m1-migration");
        for path in [&runtime, &parent] {
            if let Err(error) = fs::create_dir(path) {
                if error.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(Error::Setup);
                }
            }
            let metadata = fs::symlink_metadata(path).map_err(|_| Error::Setup)?;
            if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            {
                return Err(Error::Setup);
            }
        }
        let root = tempfile::Builder::new()
            .prefix("run-")
            .tempdir_in(parent)
            .map_err(|_| Error::Setup)?;
        let windows = PathBuf::from(env::var_os("SystemRoot").ok_or(Error::Setup)?);
        if !windows.is_absolute() || !windows.join("System32").is_dir() {
            return Err(Error::Setup);
        }
        let electron = Self {
            root,
            project,
            windows,
        };
        for name in [
            "user-data",
            "sessionData",
            "logs",
            "crashDumps",
            "tmp",
            "home",
            "roaming",
            "local-app-data",
            "rejected",
        ] {
            fs::create_dir(electron.path().join(name)).map_err(|_| Error::Setup)?;
        }

        let node = env::split_paths(&env::var_os("PATH").ok_or(Error::Setup)?)
            .filter(|directory| directory.is_absolute())
            .map(|directory| directory.join("node.exe"))
            .find(|candidate| candidate.is_file())
            .ok_or(Error::Setup)?;
        let mut prepare = electron.command(&node);
        prepare.arg(
            electron
                .project
                .join("tests/performance/migration/prepare.mjs"),
        );
        let bytes: serde_json::Value =
            serde_json::from_slice(&run(prepare, b"", Duration::from_secs(90))?)
                .map_err(|_| Error::Setup)?;
        let bytes = bytes["distributionBytes"].as_u64().ok_or(Error::Setup)?;
        eprintln!("Migration stock Electron distribution bytes: {bytes}");
        Ok(electron)
    }

    pub fn path(&self) -> &Path {
        self.root.path()
    }

    pub fn close(self) -> Result<(), Error> {
        self.root.close().map_err(|_| Error::Setup)
    }

    pub fn seed(&self) -> Result<Pair, Error> {
        self.request(b"seed\n")
    }

    pub fn export(&self) -> Result<Pair, Error> {
        self.request(b"export\n")
    }

    fn request(&self, request: &[u8]) -> Result<Pair, Error> {
        let mut command = self.command(&self.path().join("electron/electron.exe"));
        command
            .arg(self.project.join("tests/performance/migration.cjs"))
            .arg(format!(
                "--user-data-dir={}",
                self.path().join("user-data").display()
            ))
            .args([
                "--disable-background-networking",
                "--disable-component-update",
                "--disable-crashpad-for-testing",
                "--no-proxy-server",
                "--host-resolver-rules=MAP * ~NOTFOUND",
                "--disable-gpu",
                "--disable-software-rasterizer",
            ]);
        let output = run(command, request, Duration::from_secs(30))?;
        serde_json::from_slice(&output).map_err(|_| Error::Pipe)
    }

    fn command(&self, executable: &Path) -> Command {
        let mut command = Command::new(executable);
        let system32 = self.windows.join("System32");
        let temp = self.path().join("tmp");
        command
            .current_dir(self.path())
            .env_clear()
            .env("SystemRoot", &self.windows)
            .env("WINDIR", &self.windows)
            .env("PATH", system32)
            .env("APPDATA", self.path().join("roaming"))
            .env("LOCALAPPDATA", self.path().join("local-app-data"))
            .env("USERPROFILE", self.path().join("home"))
            .env("TEMP", &temp)
            .env("TMP", &temp)
            .env("TMPDIR", &temp)
            .creation_flags(CREATE_NO_WINDOW)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        command
    }
}

fn run(mut command: Command, request: &[u8], timeout: Duration) -> Result<Vec<u8>, Error> {
    let mut child = command.spawn().map_err(|_| Error::Setup)?;
    let mut stdin = child.stdin.take().expect("owned stdin pipe");
    let mut stdout = child.stdout.take().expect("owned stdout pipe");
    let (send, receive) = mpsc::sync_channel(1);
    thread::spawn(move || {
        let mut bytes = Vec::new();
        let result = stdout
            .by_ref()
            .take(RESPONSE_LIMIT + 1)
            .read_to_end(&mut bytes)
            .map(|_| bytes);
        drop(stdout);
        let _ = send.send(result);
    });

    // The fixed request fits in the anonymous pipe buffer before the child reads.
    let written = stdin.write_all(request);
    drop(stdin);
    let started = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if started.elapsed() < timeout => thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                child.wait().map_err(|_| Error::Pipe)?;
                return Err(Error::Pipe);
            }
        }
    };
    if !status.success() {
        return Err(match status.code() {
            Some(21) => Error::SourceRead,
            Some(22) => Error::SourceDecrypt,
            Some(23) => Error::SourceSchema,
            _ => Error::Setup,
        });
    }
    written.map_err(|_| Error::Pipe)?;
    let bytes = receive
        .recv_timeout(Duration::from_secs(2))
        .map_err(|_| Error::Pipe)?
        .map_err(|_| Error::Pipe)?;
    if bytes.len() as u64 > RESPONSE_LIMIT {
        return Err(Error::Pipe);
    }
    Ok(bytes)
}
