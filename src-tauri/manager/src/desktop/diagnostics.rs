use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    os::windows::fs::MetadataExt,
    path::{Component, Path, PathBuf, Prefix},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use aliasmode_manager::{
    model::{
        validate_request, Api, Binding, Cancel, Fault, Node, Preferences, Progress, Source, State,
    },
    store::Store,
};
use serde_json::{json, Value};
use tauri::{AppHandle, LogicalSize, Manager, WebviewWindow, WebviewWindowBuilder, Wry};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, SetLayeredWindowAttributes, SetWindowLongPtrW, ShowWindow, GWL_EXSTYLE,
    LWA_ALPHA, SW_SHOWNOACTIVATE, WS_EX_LAYERED, WS_EX_NOACTIVATE,
};

use super::{
    allowed_navigation, desktop_error, internal, request_exit, show, Host, HostResult, Tray,
    HEIGHT, TRAY, WIDTH,
};

const PORT: u16 = 10808;
const COUNT: u16 = 120;
const PREFIX: &str = "ManagerDiagnostic:";
const FIXTURE: &str = "00000000-0000-4000-8000-000000000001";
const FIRST_NODE: &str = "00000000-0000-4000-8000-000000000002";
const HELD_NODE: &str = "00000000-0000-4000-8000-000000000079";

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Smoke,
    Benchmark,
    TrayStart,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Step {
    Opening,
    Ready,
    Scaling,
    Minimizing,
    AwaitingClose,
    Closing,
    Tray,
    Quit,
}

struct Protocol {
    step: Step,
    opened: u32,
    closed: u32,
}

pub(super) struct Run {
    mode: Mode,
    protocol: Mutex<Protocol>,
    cancelled: AtomicBool,
}

impl Run {
    pub(super) fn seed(&self, root: &Path) -> Api<()> {
        let nodes: Vec<_> = (2..COUNT + 2)
            .map(|id| {
                let name = format!("合成节点 {}", id - 1);
                Node {
                    id: fixture_id(id),
                    source_id: FIXTURE.into(),
                    raw_mapping: json!({ "name": name, "type": "ss", "server": "192.0.2.1", "port": 8340, "cipher": "aes-128-gcm", "password": "fixture" }),
                    name,
                    source_status: "present".into(),
                }
            })
            .collect();
        let state = State {
            revision: 1,
            sources: vec![Source {
                id: FIXTURE.into(),
                subscription_name: "合成订阅".into(),
                url: "https://subscription.example.invalid/fixture".into(),
                last_read_at: "2025-01-01T00:00:00.000Z".into(),
                groups: Vec::new(),
                skipped_count: None,
                usage: None,
                auto_update_minutes: None,
            }],
            port_bindings: vec![Binding {
                id: fixture_id(COUNT + 2),
                port: PORT,
                label: "合成端口".into(),
                description: None,
                group: None,
                node_id: Some(FIRST_NODE.into()),
            }],
            nodes,
            ..State::default()
        };
        Store::open(root)?.commit(
            0,
            &state,
            &Preferences {
                close_to_tray: self.mode != Mode::TrayStart,
                start_hidden: self.mode == Mode::TrayStart,
                core: None,
            },
        )
    }

    pub(super) fn intercept(
        &self,
        label: &str,
        method: &str,
        request: &Value,
        cancel: &Cancel,
        progress: Option<&Progress>,
    ) -> Api<Option<Value>> {
        match method {
            "getState" | "getStandalone" => return Ok(None),
            "saveBinding" if self.mode == Mode::Smoke => return Ok(None),
            "pingNodes" if self.mode == Mode::Smoke => {}
            // Immutable fixture, no trust changes, runtime starts or network operations.
            _ => return Err(Fault::new("APPROVAL_UNAVAILABLE", "ipc")),
        }
        validate_request(method, request)?;
        let node = request["nodeIds"]
            .as_array()
            .filter(|ids| ids.len() == 1)
            .and_then(|ids| ids[0].as_str())
            .ok_or_else(internal)?;
        let send = progress.ok_or_else(internal)?;
        if node == FIRST_NODE {
            let sample = json!({ "nodeId": node, "status": "ok", "delayMs": 23, "totalMs": 37 });
            send(sample.clone());
            return Ok(Some(json!({ "results": [sample] })));
        }
        if node != HELD_NODE || label != "manager-1" {
            return Err(Fault::new("NOT_FOUND", "ping"));
        }
        send(json!({ "nodeId": node, "status": "unavailable", "delayMs": null }));
        let deadline = Instant::now() + Duration::from_secs(12);
        while Instant::now() < deadline {
            if cancel.cancelled() {
                self.cancelled.store(true, Ordering::Release);
                return Err(Fault::new("CANCELLED", "ipc"));
            }
            thread::sleep(Duration::from_millis(20));
        }
        Err(internal())
    }
}

fn fixture_id(id: u16) -> String {
    format!("00000000-0000-4000-8000-{id:012x}")
}

pub(super) fn prepare() -> HostResult<(Run, PathBuf)> {
    let mut args = env::args_os().skip(1);
    let mode = match (
        args.next().as_deref().and_then(|arg| arg.to_str()),
        args.next(),
    ) {
        (Some("--smoke"), None) => Mode::Smoke,
        (Some("--benchmark"), None) => Mode::Benchmark,
        (Some("--tray-start"), None) => Mode::TrayStart,
        _ => return Err("arguments"),
    };
    let profile = PathBuf::from(env::var_os("M1_PROFILE").ok_or("profile-required")?);
    let Some(Component::Prefix(prefix)) = profile.components().next() else {
        return Err("profile-absolute");
    };
    if !profile.is_absolute()
        || !matches!(prefix.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_))
        || profile
            .components()
            .any(|part| matches!(part, Component::ParentDir))
    {
        return Err("profile-absolute");
    }
    // The existing measure runner owns profiles under .runtime/m1-p. All other
    // diagnostic runs use the Rust candidate's isolated workspace subtree.
    if !profile.ancestors().skip(1).any(|parent| {
        parent.ends_with(Path::new(".runtime").join("rust-full"))
            || (mode == Mode::Benchmark && parent.ends_with(Path::new(".runtime").join("m1-p")))
    }) {
        return Err("profile-isolation");
    }
    let ancestors: Vec<_> = profile.ancestors().collect();
    for location in ancestors.into_iter().rev() {
        let info = fs::symlink_metadata(location).map_err(|_| "profile-access")?;
        if !info.is_dir() || info.file_attributes() & 0x400 != 0 {
            return Err("profile-directory");
        }
    }
    let profile = profile.canonicalize().map_err(|_| "profile-access")?;
    if profile
        .read_dir()
        .map_err(|_| "profile-access")?
        .next()
        .is_some()
    {
        return Err("profile-not-empty");
    }
    // If two hosts are pointed at the same empty profile, only one can claim it.
    fs::create_dir(profile.join("desktop-run")).map_err(|_| "profile-claim")?;
    Ok((
        Run {
            mode,
            protocol: Mutex::new(Protocol {
                step: Step::Opening,
                opened: 0,
                closed: 0,
            }),
            cancelled: AtomicBool::new(false),
        },
        profile,
    ))
}

pub(super) fn window_builder<'a>(
    builder: WebviewWindowBuilder<'a, Wry, AppHandle>,
    run: &Arc<Run>,
    first: bool,
) -> WebviewWindowBuilder<'a, Wry, AppHandle> {
    let script = include_str!("diagnostics.js");
    let run = run.clone();
    builder
        .visible(false)
        .focused(false)
        .focusable(false)
        .skip_taskbar(true)
        .initialization_script(format!(
            "const isSmoke = {};\nconst isTrayStart = {};\nconst firstWindow = {first};\n{script}",
            run.mode == Mode::Smoke,
            run.mode == Mode::TrayStart
        ))
        .on_document_title_changed(move |window, title| {
            if !title.starts_with(PREFIX) {
                return;
            }
            let app = window.app_handle().clone();
            let run = run.clone();
            let handle = app.clone();
            let _ = app.run_on_main_thread(move || {
                if let Err(stage) = report(&window, &run, &title[PREFIX.len()..]) {
                    desktop_error(&handle, stage);
                }
            });
        })
}

pub(super) fn reveal(window: &WebviewWindow) -> HostResult {
    window
        .set_size(LogicalSize::new(WIDTH, HEIGHT))
        .map_err(|_| "window-size")?;
    let hwnd = window.hwnd().map_err(|_| "window-handle")?.0;
    // Keep animation frames running without focusing the test window or showing
    // any desktop content. Only the newly created diagnostic HWND is touched.
    unsafe {
        let wanted =
            GetWindowLongPtrW(hwnd, GWL_EXSTYLE) | (WS_EX_LAYERED | WS_EX_NOACTIVATE) as isize;
        SetWindowLongPtrW(hwnd, GWL_EXSTYLE, wanted);
        if GetWindowLongPtrW(hwnd, GWL_EXSTYLE) != wanted
            || SetLayeredWindowAttributes(hwnd, 0, 0, LWA_ALPHA) == 0
        {
            return Err("window-opacity");
        }
        ShowWindow(hwnd, SW_SHOWNOACTIVATE);
    }
    Ok(())
}

fn marker(text: &str) -> HostResult {
    let mut output = io::stdout().lock();
    writeln!(output, "{text}")
        .and_then(|()| output.flush())
        .map_err(|_| "stdout")
}

fn click_close(window: &WebviewWindow) -> HostResult {
    window
        .eval("window.dispatchEvent(new Event('manager-smoke-close'))")
        .map_err(|_| "close-probe")
}

fn probe_minimize(window: &WebviewWindow) -> HostResult {
    if window.is_minimized().map_err(|_| "minimize-state")? {
        return Err("minimize-initial-state");
    }
    window
        .eval("window.dispatchEvent(new Event('manager-smoke-minimize'))")
        .map_err(|_| "minimize-probe")?;
    let window = window.clone();
    thread::Builder::new()
        .name("desktop-smoke-minimize".into())
        .spawn(move || {
            // A minimized WebView can suspend script execution. Observe the native
            // state from the host before restoring the transparent diagnostic window.
            let result = wait_for_minimize(&window);
            let handle = window.app_handle().clone();
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                if let Err(stage) = result.and_then(|()| restore_after_minimize(&window)) {
                    desktop_error(&app, stage);
                }
            });
        })
        .map_err(|_| "minimize-observer")?;
    Ok(())
}

fn wait_for_minimize(window: &WebviewWindow) -> HostResult {
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if window.is_minimized().map_err(|_| "minimize-state")? {
            return Ok(());
        }
        thread::sleep(Duration::from_millis(20));
    }
    Err("minimize-timeout")
}

fn restore_after_minimize(window: &WebviewWindow) -> HostResult {
    let host = window.state::<Host>();
    host.session(window.label())
        .map_err(|_| "restore-session")?;
    let mut protocol = host
        .diagnostics
        .protocol
        .lock()
        .map_err(|_| "protocol-state")?;
    if protocol.step != Step::Minimizing || protocol.opened != 2 {
        return Err("restore-state");
    }
    protocol.step = Step::AwaitingClose;
    drop(protocol);
    let hwnd = window.hwnd().map_err(|_| "window-handle")?.0;
    unsafe { ShowWindow(hwnd, SW_SHOWNOACTIVATE) };
    if window.is_minimized().map_err(|_| "minimize-state")? {
        return Err("restore-minimized");
    }
    click_close(window)
}

fn report(window: &WebviewWindow, run: &Run, message: &str) -> HostResult {
    let app = window.app_handle();
    let host = app.state::<Host>();
    host.session(window.label()).map_err(|_| "report-session")?;
    if !window.url().is_ok_and(|url| allowed_navigation(&url)) {
        return Err("report-origin");
    }
    let mut protocol = run.protocol.lock().map_err(|_| "protocol-state")?;
    if message == "controls-failed" {
        return Err("renderer-window-controls");
    }
    if message == "scaled" && protocol.step == Step::Scaling && protocol.opened == 1 {
        protocol.step = Step::AwaitingClose;
        drop(protocol);
        return click_close(window);
    }
    if message != "ready:1280:800" || protocol.step != Step::Opening {
        return Err("renderer-probe");
    }
    protocol.opened += 1;
    if run.mode == Mode::TrayStart {
        let shell = host.shell.lock().map_err(|_| "shell-state")?;
        if shell.generation != 1
            || shell.tray != Tray::Absent
            || app.tray_by_id(TRAY).is_some()
            || app.webview_windows().len() != 1
        {
            return Err("tray-start-restore-state");
        }
    }
    if run.mode != Mode::Smoke {
        protocol.step = Step::Ready;
        return marker("READY");
    }
    if protocol.opened == 1 {
        protocol.step = Step::Scaling;
        drop(protocol);
        window.set_zoom(1.25).map_err(|_| "zoom-set")?;
        return window
            .eval("window.dispatchEvent(new Event('manager-smoke-scale'))")
            .map_err(|_| "zoom-probe");
    }
    protocol.step = Step::Minimizing;
    drop(protocol);
    probe_minimize(window)
}

pub(super) fn close_requested(run: &Run, tray_close: bool) -> HostResult {
    let (expected, next) = match (run.mode, tray_close) {
        (Mode::Smoke, true) => (Step::AwaitingClose, Step::Closing),
        (Mode::TrayStart, false) => (Step::Closing, Step::Quit),
        (Mode::TrayStart, true) => return Err("tray-start-close-policy"),
        _ => return Ok(()),
    };
    let mut protocol = run.protocol.lock().map_err(|_| "protocol-state")?;
    if protocol.step != expected {
        return Err("close-request-state");
    }
    protocol.step = next;
    Ok(())
}

pub(super) fn closed(app: &AppHandle, run: &Run) -> HostResult {
    let mut protocol = run.protocol.lock().map_err(|_| "protocol-state")?;
    if protocol.step != Step::Closing {
        return Err("close-state");
    }
    protocol.step = Step::Tray;
    protocol.closed += 1;
    if run.mode == Mode::Benchmark {
        return marker("CLOSED");
    }
    let handle = app.clone();
    if protocol.closed == 1 {
        drop(protocol);
        return app
            .run_on_main_thread(move || {
                let host = handle.state::<Host>();
                let result = host
                    .diagnostics
                    .protocol
                    .lock()
                    .map(|mut state| state.step = Step::Opening);
                if result.is_err() {
                    desktop_error(&handle, "protocol-state");
                } else if let Err(stage) = show(&handle) {
                    desktop_error(&handle, stage);
                }
            })
            .map_err(|_| "restore-dispatch");
    }
    protocol.step = Step::Quit;
    drop(protocol);
    request_exit(app, 0);
    Ok(())
}

pub(super) fn succeeded(run: &Run) -> HostResult {
    let protocol = run.protocol.lock().map_err(|_| "protocol-state")?;
    if run.mode == Mode::TrayStart {
        if protocol.step != Step::Quit || protocol.opened != 1 || protocol.closed != 0 {
            return Err("tray-start-quit-state");
        }
        return marker("TRAY_START_OK");
    }
    if protocol.step != Step::Quit || protocol.opened != 2 {
        return Err("quit-state");
    }
    if run.mode == Mode::Smoke {
        if protocol.closed != 2 || !run.cancelled.load(Ordering::Acquire) {
            return Err("smoke-lifecycle");
        }
        marker("SMOKE_OK opened=2 closed=2 scaled=1 bridge=1 channel=1 cancelled=1")?;
    }
    Ok(())
}

fn command(app: &AppHandle, run: &Run, line: &str) -> HostResult {
    let mut protocol = run.protocol.lock().map_err(|_| "protocol-state")?;
    match (line, protocol.step, protocol.opened, protocol.closed) {
        ("CLOSE\n" | "CLOSE\r\n", Step::Ready, 1, 0) => {
            protocol.step = Step::Closing;
            drop(protocol);
            app.get_webview_window("manager-1")
                .ok_or("close-window")?
                .close()
                .map_err(|_| "window-close")
        }
        ("SHOW\n" | "SHOW\r\n", Step::Tray, 0, 0) | ("SHOW\n" | "SHOW\r\n", Step::Tray, 1, 1) => {
            protocol.step = Step::Opening;
            drop(protocol);
            show(app)
        }
        ("QUIT\n" | "QUIT\r\n", Step::Ready, 2, 1) => {
            protocol.step = Step::Quit;
            drop(protocol);
            request_exit(app, 0);
            Ok(())
        }
        _ => Err("stdin-command"),
    }
}

// --tray-start uses a fresh M1_PROFILE under .runtime/rust-full. Wait for
// TRAY_READY before sending SHOW, then wait for READY and send CLOSE. Each
// command is a line on stdin. Successful shutdown emits TRAY_START_OK.
pub(super) fn start(app: &AppHandle, run: &Arc<Run>) -> HostResult {
    if run.mode == Mode::TrayStart {
        let host = app.state::<Host>();
        let shell = host.shell.lock().map_err(|_| "shell-state")?;
        if shell.window.is_some()
            || shell.generation != 0
            || shell.tray != Tray::Startup
            || app.tray_by_id(TRAY).is_none()
            || !app.webview_windows().is_empty()
            || host
                .profile
                .try_exists()
                .map_err(|_| "tray-start-profile")?
        {
            return Err("tray-start-cold-state");
        }
        drop(shell);
        run.protocol.lock().map_err(|_| "protocol-state")?.step = Step::Tray;
        marker("TRAY_READY")?;
    }
    let handle = app.clone();
    let run = run.clone();
    thread::Builder::new()
        .name("desktop-diagnostic".into())
        .spawn(move || {
            if run.mode == Mode::Smoke {
                thread::sleep(Duration::from_secs(45));
                let app = handle.clone();
                let _ = handle.run_on_main_thread(move || desktop_error(&app, "smoke-timeout"));
                return;
            }
            let mut input = io::stdin().lock();
            loop {
                let mut line = String::new();
                let count = input.by_ref().take(16).read_line(&mut line).unwrap_or(0);
                let done = count == 0
                    || matches!(line.as_str(), "QUIT\n" | "QUIT\r\n")
                    || (run.mode == Mode::TrayStart
                        && matches!(line.as_str(), "CLOSE\n" | "CLOSE\r\n"));
                let app = handle.clone();
                let run = run.clone();
                let dispatch = handle.run_on_main_thread(move || {
                    if let Err(stage) = command(&app, &run, &line) {
                        desktop_error(&app, stage);
                    }
                });
                if done || dispatch.is_err() {
                    break;
                }
            }
        })
        .map_err(|_| "diagnostics-start")?;
    Ok(())
}
