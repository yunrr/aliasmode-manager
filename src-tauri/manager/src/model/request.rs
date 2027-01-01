use super::rules::{
    fields, js_space, port_value, uuid_value, valid_group, valid_interval, valid_name,
    valid_ping_url, valid_revision, valid_route, valid_subscription_url, within_length,
};
use super::{Api, Fault, MAX_NODES};
use serde_json::Value;
use std::collections::HashSet;

const REVISION: (&str, fn(&Value) -> bool) = ("expectedRevision", revision_value);
const DEFER: (&str, fn(&Value) -> bool) = ("deferApply", exactly_true);

pub fn validate_request(method: &str, request: &Value) -> Api<()> {
    let valid = match method {
        "getState" | "getStandalone" => fields(request, &[], &[]),
        "manageStandalone" => standalone(request),
        "saveBinding" => fields(request, &[REVISION, ("binding", binding_draft)], &[DEFER]),
        "selectNode" => fields(
            request,
            &[
                REVISION,
                ("bindingId", uuid_value),
                ("nodeId", nullable_uuid),
            ],
            &[DEFER],
        ),
        "deleteBinding" => fields(request, &[REVISION, ("bindingId", uuid_value)], &[DEFER]),
        "waitBindingApply" => fields(request, &[REVISION], &[]),
        "renameBindingGroup" => fields(
            request,
            &[REVISION, ("from", nonempty_group), ("to", nonempty_group)],
            &[],
        ),
        "setPingUrl" => fields(
            request,
            &[
                REVISION,
                ("url", |url| url.as_str().is_some_and(valid_ping_url)),
            ],
            &[],
        ),
        "moveBinding" => fields(
            request,
            &[
                REVISION,
                ("bindingId", uuid_value),
                ("anchorId", uuid_value),
                ("position", |value| {
                    matches!(value.as_str(), Some("before" | "after"))
                }),
            ],
            &[],
        ),
        "pingNodes" => fields(request, &[REVISION, ("nodeIds", distinct_nodes)], &[]),
        "saveSubscription" => save_subscription(request),
        "deleteSubscription" => fields(request, &[REVISION, ("id", uuid_value)], &[]),
        "updateSubscriptions" => fields(request, &[REVISION], &[("id", uuid_value)]),
        "setSubscriptionRoute" => fields(request, &[REVISION, ("route", valid_route)], &[]),
        _ => false,
    };
    if !valid {
        return Err(Fault::new("INVALID_REQUEST", "validation"));
    }
    Ok(())
}

fn standalone(request: &Value) -> bool {
    let action = ("action", Value::is_string as fn(&Value) -> bool);
    match request.get("action").and_then(Value::as_str) {
        Some("chooseCore" | "restart") => fields(request, &[action, REVISION], &[]),
        Some("stop" | "forgetCore") => fields(request, &[action], &[]),
        Some("setTray" | "setStartHidden") => {
            fields(request, &[action, ("enabled", Value::is_boolean)], &[])
        }
        _ => false,
    }
}

fn binding_draft(value: &Value) -> bool {
    (value.get("id").is_some() || value.get("label").is_some())
        && fields(
            value,
            &[("port", port_value), ("nodeId", nullable_uuid)],
            &[
                ("id", uuid_value),
                ("label", |value| {
                    value.as_str().is_some_and(|text| within_length(text, 256))
                }),
                ("description", |value| {
                    value.as_str().is_some_and(|text| within_length(text, 1024))
                }),
                ("group", |value| value.as_str().is_some_and(valid_group)),
            ],
        )
}

fn save_subscription(request: &Value) -> bool {
    (request.get("id").is_some() || request.get("url").is_some())
        && fields(
            request,
            &[REVISION],
            &[
                ("id", uuid_value),
                ("subscriptionName", |value| {
                    value.as_str().is_some_and(valid_name)
                }),
                ("url", |value| {
                    value.as_str().is_some_and(valid_subscription_url)
                }),
                ("autoUpdateMinutes", |value| {
                    value.as_u64().is_some_and(valid_interval)
                }),
            ],
        )
}

fn revision_value(value: &Value) -> bool {
    value.as_u64().is_some_and(valid_revision)
}

fn exactly_true(value: &Value) -> bool {
    value.as_bool() == Some(true)
}

fn nullable_uuid(value: &Value) -> bool {
    value.is_null() || uuid_value(value)
}

fn nonempty_group(value: &Value) -> bool {
    value
        .as_str()
        .is_some_and(|group| valid_group(group) && !group.trim_matches(js_space).is_empty())
}

fn distinct_nodes(value: &Value) -> bool {
    let Some(ids) = value.as_array() else {
        return false;
    };
    if ids.is_empty() || ids.len() > MAX_NODES {
        return false;
    }
    let mut seen = HashSet::with_capacity(ids.len());
    ids.iter().all(|id| {
        uuid_value(id)
            && id
                .as_str()
                .is_some_and(|id| seen.insert(id.to_ascii_lowercase()))
    })
}
