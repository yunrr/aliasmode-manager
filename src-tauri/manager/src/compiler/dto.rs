use super::{outbound::js_space, Resolver};
use crate::model::{safe_description, safe_text, valid_ping_url, State, MAX_SAFE_INTEGER};
use serde_json::{json, Map, Value};
use std::collections::HashMap;

/// Project a validated repository snapshot across the renderer boundary.
pub fn dto(state: &State) -> Value {
    let mut source_counts = HashMap::new();
    let mut port_counts = HashMap::new();
    for node in &state.nodes {
        if node.source_status != "missing" {
            *source_counts
                .entry(node.source_id.as_str())
                .or_insert(0_usize) += 1;
        }
    }
    for binding in &state.port_bindings {
        if let Some(id) = binding.node_id.as_deref() {
            *port_counts.entry(id).or_insert(0_usize) += 1;
        }
    }

    let sources: Vec<_> = state
        .sources
        .iter()
        .map(|source| {
            let mut value = json!({
                "id": source.id,
                "subscriptionName": display(&source.subscription_name, "订阅名称已隐藏"),
                "lastReadAt": source.last_read_at,
                "nodeCount": source_counts.get(source.id.as_str()).copied().unwrap_or_default(),
            });
            if let Some(count) = source.skipped_count {
                value["skippedCount"] = json!(count);
            }
            if let Some(minutes) = source.auto_update_minutes {
                value["autoUpdateMinutes"] = json!(minutes);
            }
            if let Some(usage) = source.usage.as_ref().and_then(public_usage) {
                value["usage"] = usage;
            }
            value
        })
        .collect();
    let sources_by_id: HashMap<_, _> = state
        .sources
        .iter()
        .zip(&sources)
        .map(|(source, public)| (source.id.as_str(), &public["subscriptionName"]))
        .collect();

    let mut resolver = Resolver::new(state);
    let nodes: Vec<_> = state
        .nodes
        .iter()
        .map(|node| {
            let result = resolver.resolve(&node.id);
            let status = if result.is_ok() {
                "supported"
            } else {
                "unsupported"
            };
            let mut value = json!({
                "id": node.id, "sourceId": node.source_id,
                "name": display(&node.name, "节点名称已隐藏"),
                "protocol": node.raw_mapping.get("type").and_then(Value::as_str).and_then(protocol),
                "sourceStatus": node.source_status, "materializationStatus": status,
                "boundPortCount": port_counts.get(node.id.as_str()).copied().unwrap_or_default(),
            });
            if node.source_status == "present" {
                if let Err(failure) = result {
                    value["materializationIssue"] = json!(failure.issue);
                }
            }
            value
        })
        .collect();
    let nodes_by_id: HashMap<_, _> = state
        .nodes
        .iter()
        .zip(&nodes)
        .map(|(node, public)| (node.id.as_str(), (node, &public["name"])))
        .collect();

    let bindings: Vec<_> = state.port_bindings.iter().map(|binding| {
        let target = binding.node_id.as_deref()
            .and_then(|id| nodes_by_id.get(id))
            .and_then(|(node, name)| {
                let source_name = sources_by_id.get(node.source_id.as_str())?;
                Some(json!({ "nodeId": node.id, "nodeName": name, "sourceName": source_name }))
            });
        let mut value = json!({
            "id": binding.id, "port": binding.port, "label": display(&binding.label, "标签内容已隐藏"),
            "nodeId": binding.node_id, "draftTarget": target,
        });
        if let Some(group) = binding.group.as_deref().map(|group| group.trim_matches(js_space)).filter(|group| !group.is_empty()) {
            value["group"] = json!(group);
        }
        if let Some(description) = binding.description.as_deref().filter(|text| !text.is_empty()) {
            value["description"] = json!(safe_description(description));
        }
        value
    }).collect();

    let mut value = json!({ "revision": state.revision, "sources": sources, "nodes": nodes, "portBindings": bindings });
    if let Some(route) = state.subscription_route.as_ref().and_then(public_route) {
        value["subscriptionRoute"] = route;
    }
    if let Some(url) = state.ping_url.as_deref().filter(|url| valid_ping_url(url)) {
        value["pingUrl"] = json!(url);
    }
    if let Some(id) = state.ping_target_id.as_ref() {
        value["pingTargetId"] = json!(id);
    }
    value
}

fn display(text: &str, hidden: &str) -> String {
    let public = safe_text(text, hidden);
    // Apply the description's local path detection to relative locators as well.
    if public == text && text.contains([':', '/', '\\']) && safe_description(text) != text {
        hidden.to_owned()
    } else {
        public
    }
}

fn protocol(value: &str) -> Option<String> {
    let bytes = value.as_bytes();
    if bytes.len() > 128
        || !bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        || !bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
    {
        return None;
    }
    let safe = safe_text(value, "");
    (!safe.is_empty()).then_some(safe)
}

fn public_usage(value: &Value) -> Option<Value> {
    let usage = value.as_object()?;
    let fields: Map<_, _> = ["upload", "download", "total", "expire"]
        .into_iter()
        .filter_map(|key| {
            let value = usage.get(key)?.as_u64()?;
            (value <= MAX_SAFE_INTEGER).then(|| (key.to_owned(), Value::from(value)))
        })
        .collect();
    (!fields.is_empty()).then_some(Value::Object(fields))
}

fn public_route(value: &Value) -> Option<Value> {
    match value.get("mode")?.as_str()? {
        "direct" => Some(json!({ "mode": "direct" })),
        "node" => Some(json!({ "mode": "node", "nodeId": value.get("nodeId")?.as_str()? })),
        "local" => {
            let protocol = value.get("protocol")?.as_str()?;
            let port = value.get("port")?.as_u64()?;
            if matches!(protocol, "http" | "socks5") && (1..=65_535).contains(&port) {
                Some(json!({ "mode": "local", "protocol": protocol, "port": port }))
            } else {
                None
            }
        }
        _ => None,
    }
}
