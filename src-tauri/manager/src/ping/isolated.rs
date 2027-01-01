use super::{Backend, Budget, Failure, SUPERVISION_POLL};
use crate::model::{Api, Binding, Cancel, Fault, State};
use crate::{compiler, core};
use std::collections::HashSet;
use std::sync::{mpsc, Mutex};
use std::thread;
use uuid::Uuid;

const FIRST_PORT: u16 = 49_152;
const PORT_COUNT: usize = u16::MAX as usize - FIRST_PORT as usize + 1;
const PORT_ATTEMPTS: usize = 3;

pub(super) trait Owner: Send + Sync + 'static {
    fn alive(&self) -> bool;
    fn stop(&mut self) -> Result<(), &'static str>;
}

impl Owner for core::Owned {
    fn alive(&self) -> bool {
        core::Owned::alive(self)
    }

    fn stop(&mut self) -> Result<(), &'static str> {
        core::Owned::stop(self)
    }
}

#[derive(Default)]
enum Cleanup {
    #[default]
    Clear,
    Retained(Box<dyn Owner>),
    Retrying,
    Unknown,
}

/// One cleanup slot for both temporary operations under the Manager operation gate.
#[derive(Default)]
pub(crate) struct Temporary(Mutex<Cleanup>);

impl Temporary {
    pub(crate) fn pending(&self) -> bool {
        !matches!(*self.0.lock().unwrap(), Cleanup::Clear)
    }

    pub(crate) fn retry_cleanup(&self) -> bool {
        let mut cleanup = self.0.lock().unwrap();
        match &*cleanup {
            Cleanup::Clear => return true,
            Cleanup::Retrying | Cleanup::Unknown => return false,
            Cleanup::Retained(_) => {}
        }
        // Status still reports an unresolved owner while the bounded stop runs.
        let Cleanup::Retained(mut owner) = std::mem::replace(&mut *cleanup, Cleanup::Retrying)
        else {
            unreachable!("checked retained owner")
        };
        drop(cleanup);
        let clean = stop_confirmed(&mut *owner);
        *self.0.lock().unwrap() = if clean {
            Cleanup::Clear
        } else {
            Cleanup::Retained(owner)
        };
        clean
    }

    pub(crate) fn mark_unknown(&self) {
        *self.0.lock().unwrap() = Cleanup::Unknown;
    }

    pub(super) fn require_clean(&self) -> Result<(), Failure> {
        if self.pending() {
            Err(Failure::Cleanup)
        } else {
            Ok(())
        }
    }

    fn retain(&self, owner: Box<dyn Owner>) {
        *self.0.lock().unwrap() = Cleanup::Retained(owner);
    }

    fn finish_startup<T, O: Owner>(
        &self,
        result: Result<T, core::StartFailure<O>>,
    ) -> Result<Result<T, &'static str>, Failure> {
        match result {
            Err(failure) if failure.issue == "stopFailed" => {
                if let Some(owner) = failure.owner {
                    self.retain(owner);
                } else {
                    self.mark_unknown();
                }
                Err(Failure::Cleanup)
            }
            result => Ok(result.map_err(|failure| failure.issue)),
        }
    }
}

pub(super) struct Isolated {
    draft: State,
    reserved: HashSet<u16>,
    cursor: u16,
}

impl Isolated {
    pub(super) fn new(state: &State, cursor: u16) -> Self {
        let mut draft = state.clone();
        draft.port_bindings.clear();
        Self {
            draft,
            reserved: state
                .port_bindings
                .iter()
                .map(|binding| binding.port)
                .collect(),
            cursor,
        }
    }

    pub(super) fn temporary(state: &State) -> Self {
        let seed = Uuid::new_v4();
        let offset = u16::from_le_bytes([seed.as_bytes()[0], seed.as_bytes()[1]]) & 0x3fff;
        Self::new(state, FIRST_PORT + offset)
    }

    fn candidate_ports(&mut self, count: usize, excluded: &mut HashSet<u16>) -> Option<Vec<u16>> {
        let mut ports = Vec::with_capacity(count);
        for _ in 0..PORT_COUNT {
            let port = self.cursor;
            self.cursor = port.checked_add(1).unwrap_or(FIRST_PORT);
            if !self.reserved.contains(&port) && excluded.insert(port) {
                ports.push(port);
                if ports.len() == count {
                    return Some(ports);
                }
            }
        }
        None
    }

    pub(super) fn start<B: Backend>(
        &mut self,
        backend: &B,
        ids: &[&str],
        budget: &Budget<'_>,
        check: bool,
    ) -> Result<Started<B::Owned>, Failure> {
        let temporary = backend.temporary();
        temporary.require_clean()?;
        let mut excluded = HashSet::new();
        for _ in 0..PORT_ATTEMPTS {
            budget.check()?;
            let ports = self
                .candidate_ports(ids.len(), &mut excluded)
                .ok_or(Failure::Occupied)?;
            self.draft.port_bindings = ids
                .iter()
                .zip(&ports)
                .map(|(&id, &port)| Binding {
                    id: Uuid::new_v4().to_string(),
                    port,
                    label: String::new(),
                    description: None,
                    group: None,
                    node_id: Some(id.to_owned()),
                })
                .collect();
            let compiled = compiler::compile(&self.draft);
            budget.check()?;
            let plan = compiled.map_err(|_| Failure::Startup)?;
            let mut expected = ports.clone();
            expected.sort_unstable();
            if plan.ports != expected {
                return Err(Failure::Startup);
            }
            if check {
                let verdict =
                    temporary.finish_startup(backend.check(&plan.config, &budget.active))?;
                budget.check()?;
                match verdict {
                    Ok(()) => {}
                    // core::check reports invalid only for a conclusive config rejection.
                    Err("invalid") => return Ok(Started::Rejected),
                    Err(issue) => return Err(startup_fault(issue)),
                }
            }
            let launched = temporary.finish_startup(backend.launch(
                &plan.config,
                &plan.ports,
                &budget.active,
            ))?;
            match launched {
                // Consume every returned owner even if it arrived after cancellation.
                Ok(owner) => return Ok(Started::Ready(owner, ports)),
                Err(issue) => {
                    budget.check()?;
                    if issue != "occupied" {
                        return Err(startup_fault(issue));
                    }
                }
            }
        }
        Err(Failure::Occupied)
    }
}

pub(super) enum Started<O> {
    Ready(O, Vec<u16>),
    Rejected,
}

pub(super) fn supervised<O: Owner>(owner: &O, budget: &Budget<'_>) -> Result<(), Failure> {
    budget.check()?;
    if owner.alive() {
        Ok(())
    } else {
        Err(Failure::Supervision)
    }
}

pub(super) fn with_owner<T, O: Owner>(
    mut owner: O,
    temporary: &Temporary,
    budget: &Budget<'_>,
    fault: impl Fn(Failure) -> Fault,
    work: impl FnOnce(&O) -> Api<T>,
) -> Api<T> {
    let result = supervised(&owner, budget)
        .map_err(&fault)
        .and_then(|()| work(&owner));
    let was_alive = owner.alive();
    if !stop_confirmed(&mut owner) {
        temporary.retain(Box::new(owner));
        return Err(fault(Failure::Cleanup));
    }
    budget.check().map_err(&fault)?;
    if !was_alive {
        return Err(fault(Failure::Supervision));
    }
    result
}

fn stop_confirmed(owner: &mut dyn Owner) -> bool {
    // A dead process is insufficient proof: stop also removes its private directory.
    owner.stop().is_ok() && !owner.alive()
}

pub(super) fn with_lease<T, O: Owner>(
    owner: &O,
    budget: &Budget<'_>,
    work: impl FnOnce(&Cancel) -> Api<T>,
) -> Api<T> {
    let lease = budget.active.child();
    let fault = Failure::subscription;
    thread::scope(|scope| {
        let (done, wait) = mpsc::channel::<()>();
        let monitored_lease = &lease;
        let monitor = thread::Builder::new()
            .name("manager-subscription-lease".into())
            .spawn_scoped(scope, move || loop {
                if let Err(error) = supervised(owner, budget) {
                    monitored_lease.cancel();
                    return Err(error);
                }
                if wait.recv_timeout(SUPERVISION_POLL) != Err(mpsc::RecvTimeoutError::Timeout) {
                    return Ok(());
                }
            })
            .map_err(|_| fault(Failure::Startup))?;
        // The catalog joins its download workers before returning. Keep the lease
        // and its owner until then, even when the monitor has withdrawn permission.
        let result = supervised(owner, budget)
            .map_err(fault)
            .and_then(|()| work(&lease));
        drop(done);
        lease.cancel();
        monitor
            .join()
            .map_err(|_| fault(Failure::Startup))?
            .map_err(fault)?;
        result
    })
}

fn startup_fault(issue: &'static str) -> Failure {
    match issue {
        "coreChanged" | "invalidCore" => Failure::Core,
        _ => Failure::Startup,
    }
}
