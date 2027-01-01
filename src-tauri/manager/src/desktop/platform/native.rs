use std::{
    cell::RefCell,
    ptr::null_mut,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use aliasmode_manager::{
    core,
    model::{Api, Cancel, Fault, TrustedCore},
};
use tauri::{AppHandle, Manager, WebviewWindow};
use windows_sys::Win32::{
    Foundation::{HWND, LPARAM},
    System::Threading::{GetCurrentProcessId, GetCurrentThreadId},
    UI::WindowsAndMessaging::{
        EnumThreadWindows, GetWindowThreadProcessId, IsWindow, MessageBoxW, PostMessageW, IDYES,
        MB_DEFBUTTON2, MB_ICONERROR, MB_ICONWARNING, MB_OK, MB_YESNO, WM_CLOSE,
    },
};

use super::super::{Host, TITLE};

#[derive(Clone)]
struct Origin {
    window: WebviewWindow,
    lifetime: Cancel,
}

thread_local! {
    static ORIGIN: RefCell<Option<Origin>> = const { RefCell::new(None) };
}

pub(in crate::desktop) fn with_origin<T>(
    window: WebviewWindow,
    lifetime: Cancel,
    work: impl FnOnce() -> T,
) -> T {
    struct Restore(Option<Origin>);
    impl Drop for Restore {
        fn drop(&mut self) {
            ORIGIN.with(|origin| origin.replace(self.0.take()));
        }
    }
    let _restore = Restore(ORIGIN.with(|origin| origin.replace(Some(Origin { window, lifetime }))));
    work()
}

fn unavailable(stage: &'static str) -> Fault {
    Fault::new("APPROVAL_UNAVAILABLE", stage)
}

impl Origin {
    fn current(cancel: &Cancel, stage: &'static str) -> Api<Self> {
        cancel.check()?;
        let origin = ORIGIN
            .with(|origin| origin.borrow().clone())
            .ok_or_else(|| unavailable(stage))?;
        origin.check(cancel)?;
        Ok(origin)
    }

    fn check(&self, cancel: &Cancel) -> Api<()> {
        cancel.check()?;
        self.lifetime.check()?;
        // The lifetime is invalidated before destruction and before shutdown.
        self.window.state::<Host>().session(self.window.label())?;
        Ok(())
    }

    fn hwnd(&self, stage: &'static str) -> Api<HWND> {
        let hwnd = self.window.hwnd().map_err(|_| unavailable(stage))?.0;
        // The only accepted owner is the webview window for the active IPC request.
        if unsafe { IsWindow(hwnd) } == 0 {
            return Err(unavailable(stage));
        }
        Ok(hwnd)
    }

    fn dialog<T: Send + 'static>(
        &self,
        cancel: &Cancel,
        stage: &'static str,
        show: impl FnOnce(&Self, HWND) -> Api<T> + Send + 'static,
    ) -> Api<T> {
        self.check(cancel)?;
        let origin = self.clone();
        let window_cancel = cancel.clone();
        let (sender, receiver) = mpsc::sync_channel(2);
        let worker = thread::Builder::new()
            .name("manager-native-dialog".into())
            .spawn(move || {
                if sender
                    .send(DialogEvent::Started(unsafe { GetCurrentThreadId() }))
                    .is_err()
                {
                    return;
                }
                let result = (|| {
                    origin.check(&window_cancel)?;
                    let hwnd = origin.hwnd(stage)?;
                    origin.check(&window_cancel)?;
                    show(&origin, hwnd)
                })();
                let _ = sender.send(DialogEvent::Finished(result));
            })
            .map_err(|_| unavailable(stage))?;
        let interval = Duration::from_millis(25);
        let mut thread_id = None;
        let mut deadline = None;
        let mut cancelled = None;
        loop {
            let now = Instant::now();
            if cancelled.is_none() {
                if let Err(error) = self.check(cancel) {
                    cancelled = Some(error);
                    deadline = Some(now + Duration::from_secs(2));
                }
            }
            if let Some(error) = cancelled {
                if let Some(id) = thread_id {
                    // This thread runs only the modal dialog. Keeping its JoinHandle
                    // alive also prevents Windows from recycling the thread ID here.
                    unsafe { EnumThreadWindows(id, Some(close_dialog), 0) };
                }
                if deadline.is_some_and(|end| now >= end) {
                    return Err(error);
                }
            }
            match receiver.recv_timeout(interval) {
                Ok(DialogEvent::Started(id)) => thread_id = Some(id),
                Ok(DialogEvent::Finished(result)) => {
                    worker.join().map_err(|_| unavailable(stage))?;
                    self.check(cancel)?;
                    return result;
                }
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(unavailable(stage)),
                Err(mpsc::RecvTimeoutError::Timeout) => {}
            }
        }
    }
}

enum DialogEvent<T> {
    Started(u32),
    Finished(Api<T>),
}

unsafe extern "system" fn close_dialog(hwnd: HWND, _: LPARAM) -> i32 {
    let mut pid = 0;
    // Do not send a close request to any external process.
    unsafe {
        GetWindowThreadProcessId(hwnd, &mut pid);
        if pid == GetCurrentProcessId() {
            PostMessageW(hwnd, WM_CLOSE, 0, 0);
        }
    }
    1
}

pub(super) fn choose_core(cancel: &Cancel) -> Api<Option<TrustedCore>> {
    const STAGE: &str = "standalone";
    let origin = Origin::current(cancel, STAGE)?;
    let Some(path) = origin.dialog(cancel, STAGE, |origin, _| {
        Ok(rfd::FileDialog::new()
            .set_title("选择本机兼容的 Mihomo 可执行文件")
            .add_filter("可执行文件", &["exe"])
            .set_parent(&origin.window)
            .pick_file())
    })?
    else {
        return Ok(None);
    };
    let invalid = || Fault::new("VALIDATION_FAILED", STAGE);
    let candidate = core::pin(&path);
    origin.check(cancel)?;
    let candidate = candidate.map_err(|_| invalid())?;
    let text = format!(
        "确认信任并允许运行这个本机内核？\n\n本地路径：{}\nSHA-256：{}\n\n确认后，Manager 将使用已保存的端口绑定启动此程序。以后每次启动 Manager 时也会自动尝试启动。没有可用绑定时不会运行。",
        candidate.path, candidate.sha256
    );
    if !origin.dialog(cancel, STAGE, move |_, owner| {
        confirm(owner, "AliasMode Manager Rust · 内核信任", &text, STAGE)
    })? {
        return Ok(None);
    }
    origin.check(cancel)?;
    let approved = core::pin(&path);
    origin.check(cancel)?;
    let approved = approved.map_err(|_| invalid())?;
    if approved != candidate {
        return Err(invalid());
    }
    Ok(Some(approved))
}

pub(super) fn confirm_subscription_node(cancel: &Cancel) -> Api<bool> {
    const STAGE: &str = "subscription";
    Origin::current(cancel, STAGE)?.dialog(cancel, STAGE, |_, owner| {
        confirm(owner, "AliasMode Manager Rust · 订阅下载", "确认使用已选节点拉取本次订阅？\n\n将启动已信任的临时独立内核，通过本地临时端口下载，可能消耗流量。正在运行的端口保持不变，失败时本次下载会终止。", STAGE)
    })
}

fn confirm(owner: HWND, title: &str, text: &str, stage: &'static str) -> Api<bool> {
    match message(
        owner,
        title,
        text,
        MB_YESNO | MB_DEFBUTTON2 | MB_ICONWARNING,
    ) {
        0 => Err(unavailable(stage)),
        response => Ok(response == IDYES),
    }
}

fn message(owner: HWND, title: &str, text: &str, flags: u32) -> i32 {
    let title: Vec<u16> = title.encode_utf16().chain(Some(0)).collect();
    let text: Vec<u16> = text.encode_utf16().chain(Some(0)).collect();
    // Both strings are NUL-terminated and retained while Windows displays them.
    unsafe { MessageBoxW(owner, text.as_ptr(), title.as_ptr(), flags) }
}

fn owner(window: Option<&WebviewWindow>) -> HWND {
    window
        .and_then(|window| window.hwnd().ok())
        .map_or(null_mut(), |hwnd| hwnd.0)
}

pub(in crate::desktop) fn offer_retry(window: Option<&WebviewWindow>) -> bool {
    message(
        owner(window),
        TITLE,
        "未能确认独立内核已停止，Manager 未退出。\n\n是否重试退出并清理 Manager 启动的内核？",
        MB_YESNO | MB_DEFBUTTON2 | MB_ICONERROR,
    ) == IDYES
}

pub(in crate::desktop) fn alert(app: Option<&AppHandle>, text: &str) {
    let window = app.and_then(|app| {
        let host = app.state::<Host>();
        let label = host.shell.lock().ok()?.window.as_ref()?.label.clone();
        app.get_webview_window(&label)
    });
    message(owner(window.as_ref()), TITLE, text, MB_OK | MB_ICONERROR);
}
