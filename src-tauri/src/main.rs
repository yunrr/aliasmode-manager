#![windows_subsystem = "windows"]

use std::{
    env, fs,
    io::{self, BufRead, Read, Write},
    os::windows::fs::MetadataExt,
    path::PathBuf,
    ptr::null_mut,
    sync::{mpsc, Mutex},
    time::Duration,
};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::Channel,
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    AppHandle, LogicalSize, Manager, RunEvent, Url, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};
use windows_sys::Win32::UI::WindowsAndMessaging::{
    GetWindowLongPtrW, MessageBoxW, SetLayeredWindowAttributes, SetWindowLongPtrW, ShowWindow,
    GWL_EXSTYLE, LWA_ALPHA, MB_ICONERROR, SW_SHOWNOACTIVATE, WS_EX_LAYERED, WS_EX_NOACTIVATE,
};

const PAGE: &str = "https://tauri.localhost/index.html?demo=1";
const PORT: u16 = 10808;
const WIDTH: u32 = 1280;
const HEIGHT: u32 = 800;
const ZOOM: f64 = 1.25;
const ACTIONS: &str = include_str!("bootstrap.js");

type HostResult = Result<(), &'static str>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Interactive,
    Smoke,
    Benchmark,
}

impl Mode {
    fn scripted(self) -> bool {
        self != Self::Interactive
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Tray,
    Loading,
    Open,
    Scaling,
    Closing,
}

#[derive(Clone, Copy)]
enum Action {
    Show,
    Close,
    Quit,
}

struct Session {
    phase: Phase,
    generation: u32,
    opened: u32,
    closed: u32,
    scaled: u32,
    ratio: f64,
    stream_started: bool,
    streamed: bool,
    ack: Option<mpsc::SyncSender<()>>,
}

impl Session {
    fn label(&self) -> String {
        format!("preview-{}", self.generation)
    }
}

struct Host {
    mode: Mode,
    profile: PathBuf,
    session: Mutex<Session>,
}

#[derive(Serialize, Clone)]
struct Snapshot {
    port: u16,
    source: &'static str,
}

#[derive(Serialize, Clone)]
struct Sample {
    sequence: u8,
    port: u16,
}

#[derive(Deserialize)]
struct Probe {
    port: u16,
    width: u32,
    height: u32,
    ratio: f64,
    has_manager_api: bool,
}

fn marker(message: &str) -> HostResult {
    let mut output = io::stdout().lock();
    writeln!(output, "{message}").map_err(|_| "stdout")?;
    output.flush().map_err(|_| "stdout")
}

fn fail(app: &AppHandle, stage: &'static str) {
    eprintln!("M1_ERROR {stage}");
    app.exit(1);
}

fn popup(message: &str) {
    let message: Vec<u16> = message.encode_utf16().chain(Some(0)).collect();
    let title: Vec<u16> = "AliasMode M1".encode_utf16().chain(Some(0)).collect();
    // The buffers remain valid and NUL-terminated throughout the synchronous call.
    unsafe { MessageBoxW(null_mut(), message.as_ptr(), title.as_ptr(), MB_ICONERROR) };
}

fn scripted_profile() -> Result<PathBuf, &'static str> {
    let profile = PathBuf::from(env::var_os("M1_PROFILE").ok_or("profile-required")?);
    if !profile.is_absolute() {
        return Err("profile-absolute");
    }
    let info = fs::symlink_metadata(&profile).map_err(|_| "profile-missing")?;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    if !info.is_dir() || info.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        return Err("profile-directory");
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
    Ok(profile)
}

fn runtime_overrides_present() -> bool {
    [
        "WEBVIEW2_USER_DATA_FOLDER",
        "WEBVIEW2_BROWSER_EXECUTABLE_FOLDER",
        "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
        "WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER",
        "WEBVIEW2_RELEASE_CHANNEL_PREFERENCE",
        "WEBVIEW2_CHANNEL_SEARCH_KIND",
        "WEBVIEW2_RELEASE_CHANNELS",
    ]
    .iter()
    .any(|key| env::var_os(key).is_some())
}

fn allowed_navigation(url: &Url) -> bool {
    url.as_str() == PAGE
}

fn reveal_scripted(window: &WebviewWindow) -> HostResult {
    let hwnd = window.hwnd().map_err(|_| "window-handle")?.0;
    // Only the newly created preview HWND is touched, on the event loop thread.
    unsafe {
        let style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let wanted = style | (WS_EX_LAYERED | WS_EX_NOACTIVATE) as isize;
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

fn show(app: &AppHandle) -> HostResult {
    let host = app.state::<Host>();
    let label = {
        let mut session = host.session.lock().unwrap();
        if session.phase != Phase::Tray {
            if host.mode == Mode::Interactive && session.phase != Phase::Closing {
                if let Some(window) = app.get_webview_window(&session.label()) {
                    window.unminimize().map_err(|_| "window-restore")?;
                    window.set_focus().map_err(|_| "window-focus")?;
                }
            }
            return if host.mode.scripted() {
                Err("show-state")
            } else {
                Ok(())
            };
        }
        session.generation += 1;
        session.phase = if host.mode.scripted() {
            Phase::Loading
        } else {
            Phase::Open
        };
        session.stream_started = false;
        session.streamed = false;
        session.ack = None;
        session.label()
    };
    let mut builder = WebviewWindowBuilder::new(app, label, WebviewUrl::App("index.html?demo=1".into()))
        .title("AliasMode M1 合成预览")
        .inner_size(f64::from(WIDTH), f64::from(HEIGHT))
        .use_https_scheme(true)
        .data_directory(host.profile.clone())
        .on_navigation(allowed_navigation)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .disable_drag_drop_handler()
        .additional_browser_args("--disable-background-networking --disable-component-update --disable-sync --no-pings --no-first-run");
    if host.mode.scripted() {
        builder = builder
            .decorations(false)
            .visible(false)
            .focused(false)
            .focusable(false)
            .skip_taskbar(true)
            .initialization_script(if host.mode == Mode::Smoke {
                format!("const m1Smoke = true;\n{ACTIONS}")
            } else {
                format!("const m1Smoke = false;\n{ACTIONS}")
            });
    }
    let window = builder.build().map_err(|_| "window-create")?;
    if host.mode.scripted() {
        // The initial Windows sizing can be constrained by the display work area.
        window
            .set_size(LogicalSize::new(WIDTH, HEIGHT))
            .map_err(|_| "window-size")?;
        reveal_scripted(&window)?;
    }
    Ok(())
}

fn action(app: &AppHandle, action: Action) -> HostResult {
    match action {
        Action::Show => show(app),
        Action::Close => {
            let host = app.state::<Host>();
            let session = host.session.lock().unwrap();
            if session.phase != Phase::Open {
                return Err("close-state");
            }
            let label = session.label();
            drop(session);
            app.get_webview_window(&label)
                .ok_or("close-window")?
                .close()
                .map_err(|_| "window-close")
        }
        Action::Quit => {
            app.exit(0);
            Ok(())
        }
    }
}

fn dispatch(app: &AppHandle, requested: Action) {
    if let Err(stage) = action(app, requested) {
        fail(app, stage);
    }
}

fn read_commands(app: AppHandle) {
    std::thread::spawn(move || {
        let mut input = io::stdin().lock();
        loop {
            let mut line = String::new();
            let requested = match input.by_ref().take(16).read_line(&mut line) {
                Ok(_) => match line.as_str() {
                    "SHOW\n" | "SHOW\r\n" => Some(Action::Show),
                    "CLOSE\n" | "CLOSE\r\n" => Some(Action::Close),
                    "QUIT\n" | "QUIT\r\n" => Some(Action::Quit),
                    _ => None,
                },
                Err(_) => None,
            };
            let handle = app.clone();
            let queued = app.run_on_main_thread(move || match requested {
                Some(requested) => dispatch(&handle, requested),
                None => fail(&handle, "stdin-command"),
            });
            if queued.is_err() || matches!(requested, None | Some(Action::Quit)) {
                break;
            }
        }
    });
}

fn tray(app: &AppHandle) -> HostResult {
    let opened =
        MenuItem::with_id(app, "show", "打开预览", true, None::<&str>).map_err(|_| "tray-menu")?;
    let quit =
        MenuItem::with_id(app, "quit", "退出", true, None::<&str>).map_err(|_| "tray-menu")?;
    let menu = Menu::with_items(app, &[&opened, &quit]).map_err(|_| "tray-menu")?;
    let icon = app.default_window_icon().ok_or("tray-icon")?.clone();
    TrayIconBuilder::with_id("preview")
        .icon(icon)
        .tooltip("AliasMode M1")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => dispatch(app, Action::Show),
            "quit" => dispatch(app, Action::Quit),
            _ => {}
        })
        .build(app)
        .map_err(|_| "tray-create")?;
    Ok(())
}

#[tauri::command]
fn synthetic_snapshot(window: WebviewWindow) -> Result<Snapshot, &'static str> {
    let host = window.state::<Host>();
    let session = host.session.lock().unwrap();
    if host.mode != Mode::Smoke
        || session.phase != Phase::Loading
        || window.label() != session.label()
    {
        return Err("snapshot-state");
    }
    Ok(Snapshot {
        port: PORT,
        source: "synthetic",
    })
}

#[tauri::command]
async fn synthetic_stream(
    window: WebviewWindow,
    stream: Channel<Sample>,
) -> Result<u8, &'static str> {
    let (sender, receiver) = mpsc::sync_channel(1);
    let host = window.state::<Host>();
    {
        let mut session = host.session.lock().unwrap();
        if host.mode != Mode::Smoke
            || session.phase != Phase::Loading
            || window.label() != session.label()
            || session.stream_started
        {
            return Err("stream-state");
        }
        session.stream_started = true;
        session.ack = Some(sender);
    }
    stream
        .send(Sample {
            sequence: 1,
            port: PORT,
        })
        .map_err(|_| "stream-send")?;
    tauri::async_runtime::spawn_blocking(move || receiver.recv_timeout(Duration::from_secs(5)))
        .await
        .map_err(|_| "stream-task")?
        .map_err(|_| "stream-ack")?;
    for sequence in 2..=3 {
        stream
            .send(Sample {
                sequence,
                port: PORT,
            })
            .map_err(|_| "stream-send")?;
    }
    host.session.lock().unwrap().streamed = true;
    Ok(3)
}

#[tauri::command]
fn stream_ack(window: WebviewWindow) -> HostResult {
    let host = window.state::<Host>();
    let mut session = host.session.lock().unwrap();
    if host.mode != Mode::Smoke
        || session.phase != Phase::Loading
        || window.label() != session.label()
    {
        return Err("ack-state");
    }
    session
        .ack
        .take()
        .ok_or("ack-missing")?
        .try_send(())
        .map_err(|_| "ack-send")
}

#[tauri::command]
fn preview_ready(window: WebviewWindow, probe: Option<Probe>) -> HostResult {
    let app = window.app_handle().clone();
    let preview = window.clone();
    window
        .run_on_main_thread(move || {
            if let Err(stage) = check_preview(&app, &preview, probe) {
                fail(&app, stage);
            }
        })
        .map_err(|_| "ready-dispatch")
}

fn check_preview(app: &AppHandle, window: &WebviewWindow, probe: Option<Probe>) -> HostResult {
    let host = app.state::<Host>();
    let mut session = host.session.lock().unwrap();
    if !host.mode.scripted() || window.label() != session.label() {
        return Err("ready-window");
    }
    let probe = probe.ok_or("renderer-probe")?;
    if probe.port != PORT || probe.has_manager_api || !probe.ratio.is_finite() || probe.ratio <= 0.0
    {
        return Err("renderer-content");
    }
    if window.url().map_err(|_| "window-url")?.as_str() != PAGE
        || !window.is_visible().map_err(|_| "window-visible")?
        || window.is_focused().map_err(|_| "window-focus")?
    {
        return Err("window-isolation");
    }

    if session.phase == Phase::Scaling {
        if (probe.ratio / session.ratio - ZOOM).abs() > 0.01
            || probe.width.abs_diff((f64::from(WIDTH) / ZOOM) as u32) > 1
            || probe.height.abs_diff((f64::from(HEIGHT) / ZOOM) as u32) > 1
        {
            return Err("renderer-scale");
        }
        session.scaled += 1;
        session.phase = Phase::Open;
        drop(session);
        window.set_zoom(1.0).map_err(|_| "zoom-reset")?;
        return action(app, Action::Close);
    }

    if session.phase != Phase::Loading {
        return Err("renderer-phase");
    }
    if probe.width != WIDTH || probe.height != HEIGHT {
        eprintln!(
            "M1_VIEWPORT {}x{} scale={}",
            probe.width, probe.height, probe.ratio
        );
        return Err("renderer-viewport");
    }
    if host.mode == Mode::Smoke && !session.streamed {
        return Err("renderer-stream");
    }
    session.opened += 1;
    session.phase = Phase::Open;
    if host.mode == Mode::Benchmark {
        return marker("READY");
    }
    if session.opened == 1 {
        session.ratio = probe.ratio;
        session.phase = Phase::Scaling;
        drop(session);
        window.set_zoom(ZOOM).map_err(|_| "zoom-set")?;
        return window
            .eval("window.dispatchEvent(new Event('m1-scale'))")
            .map_err(|_| "zoom-probe");
    }
    if (session.ratio - probe.ratio).abs() > 0.01
        || session.opened != 2
        || session.closed != 1
        || session.scaled != 1
    {
        return Err("smoke-reopen");
    }
    drop(session);
    action(app, Action::Close)
}

fn window_event(app: &AppHandle, label: &str, event: WindowEvent) -> HostResult {
    let host = app.state::<Host>();
    let mut session = host.session.lock().unwrap();
    if label != session.label() {
        return Ok(());
    }
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            session.phase = Phase::Closing;
            drop(session);
            app.get_webview_window(label)
                .ok_or("destroy-window")?
                .destroy()
                .map_err(|_| "window-destroy")
        }
        WindowEvent::Destroyed if session.phase == Phase::Closing => {
            session.closed += 1;
            session.phase = Phase::Tray;
            if host.mode == Mode::Benchmark {
                return marker("CLOSED");
            }
            if host.mode == Mode::Smoke {
                let (opened, closed, scaled) = (session.opened, session.closed, session.scaled);
                drop(session);
                if (opened, closed, scaled) == (1, 1, 1) {
                    let handle = app.clone();
                    return app
                        .run_on_main_thread(move || dispatch(&handle, Action::Show))
                        .map_err(|_| "restore-dispatch");
                }
                if (opened, closed, scaled) != (2, 2, 1) {
                    return Err("smoke-close");
                }
                marker("SMOKE_OK opened=2 closed=2 snapshots=2 streams=2 samples=6 scaled=1")?;
                return action(app, Action::Quit);
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

fn launch() -> HostResult {
    let args: Vec<_> = env::args_os().skip(1).collect();
    let mode = match args.as_slice() {
        [] => Mode::Interactive,
        [arg] if arg == "--smoke" => Mode::Smoke,
        [arg] if arg == "--benchmark" => Mode::Benchmark,
        [arg] if arg == "--check-runtime-prompt" => {
            popup("需要 Microsoft Edge WebView2 Runtime。此预览不会自动下载安装。");
            return Ok(());
        }
        _ => return Err("arguments"),
    };
    if runtime_overrides_present() {
        return Err("runtime-overrides");
    }
    let profile = if mode.scripted() {
        Some(scripted_profile()?)
    } else {
        None
    };
    if tauri::webview_version().is_err() {
        if !mode.scripted() {
            popup("需要 Microsoft Edge WebView2 Runtime。此预览不会自动下载安装。");
        }
        return Err("runtime-unavailable");
    }

    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            preview_ready,
            synthetic_snapshot,
            synthetic_stream,
            stream_ack
        ])
        .setup(move |app| {
            let profile = match profile {
                Some(profile) => profile,
                None => app.path().app_local_data_dir()?.join("preview-webview"),
            };
            app.manage(Host {
                mode,
                profile,
                session: Mutex::new(Session {
                    phase: Phase::Tray,
                    generation: 0,
                    opened: 0,
                    closed: 0,
                    scaled: 0,
                    ratio: 0.0,
                    stream_started: false,
                    streamed: false,
                    ack: None,
                }),
            });
            if let Err(stage) = tray(app.handle()).and_then(|()| show(app.handle())) {
                fail(app.handle(), stage);
            } else if mode == Mode::Benchmark {
                read_commands(app.handle().clone());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| "app-build")?;
    app.run(|app, event| match event {
        RunEvent::ExitRequested {
            code: None, api, ..
        } => api.prevent_exit(),
        RunEvent::WindowEvent { label, event, .. } => {
            if let Err(stage) = window_event(app, &label, event) {
                fail(app, stage);
            }
        }
        _ => {}
    });
    Ok(())
}

fn main() {
    if let Err(stage) = launch() {
        eprintln!("M1_ERROR {stage}");
        std::process::exit(1);
    }
}
