use super::{string, trim_js};
use crate::compiler;
use crate::model::{Api, Binding, Fault, State, MAX_BINDINGS};
use serde_json::Value;
use uuid::Uuid;

const NOT_FOUND: Fault = Fault::retry("NOT_FOUND", "validation");
const INVALID: Fault = Fault::new("VALIDATION_FAILED", "validation");

pub(super) fn save(state: &mut State, draft: &Value) -> Api<bool> {
    let index = draft["id"]
        .as_str()
        .map(|id| binding_index(&state.port_bindings, id))
        .transpose()?;
    let existing = index.map(|index| &state.port_bindings[index]);
    let label = draft["label"]
        .as_str()
        .or_else(|| existing.map(|row| row.label.as_str()))
        .ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))?;
    let port = draft["port"]
        .as_u64()
        .and_then(|port| u16::try_from(port).ok())
        .filter(|port| *port != 0)
        .ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))?;
    let node_id = draft["nodeId"].as_str();
    let group = metadata(
        draft,
        "group",
        existing.and_then(|row| row.group.as_deref()),
    );
    let description = metadata(
        draft,
        "description",
        existing.and_then(|row| row.description.as_deref()),
    );
    if existing.is_some_and(|row| row.node_id.is_some()) && node_id.is_none()
        || existing.is_none() && state.port_bindings.len() >= MAX_BINDINGS
    {
        return Err(INVALID);
    }
    if state
        .port_bindings
        .iter()
        .enumerate()
        .any(|(i, row)| row.port == port && Some(i) != index)
    {
        return Err(Fault::new("PORT_DUPLICATE", "validation"));
    }
    if existing.is_some_and(|row| {
        row.port == port
            && row.label == label
            && row.node_id.as_deref() == node_id
            && row.group.as_deref() == group
            && row.description.as_deref().unwrap_or("") == description.unwrap_or("")
    }) {
        return Ok(false);
    }
    // Let metadata edits retain an unusable reference at its original port.
    if let Some(target) = node_id {
        if existing.is_none_or(|row| row.port != port || row.node_id.as_deref() != node_id) {
            check_target(state, target)?;
        }
    }
    let next = Binding {
        id: existing.map_or_else(|| Uuid::new_v4().to_string(), |row| row.id.clone()),
        port,
        label: label.to_owned(),
        description: description.map(str::to_owned),
        group: group.map(str::to_owned),
        node_id: node_id.map(str::to_owned),
    };
    if let Some(index) = index {
        state.port_bindings[index] = next;
    } else {
        state.port_bindings.push(next);
    }
    Ok(true)
}

fn metadata<'a>(draft: &'a Value, key: &str, existing: Option<&'a str>) -> Option<&'a str> {
    match draft[key].as_str().map(trim_js) {
        None => existing,
        Some("") => None,
        Some(text) => Some(text),
    }
}

pub(super) fn select(state: &mut State, request: &Value) -> Api<bool> {
    let index = binding_index(&state.port_bindings, string(request, "bindingId")?)?;
    let target = request["nodeId"].as_str();
    if state.port_bindings[index].node_id.as_deref() == target {
        return Ok(false);
    }
    let target = target.ok_or(INVALID)?;
    check_target(state, target)?;
    state.port_bindings[index].node_id = Some(target.to_owned());
    Ok(true)
}

fn check_target(state: &State, id: &str) -> Api<()> {
    let node = state
        .nodes
        .iter()
        .find(|node| node.id == id)
        .ok_or(NOT_FOUND)?;
    match node.source_status.as_str() {
        "ambiguous" => Err(Fault::new("NODE_NAME_AMBIGUOUS", "validation")),
        "missing" => Err(Fault::retry("VALIDATION_FAILED", "validation")),
        _ if compiler::supported(state, id) => Ok(()),
        _ => Err(Fault::new("CORE_SEMANTICS_UNVERIFIED", "validation")),
    }
}

pub(super) fn delete(state: &mut State, request: &Value) -> Api<bool> {
    let index = binding_index(&state.port_bindings, string(request, "bindingId")?)?;
    state.port_bindings.remove(index);
    Ok(true)
}

pub(super) fn move_binding(state: &mut State, request: &Value) -> Api<bool> {
    let rows = &mut state.port_bindings;
    let from = binding_index(rows, string(request, "bindingId")?)?;
    let anchor = binding_index(rows, string(request, "anchorId")?)?;
    let target = anchor - usize::from(from < anchor) + usize::from(request["position"] == "after");
    if from == anchor || from == target {
        return Ok(false);
    }
    let row = rows.remove(from);
    rows.insert(target, row);
    Ok(true)
}

pub(super) fn rename_group(state: &mut State, request: &Value) -> Api<bool> {
    let from = trim_js(string(request, "from")?);
    let to = trim_js(string(request, "to")?);
    let rows = &mut state.port_bindings;
    if !rows.iter().any(|row| row.group.as_deref() == Some(from)) {
        return Err(NOT_FOUND);
    }
    if from == to {
        return Ok(false);
    }
    if rows.iter().any(|row| row.group.as_deref() == Some(to)) {
        return Err(Fault::new("GROUP_DUPLICATE", "validation"));
    }
    for row in rows
        .iter_mut()
        .filter(|row| row.group.as_deref() == Some(from))
    {
        row.group = Some(to.to_owned());
    }
    Ok(true)
}

fn binding_index(rows: &[Binding], id: &str) -> Api<usize> {
    rows.iter().position(|row| row.id == id).ok_or(NOT_FOUND)
}
