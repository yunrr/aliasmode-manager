use std::sync::mpsc;

use aliasmode_manager::model::{Api, Cancel, Platform, TrustedCore};
use tauri::AppHandle;

use super::{set_tray, Tray};

#[cfg(not(feature = "desktop-test"))]
mod native;
#[cfg(not(feature = "desktop-test"))]
pub(super) use native::{alert, offer_retry, with_origin};

#[cfg(feature = "desktop-test")]
pub(super) fn with_origin<T>(_: tauri::WebviewWindow, _: Cancel, work: impl FnOnce() -> T) -> T {
    work()
}

pub(super) struct Native(AppHandle);

impl Native {
    pub(super) fn new(app: AppHandle) -> Self {
        Self(app)
    }
}

impl Platform for Native {
    fn choose_core(&self, cancel: &Cancel) -> Api<Option<TrustedCore>> {
        #[cfg(not(feature = "desktop-test"))]
        return native::choose_core(cancel);
        #[cfg(feature = "desktop-test")]
        {
            cancel.check()?;
            Err(aliasmode_manager::model::Fault::new(
                "APPROVAL_UNAVAILABLE",
                "standalone",
            ))
        }
    }

    fn confirm_subscription_node(&self, cancel: &Cancel) -> Api<bool> {
        #[cfg(not(feature = "desktop-test"))]
        return native::confirm_subscription_node(cancel);
        #[cfg(feature = "desktop-test")]
        {
            cancel.check()?;
            Err(aliasmode_manager::model::Fault::new(
                "APPROVAL_UNAVAILABLE",
                "subscription",
            ))
        }
    }

    fn set_tray(&self, enabled: bool) -> bool {
        let (sender, receiver) = mpsc::sync_channel(1);
        let app = self.0.clone();
        let tray = if enabled { Tray::OnClose } else { Tray::Absent };
        self.0
            .run_on_main_thread(move || {
                let _ = sender.send(set_tray(&app, tray).is_ok());
            })
            .is_ok()
            && receiver.recv().unwrap_or(false)
    }
}
