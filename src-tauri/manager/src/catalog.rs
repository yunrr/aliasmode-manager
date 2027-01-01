use crate::compiler;
use crate::model::{Api, Cancel, Fault, Payload, State, MAX_SAFE_INTEGER};
use crate::network::DEFAULT_PING_URL;
use serde_json::Value;
use uuid::Uuid;

mod bindings;
mod identity;
mod scheduler;
mod sources;

pub use scheduler::Scheduler;

const SUBSCRIPTION_CANCELLED: Fault = Fault::new("CANCELLED", "subscription");

pub struct Change {
    pub state: State,
    pub results: Option<Vec<Value>>,
}

/// Apply a prevalidated request to a private snapshot. The service owns the
/// operation gate, loader routing, persistence, and public projection.
pub fn mutate(
    state: &State,
    method: &str,
    request: &Value,
    load: &(dyn Fn(&str) -> Api<Payload> + Sync),
    cancel: &Cancel,
) -> Api<Change> {
    let cancellation = if matches!(
        method,
        "saveSubscription" | "deleteSubscription" | "updateSubscriptions" | "setSubscriptionRoute"
    ) {
        SUBSCRIPTION_CANCELLED
    } else {
        Fault::new("CANCELLED", "ipc")
    };
    if cancel.cancelled() {
        return Err(cancellation);
    }
    if request["expectedRevision"].as_u64() != Some(state.revision) {
        return Err(Fault::retry("REVISION_CONFLICT", "validation"));
    }

    let mut next = state.clone();
    let mut results = None;
    let changed = match method {
        "saveBinding" => bindings::save(&mut next, &request["binding"]),
        "deleteBinding" => bindings::delete(&mut next, request),
        "selectNode" => bindings::select(&mut next, request),
        "moveBinding" => bindings::move_binding(&mut next, request),
        "renameBindingGroup" => bindings::rename_group(&mut next, request),
        "saveSubscription" => sources::save(&mut next, request, load, cancel),
        "deleteSubscription" => sources::delete(&mut next, request),
        "updateSubscriptions" => {
            let (updated, reports) = sources::update(&mut next, request, load, cancel)?;
            results = Some(reports);
            Ok(updated)
        }
        "setSubscriptionRoute" => set_route(&mut next, &request["route"]),
        "setPingUrl" => set_ping_url(&mut next, request),
        _ => Err(Fault::new("INVALID_REQUEST", "validation")),
    }?;
    if cancel.cancelled() {
        return Err(cancellation);
    }
    if changed {
        next.revision = state
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= MAX_SAFE_INTEGER)
            .ok_or_else(|| Fault::new("VALIDATION_FAILED", "validation"))?;
    }
    Ok(Change {
        state: next,
        results,
    })
}

fn set_route(state: &mut State, route: &Value) -> Api<bool> {
    if route["mode"].as_str() == Some("node")
        && !compiler::supported(state, string(route, "nodeId")?)
    {
        return Err(Fault::new("SUBSCRIPTION_NODE", "subscription"));
    }
    state.subscription_route = Some(route.clone());
    Ok(true)
}

fn set_ping_url(state: &mut State, request: &Value) -> Api<bool> {
    let url = string(request, "url")?;
    if state.ping_url.as_deref().unwrap_or(DEFAULT_PING_URL) == url {
        return Ok(false);
    }
    state.ping_url = Some(url.to_owned());
    state.ping_target_id = Some(Uuid::new_v4().to_string());
    Ok(true)
}

fn string<'a>(value: &'a Value, key: &str) -> Api<&'a str> {
    value[key]
        .as_str()
        .ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))
}

fn trim_js(text: &str) -> &str {
    // ECMAScript includes BOM in trim and excludes Unicode NEL.
    text.trim_matches(|ch: char| (ch.is_whitespace() && ch != '\u{0085}') || ch == '\u{feff}')
}

#[cfg(test)]
mod tests;
