use aliasmode_manager::model::{Api, Fault, Progress};
use serde_json::{json, Value};
use tauri::{
    ipc::{Channel, Invoke, InvokeBody, JavaScriptChannelId, Request},
    Manager, WebviewWindow, Wry,
};

use super::{allowed_navigation, internal, platform, Host};

fn invalid() -> Fault {
    Fault::new("INVALID_REQUEST", "ipc")
}

fn envelope(body: &InvokeBody, streaming: bool) -> Api<(Value, Option<JavaScriptChannelId>)> {
    let InvokeBody::Json(Value::Object(fields)) = body else {
        return Err(invalid());
    };
    if fields.len() != if streaming { 2 } else { 1 } {
        return Err(invalid());
    }
    let request = fields
        .get("request")
        .filter(|value| value.is_object())
        .ok_or_else(invalid)?;
    let channel = if streaming {
        Some(
            fields
                .get("progress")
                .and_then(Value::as_str)
                .and_then(|id| id.parse().ok())
                .ok_or_else(invalid)?,
        )
    } else {
        None
    };
    Ok((request.clone(), channel))
}

async fn dispatch(window: WebviewWindow, body: &InvokeBody, method: &'static str) -> Api<Value> {
    let host = window.state::<Host>();
    let session = host.session(window.label())?;
    // Tauri ACL checks the invoking origin. The live window and the exact bundled
    // document URL also have to match, including the absence of query and fragment.
    if !window.url().is_ok_and(|url| allowed_navigation(&url)) {
        return Err(invalid());
    }
    session.lifetime.check()?;
    let (request, channel) = envelope(body, method == "pingNodes")?;
    let service = host
        .service
        .get()
        .ok_or_else(|| Fault::retry("NOT_READY", "ipc"))?
        .clone();
    #[cfg(feature = "desktop-test")]
    let diagnostics = host.diagnostics.clone();
    let channel: Option<Channel<Value>> =
        channel.map(|channel| channel.channel_on(window.as_ref().clone()));
    let cancel = session.lifetime.child();
    let delivery = cancel.clone();
    // The channel belongs to this webview and this request. A closed/superseded
    // window can no longer receive progress or authorize a native action.
    let observer = channel.map(|channel| {
        move |value| {
            if !delivery.cancelled() {
                let _ = channel.send(value);
            }
        }
    });
    tauri::async_runtime::spawn_blocking(move || {
        cancel.check()?;
        let progress = observer.as_ref().map(|observer| observer as &Progress);
        #[cfg(feature = "desktop-test")]
        if let Some(value) =
            diagnostics.intercept(window.label(), method, &request, &cancel, progress)?
        {
            return Ok(value);
        }
        let result = platform::with_origin(window, session.lifetime, || {
            service.call(method, request, &cancel, progress)
        });
        cancel.check()?;
        result
    })
    .await
    .map_err(|_| internal())?
}

macro_rules! commands {
    ($($command:ident => $method:literal),+ $(,)?) => {
        $(
            #[tauri::command]
            async fn $command(window: WebviewWindow, request: Request<'_>) -> Result<Value, ()> {
                Ok(match dispatch(window, request.body(), $method).await {
                    Ok(value) => json!({ "ok": true, "value": value }),
                    Err(error) => json!({ "ok": false, "error": error }),
                })
            }
        )+

        pub(super) fn handler() -> impl Fn(Invoke<Wry>) -> bool + Send + Sync + 'static {
            tauri::generate_handler![$($command),+]
        }
    };
}

commands! {
    get_state => "getState",
    get_standalone => "getStandalone",
    manage_standalone => "manageStandalone",
    save_binding => "saveBinding",
    select_node => "selectNode",
    delete_binding => "deleteBinding",
    wait_binding_apply => "waitBindingApply",
    rename_binding_group => "renameBindingGroup",
    set_ping_url => "setPingUrl",
    move_binding => "moveBinding",
    ping_nodes => "pingNodes",
    save_subscription => "saveSubscription",
    delete_subscription => "deleteSubscription",
    update_subscriptions => "updateSubscriptions",
    set_subscription_route => "setSubscriptionRoute",
}
