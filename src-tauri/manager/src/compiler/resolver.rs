use super::outbound::{self, Issue, Mapping};
use crate::model::{Node, State};
use serde_json::Value;
use std::borrow::Cow;
use std::collections::HashMap;

const MAX_DEPTH: usize = 256;

#[derive(Clone, Copy)]
pub(super) struct Failure {
    pub(super) status: &'static str,
    pub(super) issue: Issue,
}

impl Failure {
    fn new(status: &'static str, issue: Issue) -> Self {
        Self { status, issue }
    }

    const DEPENDENCY: Self = Self {
        status: "notFixed",
        issue: Issue::new("dependency"),
    };
}

#[derive(Clone, Copy)]
pub(super) struct Fixed {
    pub(super) root: usize,
    depth: usize,
}

type Resolution = Result<Fixed, Failure>;
type Symbols<'a> = HashMap<&'a str, Option<usize>>;

enum Kind<'a> {
    Node(&'a Node),
    Group(&'a Mapping),
}

struct Vertex<'a> {
    source: Option<usize>,
    name: &'a str,
    kind: Kind<'a>,
}

pub(super) struct Proxy<'a> {
    pub(super) node: &'a Node,
    pub(super) outbound: Cow<'a, Mapping>,
    pub(super) dialer: Option<usize>,
}

enum Slot<'a> {
    Unseen,
    Visiting,
    Done(Resolution, Option<Proxy<'a>>),
}

enum Step<'a> {
    Outbound(Cow<'a, Mapping>),
    Link(usize, Option<Cow<'a, Mapping>>),
}

struct Link<'a> {
    vertex: usize,
    outbound: Option<Cow<'a, Mapping>>,
}

/// Index exact names per source once. Memoized suffixes share their next outbound by index.
pub(super) struct Resolver<'a> {
    by_id: Symbols<'a>,
    by_source: Vec<Symbols<'a>>,
    vertices: Vec<Vertex<'a>>,
    slots: Vec<Slot<'a>>,
    path: Vec<Link<'a>>,
}

fn register<'a>(symbols: &mut Symbols<'a>, name: &'a str, index: usize) {
    symbols
        .entry(name)
        .and_modify(|entry| *entry = None)
        .or_insert(Some(index));
}

impl<'a> Resolver<'a> {
    pub(super) fn new(state: &'a State) -> Self {
        let mut sources = HashMap::with_capacity(state.sources.len());
        for (index, source) in state.sources.iter().enumerate() {
            register(&mut sources, &source.id, index);
        }
        let mut by_source = vec![HashMap::new(); state.sources.len()];
        let mut vertices = Vec::with_capacity(state.nodes.len());
        for (index, source) in state.sources.iter().enumerate() {
            if sources.get(source.id.as_str()) != Some(&Some(index)) {
                continue;
            }
            for group in source.groups.iter().filter_map(Value::as_object) {
                let Some(name) = group
                    .get("name")
                    .and_then(Value::as_str)
                    .filter(|name| !name.is_empty())
                else {
                    continue;
                };
                register(&mut by_source[index], name, vertices.len());
                vertices.push(Vertex {
                    source: Some(index),
                    name,
                    kind: Kind::Group(group),
                });
            }
        }
        let mut by_id = HashMap::with_capacity(state.nodes.len());
        for node in &state.nodes {
            let source = sources.get(node.source_id.as_str()).copied().flatten();
            register(&mut by_id, &node.id, vertices.len());
            if let Some(source) = source {
                register(&mut by_source[source], &node.name, vertices.len());
            }
            vertices.push(Vertex {
                source,
                name: &node.name,
                kind: Kind::Node(node),
            });
        }
        let slots = (0..vertices.len()).map(|_| Slot::Unseen).collect();
        Self {
            by_id,
            by_source,
            vertices,
            slots,
            path: Vec::new(),
        }
    }

    fn step(&self, index: usize) -> Result<Step<'a>, Failure> {
        let vertex = &self.vertices[index];
        let source = vertex.source.ok_or(Failure::DEPENDENCY)?;
        let symbols = &self.by_source[source];
        if vertex.name.is_empty() {
            return Err(Failure::DEPENDENCY);
        }
        if let Kind::Node(node) = vertex.kind {
            if self.by_id.get(node.id.as_str()) != Some(&Some(index))
                || node.source_status != "present"
            {
                return Err(Failure::DEPENDENCY);
            }
        }
        if symbols.get(vertex.name) != Some(&Some(index))
            || [
                "direct",
                "reject",
                "reject-drop",
                "pass",
                "compatible",
                "global",
                "dns",
                "rematch",
                "open",
            ]
            .iter()
            .any(|name| vertex.name.eq_ignore_ascii_case(name))
        {
            return Err(match vertex.kind {
                Kind::Node(_) => Failure::new("notFixed", Issue::at("conflict", "name")),
                Kind::Group(_) => Failure::DEPENDENCY,
            });
        }
        let target = |name: &Value| {
            name.as_str()
                .and_then(|name| symbols.get(name).copied().flatten())
                .ok_or(Failure::DEPENDENCY)
        };
        match vertex.kind {
            Kind::Group(group) => {
                // Flatten only a literal single-member select. Dynamic strategies and extra options cannot be proved fixed.
                if group.len() != 3 || group.get("type").and_then(Value::as_str) != Some("select") {
                    return Err(Failure::DEPENDENCY);
                }
                let members = group
                    .get("proxies")
                    .and_then(Value::as_array)
                    .ok_or(Failure::DEPENDENCY)?;
                let [member] = members.as_slice() else {
                    return Err(Failure::DEPENDENCY);
                };
                Ok(Step::Link(target(member)?, None))
            }
            Kind::Node(node) => {
                let invalid = || Failure::new("invalid", Issue::new("invalidField"));
                let raw = node.raw_mapping.as_object().ok_or_else(invalid)?;
                if raw.get("name").and_then(Value::as_str) != Some(node.name.as_str()) {
                    return Err(invalid());
                }
                let kind = raw
                    .get("type")
                    .and_then(Value::as_str)
                    .filter(|kind| !kind.is_empty())
                    .ok_or_else(|| Failure::new("invalid", Issue::at("invalidField", "type")))?;
                let outbound =
                    outbound::parse(raw, kind).map_err(|issue| Failure::new("notFixed", issue))?;
                match raw.get("dialer-proxy") {
                    Some(name) => Ok(Step::Link(target(name)?, Some(outbound))),
                    None => Ok(Step::Outbound(outbound)),
                }
            }
        }
    }

    fn save_proxy(
        &mut self,
        vertex: usize,
        outbound: Cow<'a, Mapping>,
        depth: usize,
        dialer: Option<usize>,
    ) -> Fixed {
        let Kind::Node(node) = self.vertices[vertex].kind else {
            unreachable!("only node vertices emit outbounds")
        };
        let fixed = Fixed {
            root: vertex,
            depth,
        };
        self.slots[vertex] = Slot::Done(
            Ok(fixed),
            Some(Proxy {
                node,
                outbound,
                dialer,
            }),
        );
        fixed
    }

    pub(super) fn resolve(&mut self, id: &str) -> Resolution {
        let mut vertex = self
            .by_id
            .get(id)
            .copied()
            .flatten()
            .ok_or(Failure::DEPENDENCY)?;
        let mut result = loop {
            match self.slots[vertex] {
                Slot::Done(result, _) => break result,
                Slot::Visiting => break Err(Failure::DEPENDENCY),
                Slot::Unseen => (),
            }
            match self.step(vertex) {
                Ok(Step::Link(target, outbound)) => {
                    self.slots[vertex] = Slot::Visiting;
                    self.path.push(Link { vertex, outbound });
                    vertex = target;
                }
                Ok(Step::Outbound(outbound)) => {
                    break Ok(self.save_proxy(vertex, outbound, 1, None))
                }
                Err(failure) => {
                    self.slots[vertex] = Slot::Done(Err(failure), None);
                    break Err(failure);
                }
            }
        };
        // Cache each suffix before considering its predecessor's depth. An invalid tail
        // retains its compile status, but callers can only report a dependency issue.
        while let Some(Link { vertex, outbound }) = self.path.pop() {
            result = match result {
                Ok(Fixed { root, depth }) if depth < MAX_DEPTH => {
                    if let Some(outbound) = outbound {
                        Ok(self.save_proxy(vertex, outbound, depth + 1, Some(root)))
                    } else {
                        let fixed = Fixed {
                            root,
                            depth: depth + 1,
                        };
                        self.slots[vertex] = Slot::Done(Ok(fixed), None);
                        Ok(fixed)
                    }
                }
                other => {
                    let mut dependency = Failure::DEPENDENCY;
                    if let Err(failure) = other {
                        dependency.status = failure.status;
                    }
                    self.slots[vertex] = Slot::Done(Err(dependency), None);
                    Err(dependency)
                }
            };
        }
        result
    }

    pub(super) fn proxy(&self, root: usize) -> &Proxy<'a> {
        let Slot::Done(Ok(_), Some(proxy)) = &self.slots[root] else {
            unreachable!("resolved root refers to a validated outbound")
        };
        proxy
    }

    #[cfg(test)]
    pub(super) fn resolved_count(&self) -> usize {
        self.slots
            .iter()
            .filter(|slot| matches!(slot, Slot::Done(..)))
            .count()
    }
}
