#[cfg(not(feature = "desktop-test"))]
use std::time::Duration;
use std::{
    env, fs, io,
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
    sync::{mpsc, Arc, Mutex, OnceLock},
};

use aliasmode_manager::{
    model::{Api, Cancel, Fault},
    service::Manager as Service,
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};

mod bridge;
#[cfg(feature = "desktop-test")]
mod diagnostics;
mod platform;

const TITLE: &str = "AliasMode Manager";
const PAGE: &str = "https://tauri.localhost/";
const WIDTH: u32 = 1280;
const HEIGHT: u32 = 800;
const TRAY: &str = "manager-tray";
const SHOW: &str = "manager-show";
const QUIT: &str = "manager-quit";

type HostResult<T = ()> = Result<T, &'static str>;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Starting,
    Open,
    Stopping,
    #[cfg(not(feature = "desktop-test"))]
    Retry,
    Exiting,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tray {
    Absent,
    Startup,
    OnClose,
}

impl Tray {
    fn close_to_tray(self) -> bool {
        self == Self::OnClose
    }
}

#[derive(Debug, PartialEq, Eq)]
enum Startup {
    Exit(i32),
    Show,
    Hidden,
}

#[derive(Clone)]
struct Session {
    label: String,
    lifetime: Cancel,
}

struct Shell {
    phase: Phase,
    window: Option<Session>,
    generation: u64,
    tray: Tray,
    show_requested: bool,
    exit_requested: Option<i32>,
    scheduler: Option<mpsc::Sender<()>>,
}

impl Shell {
    fn starting() -> Self {
        Self {
            phase: Phase::Starting,
            window: None,
            generation: 0,
            tray: Tray::Absent,
            show_requested: false,
            exit_requested: None,
            scheduler: None,
        }
    }

    fn request_show(&mut self) -> bool {
        match self.phase {
            Phase::Starting => {
                self.show_requested = true;
                false
            }
            Phase::Open => true,
            #[cfg(not(feature = "desktop-test"))]
            Phase::Retry => true,
            _ => false,
        }
    }

    fn complete_startup(&mut self, start_hidden: bool) -> Startup {
        self.phase = Phase::Open;
        if let Some(code) = self.exit_requested {
            Startup::Exit(code)
        } else if !start_hidden || self.show_requested || self.tray == Tray::Absent {
            Startup::Show
        } else {
            Startup::Hidden
        }
    }
}

struct Host {
    service: OnceLock<Arc<Service>>,
    profile: PathBuf,
    shell: Mutex<Shell>,
    #[cfg(feature = "desktop-test")]
    diagnostics: Arc<diagnostics::Run>,
}

impl Host {
    fn session(&self, label: &str) -> Api<Session> {
        let shell = self.shell.lock().map_err(|_| internal())?;
        let session = shell
            .window
            .as_ref()
            .filter(|window| window.label == label)
            .ok_or_else(|| Fault::new("INVALID_REQUEST", "ipc"))?;
        session.lifetime.check()?;
        if shell.phase != Phase::Open {
            return Err(Fault::retry("NOT_READY", "ipc"));
        }
        Ok(session.clone())
    }
}

fn internal() -> Fault {
    Fault::new("INTERNAL_ERROR", "ipc")
}

fn allowed_navigation(url: &Url) -> bool {
    url.as_str() == PAGE
}

fn check_webview_profile(profile: &Path) -> Api<()> {
    const REPARSE_POINT: u32 = 0x400;
    match fs::symlink_metadata(profile) {
        Ok(entry) if entry.is_dir() && entry.file_attributes() & REPARSE_POINT == 0 => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        _ => Err(Fault::new("STORAGE_READ_FAILED", "storage")),
    }
}

fn show(app: &AppHandle) -> HostResult {
    let host = app.state::<Host>();
    let mut shell = host.shell.lock().map_err(|_| "shell-state")?;
    if !shell.request_show() {
        return Ok(());
    }
    if let Some(session) = &shell.window {
        let label = session.label.clone();
        drop(shell);
        #[cfg(not(feature = "desktop-test"))]
        if let Some(window) = app.get_webview_window(&label) {
            window.unminimize().map_err(|_| "window-restore")?;
            window.show().map_err(|_| "window-show")?;
            window.set_focus().map_err(|_| "window-focus")?;
        }
        #[cfg(feature = "desktop-test")]
        let _ = label;
        return Ok(());
    }
    if shell.phase != Phase::Open {
        return Ok(());
    }
    shell.generation = shell.generation.checked_add(1).ok_or("window-generation")?;
    let label = format!("manager-{}", shell.generation);
    shell.window = Some(Session {
        label: label.clone(),
        lifetime: Cancel::default(),
    });
    drop(shell);

    let builder = WebviewWindowBuilder::new(app, &label, WebviewUrl::App("index.html".into()))
        .title(TITLE)
        .background_color(tauri::window::Color(0, 0, 0, 255))
        .decorations(false)
        .inner_size(f64::from(WIDTH), f64::from(HEIGHT))
        .min_inner_size(900.0, 620.0)
        .use_https_scheme(true)
        .data_directory(host.profile.clone())
        .on_navigation(allowed_navigation)
        .on_new_window(|_, _| tauri::webview::NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .on_permission_request(|_, _| tauri::webview::PermissionResponse::Deny)
        .disable_drag_drop_handler()
        .devtools(false)
        .browser_extensions_enabled(false)
        .additional_browser_args("--disable-background-networking --disable-component-update --disable-sync --no-pings --no-first-run");
    #[cfg(feature = "desktop-test")]
    let builder = diagnostics::window_builder(builder, &host.diagnostics, label == "manager-1");
    let result = builder.build();
    if result.is_err() {
        clear_window(&host, &label);
    }
    let window = result.map_err(|_| "window-create")?;
    #[cfg(feature = "desktop-test")]
    diagnostics::reveal(&window)?;
    #[cfg(not(feature = "desktop-test"))]
    let _ = window;

    let startup_tray = {
        let shell = host.shell.lock().map_err(|_| "shell-state")?;
        shell.phase == Phase::Open && shell.tray == Tray::Startup
    };
    if startup_tray {
        set_tray(app, Tray::Absent)?;
    }
    Ok(())
}

fn clear_window(host: &Host, label: &str) -> bool {
    let Ok(mut shell) = host.shell.lock() else {
        return false;
    };
    if shell
        .window
        .as_ref()
        .is_some_and(|window| window.label == label)
    {
        if let Some(session) = shell.window.take() {
            session.lifetime.cancel();
        }
        return true;
    }
    false
}

fn restore(app: &AppHandle) {
    if let Err(stage) = show(app) {
        desktop_error(app, stage);
    }
}

fn set_tray(app: &AppHandle, target: Tray) -> HostResult {
    let host = app.state::<Host>();
    let shell = host.shell.lock().map_err(|_| "shell-state")?;
    if !matches!(shell.phase, Phase::Starting | Phase::Open) {
        return Err("tray-state");
    }
    let prior = shell.tray;
    if prior == target {
        return Ok(());
    }
    drop(shell);
    if prior == Tray::Absent {
        let show = MenuItem::with_id(app, SHOW, "显示 Manager", true, None::<&str>)
            .map_err(|_| "tray-menu")?;
        let quit =
            MenuItem::with_id(app, QUIT, "退出", true, None::<&str>).map_err(|_| "tray-menu")?;
        let menu = Menu::with_items(app, &[&show, &quit]).map_err(|_| "tray-menu")?;
        let icon = tauri::image::Image::from_bytes(include_bytes!("../../../resources/tray.png"))
            .map_err(|_| "tray-icon")?;
        let tray = TrayIconBuilder::with_id(TRAY)
            .menu(&menu)
            .icon(icon)
            .tooltip(TITLE)
            .show_menu_on_left_click(false)
            .build(app)
            .map_err(|_| "tray-create")?;
        #[cfg(feature = "desktop-test")]
        if tray.set_visible(false).is_err() {
            let _ = app.remove_tray_by_id(TRAY);
            return Err("tray-hide");
        }
        drop(tray);
    } else if target == Tray::Absent {
        app.remove_tray_by_id(TRAY).ok_or("tray-remove")?;
    }
    let mut shell = host.shell.lock().map_err(|_| "shell-state")?;
    shell.tray = target;
    let quit = target == Tray::Absent && shell.phase == Phase::Open && shell.window.is_none();
    drop(shell);
    if quit {
        request_exit(app, 0);
    }
    Ok(())
}

fn handle_window_event(app: &AppHandle, label: &str, event: WindowEvent) {
    let host = app.state::<Host>();
    match event {
        WindowEvent::CloseRequested { api, .. } => {
            let (phase, tray, session) = {
                let Ok(shell) = host.shell.lock() else { return };
                let Some(session) = shell.window.as_ref().filter(|window| window.label == label)
                else {
                    return;
                };
                if shell.phase == Phase::Exiting {
                    return;
                }
                api.prevent_close();
                (shell.phase, shell.tray, session.clone())
            };
            let tray_close = phase == Phase::Open && tray.close_to_tray();
            #[cfg(feature = "desktop-test")]
            if phase == Phase::Open {
                if let Err(stage) = diagnostics::close_requested(&host.diagnostics, tray_close) {
                    desktop_error(app, stage);
                    return;
                }
            }
            if tray_close {
                session.lifetime.cancel();
                let result = app
                    .get_webview_window(label)
                    .ok_or("window-missing")
                    .and_then(|window| window.destroy().map_err(|_| "window-destroy"));
                if let Err(stage) = result {
                    desktop_error(app, stage);
                }
            } else {
                request_exit(app, 0);
            }
        }
        WindowEvent::Destroyed if clear_window(&host, label) => {
            let tray = {
                let Ok(shell) = host.shell.lock() else { return };
                if shell.phase != Phase::Open {
                    return;
                }
                shell.tray
            };
            #[cfg(feature = "desktop-test")]
            if let Err(stage) = diagnostics::closed(app, &host.diagnostics) {
                desktop_error(app, stage);
            }
            if tray == Tray::Absent {
                request_exit(app, 0);
            }
        }
        _ => {}
    }
}

fn request_exit(app: &AppHandle, code: i32) {
    let host = app.state::<Host>();
    let Ok(mut shell) = host.shell.lock() else {
        return;
    };
    if shell.phase == Phase::Exiting {
        return;
    }
    shell.exit_requested = Some(shell.exit_requested.unwrap_or(0).max(code));
    if shell.phase == Phase::Stopping
        || (shell.phase == Phase::Starting && host.service.get().is_none())
    {
        return;
    }
    shell.phase = Phase::Stopping;
    if let Some(session) = &shell.window {
        session.lifetime.cancel();
    }
    // Disconnect the single scheduler before beginning shutdown. Any active tick is
    // owned and cancelled by the service along with the other outstanding work.
    drop(shell.scheduler.take());
    drop(shell);
    let service = host.service.get().cloned();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let result = tauri::async_runtime::spawn_blocking(move || {
            service
                .as_ref()
                .map_or(Ok(()), |service| service.shutdown())
        })
        .await;
        let handle_on_main = handle.clone();
        let _ = handle.run_on_main_thread(move || {
            shutdown_finished(&handle_on_main, result.is_ok_and(|result| result.is_ok()))
        });
    });
}

fn finish_exit(app: &AppHandle, code: i32) {
    let host = app.state::<Host>();
    if let Ok(mut shell) = host.shell.lock() {
        shell.phase = Phase::Exiting;
    }
    let _ = app.remove_tray_by_id(TRAY);
    app.exit(code);
}

fn shutdown_finished(app: &AppHandle, finished: bool) {
    let host = app.state::<Host>();
    if finished {
        let code = host
            .shell
            .lock()
            .map_or(1, |shell| shell.exit_requested.unwrap_or(0));
        #[cfg(feature = "desktop-test")]
        let code = if code == 0 {
            match diagnostics::succeeded(&host.diagnostics) {
                Ok(()) => 0,
                Err(stage) => {
                    eprintln!("DESKTOP_ERROR {stage}");
                    1
                }
            }
        } else {
            code
        };
        finish_exit(app, code);
        return;
    }
    #[cfg(feature = "desktop-test")]
    {
        eprintln!("DESKTOP_ERROR shutdown");
        finish_exit(app, 1);
    }
    #[cfg(not(feature = "desktop-test"))]
    {
        let owner = host
            .shell
            .lock()
            .ok()
            .and_then(|shell| shell.window.as_ref().map(|window| window.label.clone()));
        let owner = owner.and_then(|label| app.get_webview_window(&label));
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let retry =
                tauri::async_runtime::spawn_blocking(move || platform::offer_retry(owner.as_ref()))
                    .await
                    .unwrap_or(false);
            let handle_on_main = handle.clone();
            let _ = handle.run_on_main_thread(move || {
                let host = handle_on_main.state::<Host>();
                if let Ok(mut shell) = host.shell.lock() {
                    shell.phase = Phase::Retry;
                }
                if retry {
                    request_exit(&handle_on_main, 0);
                }
            });
        });
    }
}

#[cfg(not(feature = "desktop-test"))]
fn start_scheduler(app: &AppHandle, host: &Host) -> HostResult {
    let (stop, stopped) = mpsc::channel();
    let handle = app.clone();
    let service = host.service.get().ok_or("service-state")?.clone();
    let mut shell = host.shell.lock().map_err(|_| "shell-state")?;
    std::thread::Builder::new()
        .name("subscription-scheduler".into())
        .spawn(move || {
            while let Err(mpsc::RecvTimeoutError::Timeout) =
                stopped.recv_timeout(Duration::from_secs(60))
            {
                // One tick at a time, without catch-up or backlog when an earlier tick is slow.
                let task = tauri::async_runtime::spawn_blocking({
                    let service = service.clone();
                    move || service.tick()
                });
                if tauri::async_runtime::block_on(task).is_err() {
                    let app = handle.clone();
                    let _ =
                        handle.run_on_main_thread(move || desktop_error(&app, "scheduler-failed"));
                    break;
                }
            }
        })
        .map_err(|_| "scheduler-start")?;
    shell.scheduler = Some(stop);
    Ok(())
}

fn desktop_error(app: &AppHandle, stage: &'static str) {
    #[cfg(feature = "desktop-test")]
    {
        eprintln!("DESKTOP_ERROR {stage}");
        request_exit(app, 1);
    }
    #[cfg(not(feature = "desktop-test"))]
    {
        let text = match stage {
            "storage-read" => "无法读取 Rust 版应用数据。请检查读取权限及占用情况，然后重新启动。",
            "storage-protected" => "无法解密或校验 Rust 版应用数据。请保留原文件，然后使用原 Windows 账户或备份进行恢复。",
            _ => "无法完成桌面操作。请重新启动 AliasMode Manager。",
        };
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            let owner = handle.clone();
            let _ =
                tauri::async_runtime::spawn_blocking(move || platform::alert(Some(&owner), text))
                    .await;
            let app = handle.clone();
            let _ = handle.run_on_main_thread(move || request_exit(&app, 1));
        });
    }
}

fn initialized(app: &AppHandle, result: Api<()>) {
    let host = app.state::<Host>();
    let pending = {
        let Ok(mut shell) = host.shell.lock() else {
            return;
        };
        if shell.phase != Phase::Starting {
            return;
        }
        if result.is_err() {
            // With no service to boot, shutdown must no longer wait for it.
            shell.phase = Phase::Open;
        }
        shell.exit_requested
    };
    if let Err(fault) = result {
        desktop_error(
            app,
            match fault.code {
                "STORAGE_READ_FAILED" | "BUSY" => "storage-read",
                "STORAGE_CORRUPT" | "STORAGE_DECRYPT_FAILED" | "STORAGE_ENCRYPTION_UNAVAILABLE" => {
                    "storage-protected"
                }
                _ => "service-startup",
            },
        );
        return;
    }
    if let Some(code) = pending {
        request_exit(app, code);
        return;
    }
    #[cfg(not(feature = "desktop-test"))]
    if let Err(stage) = start_scheduler(app, &host) {
        desktop_error(app, stage);
        return;
    }
    let Some(service) = host.service.get() else {
        desktop_error(app, "service-state");
        return;
    };
    let (close_to_tray, start_hidden) = service.tray_preferences();
    if start_hidden && !close_to_tray {
        // A failed install leaves the tray absent, so startup opens the window.
        let _ = set_tray(app, Tray::Startup);
    }
    let startup = {
        let Ok(mut shell) = host.shell.lock() else {
            return;
        };
        if shell.phase != Phase::Starting {
            return;
        }
        shell.complete_startup(start_hidden)
    };
    if let Startup::Exit(code) = startup {
        request_exit(app, code);
        return;
    }
    #[cfg(feature = "desktop-test")]
    if let Err(stage) = diagnostics::start(app, &host.diagnostics) {
        desktop_error(app, stage);
        return;
    }
    if startup == Startup::Show {
        restore(app);
    }
}

fn initialize(app: &AppHandle, root: PathBuf) {
    let handle = app.clone();
    let platform = Arc::new(platform::Native::new(app.clone()));
    #[cfg(feature = "desktop-test")]
    let diagnostics = app.state::<Host>().diagnostics.clone();
    tauri::async_runtime::spawn(async move {
        let boot_handle = handle.clone();
        let result = tauri::async_runtime::spawn_blocking(move || {
            #[cfg(feature = "desktop-test")]
            diagnostics.seed(&root)?;
            let service = Service::open(&root, platform)?;
            let host = boot_handle.state::<Host>();
            check_webview_profile(&host.profile)?;
            host.service.set(service.clone()).map_err(|_| internal())?;
            let boot = host
                .shell
                .lock()
                .map_err(|_| internal())?
                .exit_requested
                .is_none();
            if boot {
                service.boot()?;
            }
            Ok(())
        })
        .await
        .unwrap_or_else(|_| Err(internal()));
        let handle_on_main = handle.clone();
        let _ = handle.run_on_main_thread(move || initialized(&handle_on_main, result));
    });
}

fn launch() -> HostResult {
    if env::vars_os().any(|(key, _)| {
        key.to_string_lossy()
            .to_ascii_uppercase()
            .starts_with("WEBVIEW2_")
    }) {
        return Err("runtime-overrides");
    }
    // WebView2 appends the channel name when discovery selects an Edge preview
    // instead of the installed Runtime.
    let runtime = tauri::webview_version().map_err(|_| "runtime-unavailable")?;
    if runtime.split('.').count() != 4
        || !runtime.split('.').all(|part| part.parse::<u32>().is_ok())
    {
        return Err("runtime-unavailable");
    }
    #[cfg(feature = "desktop-test")]
    let (diagnostics, base) = diagnostics::prepare()?;

    let builder = tauri::Builder::default();
    #[cfg(not(feature = "desktop-test"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || restore(&handle));
    }));
    let app = builder
        .invoke_handler(bridge::handler())
        .setup(move |app| {
            #[cfg(not(feature = "desktop-test"))]
            let base = app.path().app_local_data_dir()?;
            app.manage(Host {
                service: OnceLock::new(),
                profile: base.join("webview"),
                shell: Mutex::new(Shell::starting()),
                #[cfg(feature = "desktop-test")]
                diagnostics: Arc::new(diagnostics),
            });
            initialize(app.handle(), base.join("data"));
            Ok(())
        })
        .build(tauri::generate_context!())
        .map_err(|_| "app-build")?;
    app.run(|app, event| match event {
        // Restoring can remove the startup icon. Handle events without a tray
        // handle from the icon's own callback.
        RunEvent::MenuEvent(event) => match event.id().as_ref() {
            SHOW => restore(app),
            QUIT => request_exit(app, 0),
            _ => {}
        },
        RunEvent::TrayIconEvent(event) if event.id().as_ref() == TRAY => {
            if matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } | TrayIconEvent::DoubleClick {
                    button: MouseButton::Left,
                    ..
                }
            ) {
                restore(app);
            }
        }
        RunEvent::ExitRequested { code, api, .. } => {
            let exiting = app
                .state::<Host>()
                .shell
                .lock()
                .is_ok_and(|shell| shell.phase == Phase::Exiting);
            if !exiting {
                api.prevent_exit();
                if code.is_some() {
                    request_exit(app, 0);
                }
            }
        }
        RunEvent::WindowEvent { label, event, .. } => handle_window_event(app, &label, event),
        _ => {}
    });
    Ok(())
}

pub fn main() {
    #[cfg(not(feature = "desktop-test"))]
    if env::args_os().nth(1).is_some() {
        std::process::exit(2);
    }
    if let Err(stage) = launch() {
        #[cfg(feature = "desktop-test")]
        eprintln!("DESKTOP_ERROR {stage}");
        #[cfg(not(feature = "desktop-test"))]
        platform::alert(
            None,
            match stage {
                "runtime-unavailable" => {
                    "需要预先安装 Microsoft Edge WebView2 Runtime。应用将退出。"
                }
                "runtime-overrides" => "检测到 WebView2 环境变量覆盖。请清除相关覆盖后重新启动。",
                _ => "无法安全启动 AliasMode Manager，应用将退出。",
            },
        );
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn startup_keeps_hidden_and_close_preferences_independent() {
        for (start_hidden, tray, expected_startup, close_to_tray) in [
            (false, Tray::Absent, Startup::Show, false),
            (false, Tray::OnClose, Startup::Show, true),
            (true, Tray::Startup, Startup::Hidden, false),
            (true, Tray::OnClose, Startup::Hidden, true),
        ] {
            let mut shell = Shell::starting();
            shell.tray = tray;
            assert_eq!(shell.complete_startup(start_hidden), expected_startup);
            assert_eq!(shell.tray.close_to_tray(), close_to_tray);
            assert!(shell.window.is_none());
            assert_eq!(shell.generation, 0);
        }
    }

    #[test]
    fn startup_without_a_tray_shows_the_window_even_when_hidden_is_requested() {
        let mut shell = Shell::starting();
        assert_eq!(shell.complete_startup(true), Startup::Show);
        assert!(!shell.tray.close_to_tray());
    }

    #[test]
    fn startup_coalesces_explicit_show_requests() {
        for tray in [Tray::Startup, Tray::OnClose] {
            let mut shell = Shell::starting();
            shell.tray = tray;
            assert!(!shell.request_show());
            assert!(!shell.request_show());
            assert_eq!(shell.generation, 0);
            assert_eq!(shell.complete_startup(true), Startup::Show);
            assert!(shell.request_show());
        }
    }

    #[test]
    fn pending_exit_takes_precedence_over_show() {
        let mut shell = Shell::starting();
        shell.tray = Tray::Startup;
        assert!(!shell.request_show());
        shell.exit_requested = Some(1);
        assert_eq!(shell.complete_startup(true), Startup::Exit(1));
        assert_eq!(shell.generation, 0);
        shell.phase = Phase::Stopping;
        assert!(!shell.request_show());
    }
}
