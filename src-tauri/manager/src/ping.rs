//! Isolated node probes and the temporary subscription outlet.
use crate::model::{validate_request, Api, Cancel, Fault, Progress, State, TrustedCore};
use crate::{compiler, core, network};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread;
use std::time::{Duration, Instant};

mod isolated;
#[cfg(test)]
mod tests;

pub(crate) use isolated::Temporary;
use isolated::{supervised, with_lease, with_owner, Isolated, Owner, Started};

const CHUNK_SIZE: usize = 64;
const MAX_PROBES: usize = 8;
const TOTAL_BUDGET: Duration = Duration::from_secs(90);
const SUBSCRIPTION_BUDGET: Duration = Duration::from_secs(10 * 60);
const CACHE_TTL: Duration = Duration::from_secs(30 * 60);
const SUPERVISION_POLL: Duration = Duration::from_millis(25);

#[derive(Clone, Copy, Debug)]
enum Failure {
    Cancelled,
    Deadline,
    Core,
    Occupied,
    Startup,
    Cleanup,
    Supervision,
}

impl Failure {
    fn ping(self) -> Fault {
        Fault::retry(
            match self {
                Self::Cancelled => "CANCELLED",
                Self::Core => "CORE_SEMANTICS_UNVERIFIED",
                Self::Occupied => "PORT_CONFLICT",
                _ => "PING_FAILED",
            },
            "ping",
        )
    }

    fn subscription(self) -> Fault {
        Fault::retry(
            match self {
                Self::Cancelled => "CANCELLED",
                _ => "SUBSCRIPTION_NODE",
            },
            "subscription",
        )
    }
}

struct Budget<'a> {
    caller: &'a Cancel,
    active: Cancel,
    end: Instant,
}

impl Budget<'_> {
    fn check(&self) -> Result<(), Failure> {
        check_deadline(self.caller, self.end)
    }
}

fn check_deadline(cancel: &Cancel, end: Instant) -> Result<(), Failure> {
    if cancel.cancelled() {
        return Err(Failure::Cancelled);
    }
    if Instant::now() >= end {
        return Err(Failure::Deadline);
    }
    Ok(())
}

fn budgeted<T>(
    cancel: &Cancel,
    span: Duration,
    fault: impl Fn(Failure) -> Fault,
    work: impl FnOnce(&Budget<'_>) -> Api<T>,
) -> Api<T> {
    let budget = Budget {
        caller: cancel,
        active: cancel.child(),
        end: Instant::now() + span,
    };
    budget.check().map_err(&fault)?;
    thread::scope(|scope| {
        let (done, wait) = mpsc::channel::<()>();
        let (active, end) = (budget.active.clone(), budget.end);
        thread::Builder::new()
            .name("manager-ping-budget".into())
            .spawn_scoped(scope, move || {
                if wait.recv_timeout(end.saturating_duration_since(Instant::now()))
                    == Err(RecvTimeoutError::Timeout)
                {
                    active.cancel();
                }
            })
            .map_err(|_| fault(Failure::Startup))?;
        let result = work(&budget);
        drop(done);
        result
    })
}

trait Backend: Sync {
    type Owned: Owner;
    type Target: Sync;

    fn temporary(&self) -> &Temporary;
    fn resolve(&self, url: &str, cancel: &Cancel) -> Api<Self::Target>;
    fn check(&self, config: &str, cancel: &Cancel) -> Result<(), core::StartFailure<Self::Owned>>;
    fn launch(
        &self,
        config: &str,
        ports: &[u16],
        cancel: &Cancel,
    ) -> Result<Self::Owned, core::StartFailure<Self::Owned>>;
    fn probe(
        &self,
        target: &Self::Target,
        port: u16,
        cancel: &Cancel,
    ) -> Result<(u16, u16), &'static str>;
}

pub(crate) struct Runtime<'a> {
    core: &'a TrustedCore,
    home: &'a Path,
    temporary: &'a Temporary,
}

impl<'a> Runtime<'a> {
    pub(crate) fn new(core: &'a TrustedCore, home: &'a Path, temporary: &'a Temporary) -> Self {
        Self {
            core,
            home,
            temporary,
        }
    }

    pub(crate) fn prepare<'input>(
        &self,
        state: &'input State,
        request: &'input Value,
        cancel: &Cancel,
        progress: Option<&Progress>,
        cache: &Cache,
    ) -> Api<Prepared<'input>> {
        prepare_with(state, request, cancel, progress, cache, self, TOTAL_BUDGET)
    }

    pub(crate) fn with_node<T>(
        &self,
        state: &State,
        id: &str,
        cancel: &Cancel,
        work: impl FnOnce(u16, &Cancel) -> Api<T>,
    ) -> Api<T> {
        with_node_using(state, id, cancel, self, SUBSCRIPTION_BUDGET, work)
    }
}

impl Backend for Runtime<'_> {
    type Owned = core::Owned;
    type Target = network::PingTarget;

    fn temporary(&self) -> &Temporary {
        self.temporary
    }

    fn resolve(&self, url: &str, cancel: &Cancel) -> Api<Self::Target> {
        network::resolve_ping(url, cancel)
    }

    fn check(&self, config: &str, cancel: &Cancel) -> Result<(), core::StartFailure<Self::Owned>> {
        core::check_retaining(self.core, self.home, config, cancel)
    }

    fn launch(
        &self,
        config: &str,
        ports: &[u16],
        cancel: &Cancel,
    ) -> Result<Self::Owned, core::StartFailure<Self::Owned>> {
        core::launch_retaining(self.core, self.home, config, ports, cancel)
    }

    fn probe(
        &self,
        target: &Self::Target,
        port: u16,
        cancel: &Cancel,
    ) -> Result<(u16, u16), &'static str> {
        network::probe(target, port, cancel)
    }
}

#[derive(Clone, Copy)]
struct Sample {
    delay: u16,
    total: u16,
    measured: Instant,
}

#[derive(Clone, Copy)]
enum Reply {
    Ok(Sample),
    Timeout,
    Failed,
    Unverified,
    Unavailable,
}

impl Reply {
    fn from_probe(result: Result<(u16, u16), &'static str>) -> Self {
        match result {
            Ok((delay, total)) if delay > 0 && total >= delay => Self::Ok(Sample {
                delay,
                total,
                measured: Instant::now(),
            }),
            Err("timeout") => Self::Timeout,
            _ => Self::Failed,
        }
    }

    fn dto(self, id: &str) -> Value {
        let status = match self {
            Self::Ok(sample) => {
                return json!({"nodeId": id, "status": "ok", "delayMs": sample.delay, "totalMs": sample.total})
            }
            Self::Timeout => "timeout",
            Self::Failed => "failed",
            Self::Unverified => "unverified",
            Self::Unavailable => "unavailable",
        };
        json!({"nodeId": id, "status": status, "delayMs": null})
    }
}

#[derive(Clone)]
struct Cached {
    source: String,
    last_read_at: String,
    sample: Sample,
}

impl Cached {
    fn matches(&self, source: &str, last_read_at: &str, now: Instant) -> bool {
        self.source == source
            && self.last_read_at == last_read_at
            && now
                .checked_duration_since(self.sample.measured)
                .is_some_and(|age| age < CACHE_TTL)
    }
}

/// Successful samples from one target version, scoped by node and source refresh.
#[derive(Default)]
pub struct Cache {
    url: String,
    target_id: Option<String>,
    samples: HashMap<String, Cached>,
}

struct Catalog<'a> {
    nodes: HashMap<&'a str, &'a crate::model::Node>,
    reads: HashMap<&'a str, &'a str>,
}

impl<'a> Catalog<'a> {
    fn new(state: &'a State) -> Self {
        Self {
            nodes: state
                .nodes
                .iter()
                .map(|node| (node.id.as_str(), node))
                .collect(),
            reads: state
                .sources
                .iter()
                .map(|source| (source.id.as_str(), source.last_read_at.as_str()))
                .collect(),
        }
    }

    fn source(&self, id: &str) -> Option<(&'a str, &'a str)> {
        let node = self
            .nodes
            .get(id)
            .filter(|node| node.source_status == "present")?;
        Some((
            &node.source_id,
            self.reads.get(node.source_id.as_str()).copied()?,
        ))
    }
}

struct Batch<'a, 'p> {
    ids: Vec<&'a str>,
    replies: Vec<Option<Reply>>,
    progress: Option<&'p Progress>,
}

impl Batch<'_, '_> {
    fn publish(&mut self, index: usize, reply: Reply, budget: &Budget<'_>) -> Api<()> {
        budget.check().map_err(Failure::ping)?;
        self.replies[index] = Some(reply);
        if let Some(progress) = self.progress {
            // Progress is provisional. An observer failure cannot interrupt owned cleanup.
            let _ = catch_unwind(AssertUnwindSafe(|| progress(reply.dto(self.ids[index]))));
        }
        Ok(())
    }

    fn classify(
        &mut self,
        state: &State,
        catalog: &Catalog<'_>,
        cache: Option<&Cache>,
        budget: &Budget<'_>,
    ) -> Api<Vec<usize>> {
        // The compiler DTO already resolves the full catalog with a shared index.
        // Rebuilding that index once per ID would be quadratic for large batches.
        let many_present = self
            .ids
            .iter()
            .filter(|id| catalog.source(id).is_some())
            .take(2)
            .count()
            == 2;
        let projection = many_present.then(|| compiler::dto(state));
        let supported: HashSet<_> = projection
            .as_ref()
            .and_then(|value| value["nodes"].as_array())
            .into_iter()
            .flatten()
            .filter(|node| node["materializationStatus"] == "supported")
            .filter_map(|node| node["id"].as_str())
            .collect();
        let is_supported = |id: &str| {
            if many_present {
                supported.contains(id)
            } else {
                compiler::supported(state, id)
            }
        };
        let mut pending = Vec::new();
        for index in 0..self.ids.len() {
            budget.check().map_err(Failure::ping)?;
            let id = self.ids[index];
            let reply = match catalog
                .nodes
                .get(id)
                .map(|node| node.source_status.as_str())
            {
                None | Some("missing") => Some(Reply::Unavailable),
                Some("present") if is_supported(id) => {
                    catalog.source(id).and_then(|(source, read)| {
                        let cached = cache?.samples.get(id)?;
                        cached
                            .matches(source, read, Instant::now())
                            .then_some(Reply::Ok(cached.sample))
                    })
                }
                _ => Some(Reply::Unverified),
            };
            if let Some(reply) = reply {
                self.publish(index, reply, budget)?;
            } else {
                pending.push(index);
            }
        }
        Ok(pending)
    }

    fn measure<B: Backend>(
        &mut self,
        indexes: &[usize],
        isolated: &mut Isolated,
        target: &B::Target,
        budget: &Budget<'_>,
        backend: &B,
    ) -> Api<()> {
        let ids: Vec<_> = indexes.iter().map(|&index| self.ids[index]).collect();
        match isolated
            .start(backend, &ids, budget, true)
            .map_err(Failure::ping)?
        {
            Started::Ready(owner, ports) => {
                with_owner(owner, backend.temporary(), budget, Failure::ping, |owner| {
                    self.probe_ports(indexes, &ports, owner, target, budget, backend)
                })
            }
            Started::Rejected if indexes.len() == 1 => {
                self.publish(indexes[0], Reply::Failed, budget)
            }
            Started::Rejected => {
                let (left, right) = indexes.split_at(indexes.len() / 2);
                self.measure(left, isolated, target, budget, backend)?;
                self.measure(right, isolated, target, budget, backend)
            }
        }
    }

    fn probe_ports<B: Backend>(
        &mut self,
        indexes: &[usize],
        ports: &[u16],
        owner: &B::Owned,
        target: &B::Target,
        budget: &Budget<'_>,
        backend: &B,
    ) -> Api<()> {
        let lease = budget.active.child();
        let cursor = AtomicUsize::new(0);
        thread::scope(|scope| {
            let (send, receive) = mpsc::channel();
            let count = ports.len().min(MAX_PROBES);
            let mut workers = Vec::with_capacity(count);
            for _ in 0..count {
                let (send, cursor, lease) = (send.clone(), &cursor, &lease);
                let worker = thread::Builder::new()
                    .name("manager-probe".into())
                    .spawn_scoped(scope, move || {
                        while !lease.cancelled() {
                            let index = cursor.fetch_add(1, Ordering::Relaxed);
                            let Some(&port) = ports.get(index) else { break };
                            let reply = Reply::from_probe(backend.probe(target, port, lease));
                            if lease.cancelled() || send.send((index, reply)).is_err() {
                                break;
                            }
                        }
                    });
                match worker {
                    Ok(worker) => workers.push(worker),
                    Err(_) => break,
                }
            }
            drop(send);
            let result = (|| {
                if workers.len() != count {
                    return Err(Failure::Startup.ping());
                }
                let mut completed = 0;
                while completed < ports.len() {
                    supervised(owner, budget).map_err(Failure::ping)?;
                    let (index, reply) = match receive.recv_timeout(SUPERVISION_POLL) {
                        Ok(reply) => reply,
                        Err(RecvTimeoutError::Timeout) => continue,
                        Err(RecvTimeoutError::Disconnected) => return Err(Failure::Startup.ping()),
                    };
                    supervised(owner, budget).map_err(Failure::ping)?;
                    self.publish(indexes[index], reply, budget)?;
                    completed += 1;
                }
                Ok(())
            })();
            lease.cancel();
            let mut join_failed = false;
            for worker in workers {
                join_failed |= worker.join().is_err();
            }
            result?;
            if join_failed {
                Err(Failure::Startup.ping())
            } else {
                Ok(())
            }
        })
    }
}

/// The service supplies the exclusive operation, revision snapshot and lifetime.
pub fn run(
    state: &State,
    core: &TrustedCore,
    home: &Path,
    request: &Value,
    cancel: &Cancel,
    progress: Option<&Progress>,
    cache: &mut Cache,
) -> Api<Value> {
    Runtime::new(core, home, &Temporary::default())
        .prepare(state, request, cancel, progress, cache)?
        .finish(cancel, cache)
}

#[cfg(test)]
fn run_with<B: Backend>(
    state: &State,
    request: &Value,
    cancel: &Cancel,
    progress: Option<&Progress>,
    cache: &mut Cache,
    backend: &B,
    span: Duration,
) -> Api<Value> {
    prepare_with(state, request, cancel, progress, cache, backend, span)?.finish(cancel, cache)
}

fn prepare_with<'a, B: Backend>(
    state: &'a State,
    request: &'a Value,
    cancel: &Cancel,
    progress: Option<&Progress>,
    cache: &Cache,
    backend: &B,
    span: Duration,
) -> Api<Prepared<'a>> {
    backend.temporary().require_clean().map_err(Failure::ping)?;
    validate_request("pingNodes", request).map_err(|_| Fault::new("INVALID_REQUEST", "ping"))?;
    if request["expectedRevision"].as_u64() != Some(state.revision) {
        return Err(Fault::retry("REVISION_CONFLICT", "ping"));
    }
    let ids: Vec<_> = request["nodeIds"]
        .as_array()
        .expect("validated node IDs")
        .iter()
        .map(|id| id.as_str().expect("validated node ID"))
        .collect();
    let mut batch = Batch {
        replies: vec![None; ids.len()],
        ids,
        progress,
    };
    let url = state
        .ping_url
        .as_deref()
        .unwrap_or(network::DEFAULT_PING_URL);
    let same_target = cache.url == url && cache.target_id == state.ping_target_id;
    budgeted(cancel, span, Failure::ping, |budget| {
        let catalog = Catalog::new(state);
        let reuse = same_target && batch.ids.len() > 1;
        let pending = batch.classify(state, &catalog, reuse.then_some(cache), budget)?;
        if !pending.is_empty() {
            let target = backend.resolve(url, &budget.active);
            budget.check().map_err(Failure::ping)?;
            let target = target?;
            let mut isolated = Isolated::temporary(state);
            for chunk in pending.chunks(CHUNK_SIZE) {
                batch.measure(chunk, &mut isolated, &target, budget, backend)?;
            }
        }
        let results = batch
            .ids
            .iter()
            .zip(&batch.replies)
            .map(|(id, reply)| {
                reply
                    .map(|reply| reply.dto(id))
                    .ok_or_else(|| Failure::Startup.ping())
            })
            .collect::<Api<Vec<_>>>()?;
        let response = Value::Object(
            [("results".to_owned(), Value::Array(results))]
                .into_iter()
                .collect(),
        );
        budget.check().map_err(Failure::ping)?;
        Ok(Prepared {
            response,
            catalog,
            url,
            target_id: &state.ping_target_id,
            ids: batch.ids,
            replies: batch.replies,
            end: budget.end,
        })
    })
}

pub(crate) struct Prepared<'a> {
    pub(crate) response: Value,
    catalog: Catalog<'a>,
    url: &'a str,
    target_id: &'a Option<String>,
    ids: Vec<&'a str>,
    replies: Vec<Option<Reply>>,
    end: Instant,
}

impl Prepared<'_> {
    pub(crate) fn finish(self, cancel: &Cancel, cache: &mut Cache) -> Api<Value> {
        check_deadline(cancel, self.end).map_err(Failure::ping)?;
        let mut samples = HashMap::new();
        if cache.url == self.url && &cache.target_id == self.target_id {
            let now = Instant::now();
            samples.extend(cache.samples.iter().filter_map(|(id, entry)| {
                let (source, read) = self.catalog.source(id)?;
                entry
                    .matches(source, read, now)
                    .then(|| (id.clone(), entry.clone()))
            }));
        }
        for (id, reply) in self.ids.into_iter().zip(self.replies) {
            if let (Some(Reply::Ok(sample)), Some((source, last_read_at))) =
                (reply, self.catalog.source(id))
            {
                samples.insert(
                    id.to_owned(),
                    Cached {
                        source: source.to_owned(),
                        last_read_at: last_read_at.to_owned(),
                        sample,
                    },
                );
            } else {
                samples.remove(id);
            }
        }
        let next = Cache {
            url: self.url.to_owned(),
            target_id: self.target_id.clone(),
            samples,
        };
        // After response validation, fence cancellation again before committing the cache.
        check_deadline(cancel, self.end).map_err(Failure::ping)?;
        *cache = next;
        Ok(self.response)
    }
}

/// Lend one verified local mixed port to the service's subscription loader.
/// The caller chooses the proxy protocol and must keep its work bounded.
pub fn with_node<T>(
    state: &State,
    core: &TrustedCore,
    home: &Path,
    id: &str,
    cancel: &Cancel,
    work: impl FnOnce(u16) -> Api<T>,
) -> Api<T> {
    Runtime::new(core, home, &Temporary::default())
        .with_node(state, id, cancel, |port, _| work(port))
}

fn with_node_using<T, B: Backend>(
    state: &State,
    id: &str,
    cancel: &Cancel,
    backend: &B,
    span: Duration,
    work: impl FnOnce(u16, &Cancel) -> Api<T>,
) -> Api<T> {
    backend
        .temporary()
        .require_clean()
        .map_err(Failure::subscription)?;
    budgeted(cancel, span, Failure::subscription, |budget| {
        if !compiler::supported(state, id) {
            return Err(Failure::Startup.subscription());
        }
        let mut isolated = Isolated::temporary(state);
        match isolated
            .start(backend, &[id], budget, false)
            .map_err(Failure::subscription)?
        {
            Started::Ready(owner, ports) => with_owner(
                owner,
                backend.temporary(),
                budget,
                Failure::subscription,
                |owner| with_lease(owner, budget, |lease| work(ports[0], lease)),
            ),
            Started::Rejected => Err(Failure::Startup.subscription()),
        }
    })
}
