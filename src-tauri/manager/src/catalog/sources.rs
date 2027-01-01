use super::{identity::node_identity, string, trim_js, SUBSCRIPTION_CANCELLED};
use crate::compiler;
use crate::model::{
    validate_state, Api, Cancel, Fault, Node, Payload, Source, State, MAX_NODES,
    MAX_NODES_PER_SOURCE, MAX_SOURCES,
};
use chrono::{SecondsFormat, Utc};
use serde_json::{json, Value};
use std::collections::{hash_map::Entry, HashMap, HashSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::thread;
use uuid::Uuid;

const MAX_IN_FLIGHT: usize = 4;
const NOT_FOUND: Fault = Fault::new("NOT_FOUND", "validation");
const FORMAT: Fault = Fault::new("SUBSCRIPTION_FORMAT", "subscription");
const LIMIT: Fault = Fault::new("SUBSCRIPTION_LIMIT", "subscription");

type Loader<'a> = dyn Fn(&str) -> Api<Payload> + Sync + 'a;
type Download = Api<(Payload, String)>;

struct Snapshot {
    source: Source,
    nodes: Vec<Node>,
}

pub(super) fn save(
    state: &mut State,
    request: &Value,
    load: &Loader<'_>,
    cancel: &Cancel,
) -> Api<bool> {
    let id = request["id"].as_str();
    let index = id
        .map(|id| {
            state
                .sources
                .iter()
                .position(|source| source.id == id)
                .ok_or(NOT_FOUND)
        })
        .transpose()?;
    let existing = index.map(|i| &state.sources[i]);
    let taken: HashSet<&str> = state
        .sources
        .iter()
        .filter(|source| Some(source.id.as_str()) != id)
        .map(|source| trim_js(&source.subscription_name))
        .collect();
    let requested_name = request["subscriptionName"].as_str().map(trim_js);
    if requested_name.is_some_and(|name| taken.contains(name)) {
        return Err(Fault::new("VALIDATION_FAILED", "validation"));
    }
    let name = requested_name
        .or_else(|| existing.map(|source| source.subscription_name.as_str()))
        .map_or_else(|| next_name(&taken), str::to_owned);
    let interval = request["autoUpdateMinutes"]
        .as_u64()
        .and_then(|minutes| u32::try_from(minutes).ok())
        .or_else(|| existing.and_then(|source| source.auto_update_minutes));
    let url = request["url"].as_str();
    if let Some(current) = index.map(|i| &mut state.sources[i]) {
        if url.is_none_or(|url| url == current.url) {
            if current.subscription_name == name && current.auto_update_minutes == interval {
                return Ok(false);
            }
            current.subscription_name = name;
            current.auto_update_minutes = interval;
            return Ok(true);
        }
    }
    let url = url.ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))?;
    if index.is_none() && state.sources.len() >= MAX_SOURCES {
        return Err(LIMIT);
    }
    let previous = index.map(|i| &state.sources[i]);
    let source = Source {
        id: previous.map_or_else(|| Uuid::new_v4().to_string(), |source| source.id.clone()),
        subscription_name: name,
        url: url.to_owned(),
        last_read_at: String::new(),
        groups: Vec::new(),
        skipped_count: None,
        usage: None,
        auto_update_minutes: interval,
    };
    let old_nodes: Vec<_> = state
        .nodes
        .iter()
        .filter(|node| node.source_id == source.id)
        .collect();
    let bound = bound_ids(state);
    let (payload, read_at) = download(url, load, cancel)?;
    let loaded = snapshot(source, previous, &old_nodes, &bound, payload, read_at)?;
    if state.nodes.len() - old_nodes.len() + loaded.nodes.len() > MAX_NODES {
        return Err(LIMIT);
    }
    publish(state, HashMap::from([(loaded.source.id.clone(), loaded)]));
    Ok(true)
}

fn next_name(taken: &HashSet<&str>) -> String {
    (1..)
        .map(|number| format!("订阅 {number}"))
        .find(|name| !taken.contains(name.as_str()))
        .expect("a bounded catalog cannot exhaust subscription names")
}

pub(super) fn delete(state: &mut State, request: &Value) -> Api<bool> {
    let id = string(request, "id")?;
    let index = state
        .sources
        .iter()
        .position(|source| source.id == id)
        .ok_or(NOT_FOUND)?;
    let bound = bound_ids(state);
    if state
        .nodes
        .iter()
        .any(|node| node.source_id == id && bound.contains(&node.id))
    {
        return Err(Fault::new("SOURCE_IN_USE", "subscription"));
    }
    state.sources.remove(index);
    state.nodes.retain(|node| node.source_id != id);
    Ok(true)
}

pub(super) fn update(
    state: &mut State,
    request: &Value,
    load: &Loader<'_>,
    cancel: &Cancel,
) -> Api<(bool, Vec<Value>)> {
    let id = request["id"].as_str();
    let sources: Vec<_> = state
        .sources
        .iter()
        .filter(|source| id.is_none_or(|id| id == source.id))
        .collect();
    if id.is_some() && sources.is_empty() {
        return Err(NOT_FOUND);
    }
    let downloaded = download_all(&sources, load, cancel)?;
    let mut previous: HashMap<&str, Vec<&Node>> = HashMap::new();
    for node in &state.nodes {
        previous.entry(&node.source_id).or_default().push(node);
    }
    let previous_nodes = |id: &str| previous.get(id).map_or(&[][..], Vec::as_slice);
    let bound = bound_ids(state);
    let mut reads: Vec<_> = sources
        .iter()
        .zip(downloaded)
        .map(|(&source, read)| {
            read.and_then(|(payload, read_at)| {
                snapshot(
                    source.clone(),
                    Some(source),
                    previous_nodes(&source.id),
                    &bound,
                    payload,
                    read_at,
                )
            })
        })
        .collect();

    // Make room first, then accept growth in stored order regardless of fetch order.
    let mut size = state.nodes.len();
    for growing in [false, true] {
        for (source, read) in sources.iter().zip(&mut reads) {
            let Ok(loaded) = read else { continue };
            let old_count = previous_nodes(&source.id).len();
            let new_count = loaded.nodes.len();
            if (new_count > old_count) == growing {
                if size - old_count + new_count > MAX_NODES {
                    *read = Err(LIMIT);
                } else {
                    size = size - old_count + new_count;
                }
            }
        }
    }

    let mut accepted = HashMap::new();
    let mut results = Vec::with_capacity(sources.len());
    for (source, read) in sources.into_iter().zip(reads) {
        results.push(match read {
            Ok(snapshot) => {
                accepted.insert(source.id.clone(), snapshot);
                json!({"id": source.id, "ok": true, "error": null})
            }
            Err(error) => json!({"id": source.id, "ok": false, "error": error}),
        });
    }
    let changed = !accepted.is_empty();
    if changed {
        publish(state, accepted);
    }
    Ok((changed, results))
}

fn bound_ids(state: &State) -> HashSet<String> {
    state
        .port_bindings
        .iter()
        .filter_map(|row| row.node_id.clone())
        .collect()
}

fn publish(state: &mut State, mut accepted: HashMap<String, Snapshot>) {
    let mut previous: HashMap<String, Vec<Node>> = HashMap::new();
    for node in state.nodes.drain(..) {
        if !accepted.contains_key(&node.source_id) {
            previous
                .entry(node.source_id.clone())
                .or_default()
                .push(node);
        }
    }
    for source in &mut state.sources {
        if let Some(snapshot) = accepted.remove(&source.id) {
            *source = snapshot.source;
            state.nodes.extend(snapshot.nodes);
        } else if let Some(nodes) = previous.remove(&source.id) {
            state.nodes.extend(nodes);
        }
    }
    // A save can add one new source; updates only replace existing entries.
    for (_, snapshot) in accepted {
        state.sources.push(snapshot.source);
        state.nodes.extend(snapshot.nodes);
    }
}

fn snapshot(
    mut source: Source,
    previous: Option<&Source>,
    old_nodes: &[&Node],
    bound: &HashSet<String>,
    payload: Payload,
    read_at: String,
) -> Api<Snapshot> {
    let proxy_count = payload.proxies.len();
    if proxy_count == 0 {
        return Err(FORMAT);
    }
    if proxy_count > MAX_NODES_PER_SOURCE {
        return Err(LIMIT);
    }
    source.last_read_at = read_at;
    source.groups = payload.groups;
    source.skipped_count = payload.skipped_count.filter(|count| *count != 0);
    source.usage = payload.usage;

    let old_by_name: HashMap<_, _> = old_nodes
        .iter()
        .map(|node| (node.name.as_str(), node.id.as_str()))
        .collect();
    let mut incoming = HashMap::new();
    let mut nodes: Vec<Node> = Vec::with_capacity(proxy_count);
    for raw in payload.proxies {
        let name = raw["name"]
            .as_str()
            .filter(|name| valid_proxy_text(name, 1024))
            .ok_or(FORMAT)?;
        if !raw["type"]
            .as_str()
            .is_some_and(|kind| valid_proxy_text(kind, 128))
        {
            return Err(FORMAT);
        }
        match incoming.entry(name.to_owned()) {
            Entry::Occupied(entry) => {
                let index: usize = *entry.get();
                nodes[index].raw_mapping = json!({});
                nodes[index].source_status = "ambiguous".to_owned();
            }
            Entry::Vacant(entry) => {
                entry.insert(nodes.len());
                nodes.push(Node {
                    id: old_by_name
                        .get(name)
                        .map_or_else(|| node_identity(&source.id, name), |id| (*id).to_owned()),
                    source_id: source.id.clone(),
                    name: name.to_owned(),
                    source_status: "present".to_owned(),
                    raw_mapping: raw,
                });
            }
        }
    }
    for &old in old_nodes {
        if !incoming.contains_key(&old.name) && bound.contains(&old.id) {
            let mut missing = old.clone();
            missing.source_status = "missing".to_owned();
            nodes.push(missing);
        }
    }
    if nodes.len() > MAX_NODES_PER_SOURCE {
        return Err(LIMIT);
    }
    let mut after = State {
        sources: vec![source],
        nodes,
        ..State::default()
    };
    validate_state(&after).map_err(|_| FORMAT)?;
    let skipped = after.sources[0].skipped_count.unwrap_or(0);
    if proxy_count + skipped > MAX_NODES_PER_SOURCE {
        return Err(LIMIT);
    }
    if let Some(previous) = previous.filter(|_| skipped != 0) {
        let targets: HashSet<_> = old_nodes
            .iter()
            .filter(|node| bound.contains(&node.id))
            .map(|node| node.id.clone())
            .collect();
        if !targets.is_empty() {
            let before = State {
                sources: vec![previous.clone()],
                nodes: old_nodes.iter().map(|&node| node.clone()).collect(),
                ..State::default()
            };
            if !compiler::preserves_bound_chains(&before, &after, &targets) {
                return Err(Fault::new("SUBSCRIPTION_PARTIAL", "subscription"));
            }
        }
    }
    Ok(Snapshot {
        source: after.sources.remove(0),
        nodes: after.nodes,
    })
}

fn valid_proxy_text(text: &str, max: usize) -> bool {
    !trim_js(text).is_empty() && text.encode_utf16().take(max + 1).count() <= max
}

fn download(url: &str, load: &Loader<'_>, cancel: &Cancel) -> Download {
    if cancel.cancelled() {
        return Err(SUBSCRIPTION_CANCELLED);
    }
    let result = load(url);
    if cancel.cancelled() {
        return Err(SUBSCRIPTION_CANCELLED);
    }
    result
        .map(|payload| {
            (
                payload,
                Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true),
            )
        })
        .map_err(|error| match error.code {
            "CANCELLED" => SUBSCRIPTION_CANCELLED,
            "SUBSCRIPTION_URL"
            | "SUBSCRIPTION_FETCH"
            | "SUBSCRIPTION_FORMAT"
            | "SUBSCRIPTION_LIMIT"
            | "SUBSCRIPTION_EMPTY"
            | "SUBSCRIPTION_HTML"
            | "SUBSCRIPTION_PROVIDER"
            | "SUBSCRIPTION_AUTH"
            | "SUBSCRIPTION_PROXY"
            | "SUBSCRIPTION_NODE" => Fault {
                stage: "subscription",
                ..error
            },
            _ => Fault::retry("SUBSCRIPTION_FETCH", "subscription"),
        })
}

fn download_all(sources: &[&Source], load: &Loader<'_>, cancel: &Cancel) -> Api<Vec<Download>> {
    let next = AtomicUsize::new(0);
    let work = || {
        let mut complete = Vec::new();
        while !cancel.cancelled() {
            let i = next.fetch_add(1, Ordering::Relaxed);
            let Some(source) = sources.get(i) else { break };
            complete.push((i, download(&source.url, load, cancel)));
        }
        complete
    };
    let mut downloads = if sources.len() <= 1 {
        work()
    } else {
        thread::scope(|scope| -> Api<Vec<_>> {
            let workers: Vec<_> = (1..MAX_IN_FLIGHT.min(sources.len()))
                .map(|_| scope.spawn(work))
                .collect();
            let mut complete = work();
            for worker in workers {
                complete.extend(
                    worker
                        .join()
                        .map_err(|_| Fault::new("INTERNAL_ERROR", "ipc"))?,
                );
            }
            Ok(complete)
        })?
    };
    if cancel.cancelled()
        || downloads
            .iter()
            .any(|(_, result)| matches!(result, Err(fault) if fault.code == "CANCELLED"))
    {
        return Err(SUBSCRIPTION_CANCELLED);
    }
    downloads.sort_unstable_by_key(|(index, _)| *index);
    Ok(downloads.into_iter().map(|(_, result)| result).collect())
}
