#[path = "job.rs"]
mod job;

use self::job::{Child, Marker, Tree};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::{self, Read, Seek},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
    process::ExitCode,
    thread,
    time::{Duration, Instant},
};
use windows_sys::Win32::Storage::FileSystem::{
    FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_OPEN_REPARSE_POINT, FILE_SHARE_READ,
};

type Result<T> = std::result::Result<T, &'static str>;

const HOST: &str = "aliasmode-m1.exe";
const SETTLE: Duration = Duration::from_secs(1);
const LONG_TRAY_SETTLE: Duration = Duration::from_secs(15);
const INTERVAL: Duration = Duration::from_millis(1250);
// Use M0's whole-sample deadline for both host and WebView2 shutdown.
const TIMEOUT: Duration = Duration::from_secs(30);
const IDLE_ATTEMPTS: u32 = 4;

pub(super) fn run() -> ExitCode {
    match measure() {
        Ok(output) => {
            println!("{output}");
            ExitCode::SUCCESS
        }
        Err(output) => {
            eprintln!("{output}");
            ExitCode::FAILURE
        }
    }
}

fn measure() -> std::result::Result<Value, Value> {
    let mut args = env::args_os().skip(1);
    let (samples, tray_settle) = match (
        args.next().as_deref().and_then(|arg| arg.to_str()),
        args.next(),
    ) {
        (None | Some("--samples=10"), None) => (10, SETTLE),
        (Some("--samples=1"), None) => (1, SETTLE),
        (Some("--long-tray"), None) => (1, LONG_TRAY_SETTLE),
        _ => return Err(json!({"error": "use --samples=1, --samples=10 or --long-tray"})),
    };

    let (runtime, mut source) = sibling().map_err(|error| json!({"error": error}))?;
    let digest = sha256(&mut source).map_err(|error| json!({"error": error}))?;
    let base = runtime.join("m1-p");
    match fs::create_dir(&base) {
        Ok(()) => {}
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
        Err(_) => return Err(json!({"error": "create benchmark root"})),
    }
    check_local(&base, true).map_err(|error| json!({"error": error}))?;
    let run = tempfile::Builder::new()
        .prefix("measure-")
        .tempdir_in(&base)
        .map_err(|_| json!({"error": "create benchmark run"}))?;

    let result = (|| -> std::result::Result<Value, Value> {
        let mut runs = Vec::with_capacity(samples);
        for index in 1..=samples {
            let directory = run.path().join(format!("sample-{index}"));
            fs::create_dir(&directory)
                .map_err(|_| json!({"sample": index, "error": "create sample directory"}))?;
            let sample =
                sample(&directory, &mut source, &digest, tray_settle).map_err(|mut error| {
                    error["sample"] = json!(index);
                    error
                })?;
            runs.push(sample);
        }
        Ok(aggregate(&runs, tray_settle))
    })();

    let profiles_removed = run.close().is_ok();
    match result {
        Ok(mut output) if profiles_removed => {
            output["cleanup"]["profilesRemoved"] = json!(true);
            Ok(output)
        }
        Ok(_) => Err(json!({"error": "remove benchmark run", "profilesRemoved": false})),
        Err(mut error) => {
            error["profilesRemoved"] = json!(profiles_removed);
            Err(error)
        }
    }
}

fn check_local(path: &Path, directory: bool) -> Result<()> {
    let entry = fs::symlink_metadata(path).map_err(|_| "missing benchmark location")?;
    if entry.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
        || (directory && !entry.is_dir())
        || (!directory && !entry.is_file())
    {
        return Err("benchmark location has an unexpected file type");
    }
    Ok(())
}

fn sibling() -> Result<(PathBuf, File)> {
    let workspace = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .ok_or("missing benchmark workspace")?;
    let runtime = workspace.join(".runtime");
    let target = runtime.join("m1-target");
    let release = target.join("release");
    let examples = release.join("examples");
    for directory in [&runtime, &target, &release, &examples] {
        check_local(directory, true)?;
    }
    let expected = examples.join("measure.exe");
    check_local(&expected, false)?;
    let current = env::current_exe().map_err(|_| "locate benchmark runner")?;
    if fs::canonicalize(current).map_err(|_| "resolve benchmark runner")?
        != fs::canonicalize(expected).map_err(|_| "resolve Cargo example")?
    {
        return Err("run the Cargo release example in the M1 target directory");
    }
    let executable = release.join(HOST);
    check_local(&executable, false)?;
    Ok((runtime, pin(&executable)?))
}

fn pin(path: &Path) -> Result<File> {
    // Deny writers and renames while this image is being verified or launched.
    let file = OpenOptions::new()
        .read(true)
        .share_mode(FILE_SHARE_READ)
        .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
        .map_err(|_| "open benchmark executable")?;
    let entry = file
        .metadata()
        .map_err(|_| "inspect benchmark executable")?;
    if !entry.is_file() || entry.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("benchmark executable must be a local regular file");
    }
    Ok(file)
}

fn sha256(file: &mut File) -> Result<[u8; 32]> {
    let mut hash = Sha256::new();
    let mut buffer = [0; 16 * 1024];
    file.rewind().map_err(|_| "rewind benchmark executable")?;
    loop {
        let length = file
            .read(&mut buffer)
            .map_err(|_| "read benchmark executable")?;
        if length == 0 {
            return Ok(hash.finalize().into());
        }
        hash.update(&buffer[..length]);
    }
}

fn copy_image(directory: &Path, source: &mut File, digest: &[u8; 32]) -> Result<(PathBuf, File)> {
    let executable_dir = directory.join("单文件 Preview");
    fs::create_dir(&executable_dir).map_err(|_| "create isolated executable directory")?;
    let executable = executable_dir.join(HOST);
    source.rewind().map_err(|_| "rewind sibling executable")?;
    let mut output = File::create_new(&executable).map_err(|_| "create isolated executable")?;
    io::copy(source, &mut output).map_err(|_| "copy sibling executable")?;
    drop(output);
    check_local(&executable, false)?;
    let mut image = pin(&executable)?;
    if &sha256(&mut image)? != digest {
        return Err("isolated executable differs from the sibling");
    }
    Ok((executable, image))
}

fn environment(directory: &Path) -> Result<[(&'static str, PathBuf); 10]> {
    let windows = PathBuf::from(env::var_os("SystemRoot").ok_or("missing SystemRoot")?);
    if !windows.is_absolute() {
        return Err("SystemRoot must be absolute");
    }
    let appdata = directory.join("app-data");
    let local = directory.join("local-app-data");
    let home = directory.join("home");
    let profile = directory.join("profile");
    let temp = directory.join("temp");
    for child in [&appdata, &local, &home, &profile, &temp] {
        fs::create_dir(child).map_err(|_| "create isolated environment")?;
    }
    // The profile is created exclusively above and reserved for the host.
    Ok([
        ("APPDATA", appdata),
        ("LOCALAPPDATA", local),
        ("M1_PROFILE", profile),
        ("PATH", windows.join("System32")),
        ("SystemRoot", windows.clone()),
        ("TEMP", temp.clone()),
        ("TMP", temp.clone()),
        ("TMPDIR", temp),
        ("USERPROFILE", home),
        ("WINDIR", windows),
    ])
}

struct Sample {
    startup: Duration,
    close: Duration,
    restore: Duration,
    quit: Duration,
    tree_exit: Duration,
    open: Idle,
    tray: Idle,
    restored: Tree,
}

struct Idle {
    private_mib: f64,
    cpu_percent: f64,
    processes: u32,
    webview2: u32,
    rejected: u32,
}

fn sample(
    directory: &Path,
    source: &mut File,
    digest: &[u8; 32],
    tray_settle: Duration,
) -> std::result::Result<Sample, Value> {
    let setup = |error| json!({"stage": "setup", "error": error});
    if !directory.is_absolute() {
        return Err(setup("sample directory must be absolute"));
    }
    let (exe, _image) = copy_image(directory, source, digest).map_err(setup)?;
    let env = environment(directory).map_err(setup)?;
    let mut child = Child::launch(&exe, &env).map_err(setup)?;
    let deadline = child.started + TIMEOUT + (tray_settle - SETTLE);
    let mut stage = "startup";
    match lifecycle(&mut child, deadline, tray_settle, &mut stage) {
        Ok(sample) => Ok(sample),
        Err(error) => {
            let exit_code = child.exit_code();
            let cleaned = child.terminate().is_ok();
            Err(json!({
                "stage": stage, "error": error, "exitCode": exit_code, "processesCleaned": cleaned
            }))
        }
    }
}

fn lifecycle(
    child: &mut Child,
    deadline: Instant,
    tray_settle: Duration,
    stage: &mut &'static str,
) -> Result<Sample> {
    let startup = child.expect(Marker::Ready, child.started, deadline)?;
    *stage = "open-idle";
    let open = idle(child, SETTLE, deadline)?;
    if open.webview2 == 0 {
        return Err("open sample has no verified WebView2 process");
    }
    *stage = "close";
    let close_sent = child.send(b"CLOSE\n")?;
    let close = child.expect(Marker::Closed, close_sent, deadline)?;
    *stage = "tray-idle";
    let tray = idle(child, tray_settle, deadline)?;
    *stage = "restore";
    let show_sent = child.send(b"SHOW\n")?;
    let restore = child.expect(Marker::Ready, show_sent, deadline)?;
    let restored = restored_tree(child, deadline.min(Instant::now() + SETTLE))?;
    *stage = "quit";
    let quit_sent = child.send(b"QUIT\n")?;
    let quit = child.wait_for_exit(deadline)? - quit_sent;
    *stage = "cleanup";
    // WebView2 can release the profile and its processes asynchronously after the host exits.
    let tree_exit = child.wait_empty(deadline)? - quit_sent;
    child.expect(Marker::Eof, quit_sent, deadline)?;
    Ok(Sample {
        startup,
        close,
        restore,
        quit,
        tree_exit,
        open,
        tray,
        restored,
    })
}

fn restored_tree(child: &Child, deadline: Instant) -> Result<Tree> {
    loop {
        if let Some(tree) = child.tree()? {
            return if tree.webview2_count() > 0 {
                Ok(tree)
            } else {
                Err("restored preview has no verified WebView2 process")
            };
        }
        pause(Duration::from_millis(20), deadline).map_err(|_| "unstable restored process tree")?;
    }
}

fn pause(duration: Duration, deadline: Instant) -> Result<()> {
    if Instant::now() + duration >= deadline {
        return Err("sample timed out during idle measurement");
    }
    thread::sleep(duration);
    Ok(())
}

fn idle(child: &Child, settle: Duration, deadline: Instant) -> Result<Idle> {
    pause(settle, deadline)?;
    for rejected in 0..IDLE_ATTEMPTS {
        let before = child.tree()?;
        let started = Instant::now();
        pause(INTERVAL, deadline)?;
        let after = child.tree()?;
        let interval = started.elapsed().as_secs_f64();
        if let (Some(before), Some(after)) = (before, after) {
            if let Some(cpu_ticks) = after.cpu_delta(&before) {
                return Ok(Idle {
                    private_mib: after.private_bytes() as f64 / (1024.0 * 1024.0),
                    cpu_percent: cpu_ticks as f64 / (100_000.0 * interval),
                    processes: after.process_count(),
                    webview2: after.webview2_count(),
                    rejected,
                });
            }
        }
    }
    Err("idle sample rejected four intervals")
}

fn summarize(values: impl Iterator<Item = f64>) -> Value {
    let mut values: Vec<_> = values.collect();
    values.sort_by(f64::total_cmp);
    let middle = values.len() / 2;
    let median = (values[middle] + values[(values.len() - 1) / 2]) / 2.0;
    let round = |value: f64| (value * 100.0).round() / 100.0;
    json!({
        "median": round(median),
        "min": round(values[0]),
        "max": round(values[values.len() - 1])
    })
}

fn aggregate(runs: &[Sample], tray_settle: Duration) -> Value {
    let elapsed = |field: fn(&Sample) -> Duration| {
        summarize(runs.iter().map(|run| field(run).as_secs_f64() * 1000.0))
    };
    let state = |field: fn(&Sample) -> &Idle| {
        let metrics = || runs.iter().map(field);
        json!({
            "privateMiB": summarize(metrics().map(|idle| idle.private_mib)),
            "idleCpuPercentOfOneCore": summarize(metrics().map(|idle| idle.cpu_percent)),
            "processCount": summarize(metrics().map(|idle| f64::from(idle.processes))),
            "webView2Processes": summarize(metrics().map(|idle| f64::from(idle.webview2))),
            "rejectedIntervals": metrics().map(|idle| idle.rejected).sum::<u32>()
        })
    };
    json!({
        "samples": runs.len(),
        "idleSettleMs": SETTLE.as_millis(),
        "traySettleMs": tray_settle.as_millis(),
        "idleIntervalMs": INTERVAL.as_millis(),
        "elapsed": {
            "startupMs": elapsed(|run| run.startup),
            "closeToTrayMs": elapsed(|run| run.close),
            "restoreMs": elapsed(|run| run.restore),
            "quitToExitMs": elapsed(|run| run.quit),
            "quitToTreeExitMs": elapsed(|run| run.tree_exit)
        },
        "open": state(|run| &run.open),
        "tray": state(|run| &run.tray),
        "restored": {
            "processCount": summarize(runs.iter().map(|run| f64::from(run.restored.process_count()))),
            "webView2Processes": summarize(runs.iter().map(|run| f64::from(run.restored.webview2_count())))
        },
        "exitCode": 0,
        "cleanup": {"remainingProcesses": 0}
    })
}
