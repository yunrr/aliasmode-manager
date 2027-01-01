use super::rules::{
    safe_json_object, valid_date_time, valid_group, valid_interval, valid_name, valid_ping_url,
    valid_revision, valid_route, valid_subscription_url, valid_usage, valid_uuid, within_length,
};
use super::{Api, Fault, MAX_BINDINGS, MAX_NODES, MAX_NODES_PER_SOURCE, MAX_SOURCES};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct State {
    pub schema_version: u8,
    pub revision: u64,
    pub sources: Vec<Source>,
    pub nodes: Vec<Node>,
    pub port_bindings: Vec<Binding>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub subscription_route: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub ping_url: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub ping_target_id: Option<String>,
}

impl Default for State {
    fn default() -> Self {
        Self {
            schema_version: 2,
            revision: 0,
            sources: Vec::new(),
            nodes: Vec::new(),
            port_bindings: Vec::new(),
            subscription_route: None,
            ping_url: None,
            ping_target_id: None,
        }
    }
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Source {
    pub id: String,
    pub subscription_name: String,
    pub url: String,
    pub last_read_at: String,
    pub groups: Vec<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub skipped_count: Option<usize>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub usage: Option<Value>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub auto_update_minutes: Option<u32>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Node {
    pub id: String,
    pub source_id: String,
    pub name: String,
    pub raw_mapping: Value,
    pub source_status: String,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Binding {
    pub id: String,
    pub port: u16,
    pub label: String,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub description: Option<String>,
    #[serde(
        default,
        skip_serializing_if = "Option::is_none",
        deserialize_with = "present"
    )]
    pub group: Option<String>,
    #[serde(deserialize_with = "Option::deserialize")]
    pub node_id: Option<String>,
}

#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Preferences {
    #[serde(deserialize_with = "Option::deserialize")]
    pub core: Option<TrustedCore>,
    pub close_to_tray: bool,
    // Keep the serialized legacy pair (and its digest) stable when disabled.
    #[serde(default, skip_serializing_if = "is_false")]
    pub start_hidden: bool,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TrustedCore {
    pub path: String,
    pub sha256: String,
}

// A default handles omission. A present value must never be JSON null.
fn present<'de, D: Deserializer<'de>, T: Deserialize<'de>>(
    deserializer: D,
) -> Result<Option<T>, D::Error> {
    Option::<T>::deserialize(deserializer)?
        .map(Some)
        .ok_or_else(|| serde::de::Error::custom("optional field must be omitted instead of null"))
}

pub fn validate_state(state: &State) -> Api<()> {
    if state.schema_version != 2
        || !valid_revision(state.revision)
        || state.sources.len() > MAX_SOURCES
        || state.nodes.len() > MAX_NODES
        || state.port_bindings.len() > MAX_BINDINGS
        || state
            .subscription_route
            .as_ref()
            .is_some_and(|route| !valid_route(route))
        || state
            .ping_url
            .as_deref()
            .is_some_and(|url| !valid_ping_url(url))
        || state
            .ping_target_id
            .as_deref()
            .is_some_and(|id| !valid_uuid(id))
    {
        return Err(invalid());
    }

    let mut source_ids = HashSet::with_capacity(state.sources.len());
    let mut source_counts = HashMap::with_capacity(state.sources.len());
    for source in &state.sources {
        if !valid_source(source) || !source_ids.insert(source.id.to_ascii_lowercase()) {
            return Err(invalid());
        }
        source_counts.insert(source.id.as_str(), 0);
    }

    let mut node_ids = HashSet::with_capacity(state.nodes.len());
    let mut distinct_node_ids = HashSet::with_capacity(state.nodes.len());
    for node in &state.nodes {
        let count = source_counts
            .get_mut(node.source_id.as_str())
            .ok_or_else(invalid)?;
        if *count >= MAX_NODES_PER_SOURCE
            || !valid_node(node)
            || !distinct_node_ids.insert(node.id.to_ascii_lowercase())
        {
            return Err(invalid());
        }
        *count += 1;
        node_ids.insert(node.id.as_str());
    }

    let mut binding_ids = HashSet::with_capacity(state.port_bindings.len());
    let mut ports = HashSet::with_capacity(state.port_bindings.len());
    for binding in &state.port_bindings {
        if !valid_binding(binding)
            || !binding_ids.insert(binding.id.to_ascii_lowercase())
            || !ports.insert(binding.port)
            || binding
                .node_id
                .as_deref()
                .is_some_and(|node_id| !node_ids.contains(node_id))
        {
            return Err(invalid());
        }
    }
    Ok(())
}

fn valid_source(source: &Source) -> bool {
    valid_uuid(&source.id) && valid_name(&source.subscription_name)
        && valid_subscription_url(&source.url) && valid_date_time(&source.last_read_at)
        // State → sources → item → groups → group.
        && source.groups.iter().all(|group| safe_json_object(group, 4))
        && source.skipped_count.is_none_or(|count| count <= MAX_NODES_PER_SOURCE)
        && source.usage.as_ref().is_none_or(valid_usage)
        && source.auto_update_minutes.is_none_or(|minutes| valid_interval(minutes.into()))
}

fn valid_node(node: &Node) -> bool {
    valid_uuid(&node.id) && !node.name.is_empty() && within_length(&node.name, 1024)
        // State → nodes → item → rawMapping.
        && safe_json_object(&node.raw_mapping, 3)
        && matches!(node.source_status.as_str(), "present" | "missing" | "ambiguous")
}

fn valid_binding(binding: &Binding) -> bool {
    valid_uuid(&binding.id)
        && binding.port != 0
        && within_length(&binding.label, 256)
        && binding
            .description
            .as_deref()
            .is_none_or(|text| within_length(text, 1024))
        && binding.group.as_deref().is_none_or(valid_group)
}

pub fn validate_preferences(preferences: &Preferences) -> Api<()> {
    if preferences.core.as_ref().is_some_and(|core| {
        // Canonical path and executable identity are checked by the Windows host.
        core.path.is_empty()
            || !within_length(&core.path, 32_767)
            || core.sha256.len() != 64
            || !core
                .sha256
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
    }) {
        return Err(invalid());
    }
    Ok(())
}

fn invalid() -> Fault {
    Fault::new("VALIDATION_FAILED", "validation")
}
