use crate::catalog::{Change, Scheduler};
use crate::compiler;
use crate::model::{validate_request, Api, Cancel, Fault, Platform, Preferences, Progress, State};
use crate::{network, ping, store::Store};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

mod runtime;
mod subscriptions;
#[cfg(all(test, windows))]
mod tests;

use runtime::{Receipt, Runtime};

const NOT_READY: Fault = Fault::retry("NOT_READY", "standalone");
const BUSY: Fault = Fault::retry("BUSY", "standalone");
const STALE: Fault = Fault::retry("REVISION_CONFLICT", "validation");
const INTERNAL: Fault = Fault::new("INTERNAL_ERROR", "ipc");
const STOP_FAILED: Fault = Fault::retry("INTERNAL_ERROR", "standalone");
const PING_PRESETS: [&str; 2] = [
    "https://www.gstatic.com/generate_204",
    "https://cp.cloudflare.com/generate_204",
];

#[derive(Clone, Copy, PartialEq, Eq)]
enum Phase {
    Cold,
    Booting,
    Open,
    Stopping,
}

struct Snapshot {
    state: Arc<State>,
    preferences: Preferences,
}

struct Control {
    phase: Phase,
    snapshot: Arc<Snapshot>,
    active: Option<Cancel>,
    apply: Option<Apply>,
}

struct Apply {
    revision: u64,
    receipt: Option<Receipt>,
}

impl Control {
    fn occupied(&self) -> bool {
        self.active.is_some() || self.apply.as_ref().is_some_and(|job| job.receipt.is_none())
    }
}

/// Only an admitted operation can publish or change process ownership. Readers
/// obtain an immutable committed snapshot without joining that operation.
pub struct Manager {
    store: Store,
    platform: Arc<dyn Platform>,
    normal_home: PathBuf,
    temporary_home: PathBuf,
    control: Mutex<Control>,
    changed: Condvar,
    lifetime: Cancel,
    shutdown_gate: Mutex<()>,
    runtime: Mutex<Runtime>,
    scheduler: Mutex<Scheduler>,
    cache: Mutex<ping::Cache>,
    temporary: ping::Temporary,
    #[cfg(all(test, windows))]
    subscription_feed: Option<Box<subscriptions::TestFeed>>,
}

struct Operation<'a> {
    manager: &'a Manager,
    cancel: Cancel,
    boot_complete: bool,
}

impl Drop for Operation<'_> {
    fn drop(&mut self) {
        let mut control = self.manager.control.lock().unwrap();
        if control.phase == Phase::Booting {
            control.phase = if self.boot_complete {
                Phase::Open
            } else {
                Phase::Cold
            };
        }
        control.active = None;
        self.manager.changed.notify_all();
    }
}

struct ApplyCompletion {
    manager: Arc<Manager>,
    revision: u64,
    receipt: Receipt,
}

impl Drop for ApplyCompletion {
    fn drop(&mut self) {
        let mut control = self.manager.control.lock().unwrap();
        if let Some(job) = control
            .apply
            .as_mut()
            .filter(|job| job.revision == self.revision)
        {
            job.receipt = Some(self.receipt);
        }
        self.manager.changed.notify_all();
    }
}

impl Manager {
    pub fn open(root: &Path, platform: Arc<dyn Platform>) -> Api<Arc<Manager>> {
        let store = Store::open(root)?;
        let (state, preferences) = store.read()?;
        let root = core_profile_path(root)?;
        Ok(Arc::new(Self {
            store,
            platform,
            normal_home: root.join("normal-core"),
            temporary_home: root.join("temporary-core"),
            control: Mutex::new(Control {
                phase: Phase::Cold,
                snapshot: Arc::new(Snapshot {
                    state: Arc::new(state),
                    preferences,
                }),
                active: None,
                apply: None,
            }),
            changed: Condvar::new(),
            lifetime: Cancel::default(),
            shutdown_gate: Mutex::new(()),
            runtime: Mutex::new(Runtime::default()),
            scheduler: Mutex::new(Scheduler::default()),
            cache: Mutex::new(ping::Cache::default()),
            temporary: ping::Temporary::default(),
            #[cfg(all(test, windows))]
            subscription_feed: None,
        }))
    }

    pub fn boot(self: &Arc<Self>) -> Api<()> {
        let mut operation = {
            let mut control = self.control.lock().unwrap();
            while control.phase == Phase::Booting {
                control = self.changed.wait(control).unwrap();
            }
            if control.phase != Phase::Cold {
                return Ok(());
            }
            let cancel = self.lifetime.child();
            control.phase = Phase::Booting;
            control.active = Some(cancel.clone());
            Operation {
                manager: self,
                cancel,
                boot_complete: false,
            }
        };
        self.boot_runtime(&self.snapshot(), &operation.cancel);
        operation.boot_complete = true;
        Ok(())
    }

    pub fn call(
        self: &Arc<Self>,
        method: &str,
        request: Value,
        cancel: &Cancel,
        progress: Option<&Progress>,
    ) -> Api<Value> {
        validate_request(method, &request)?;
        if progress.is_some() && method != "pingNodes" {
            return Err(Fault::new("INVALID_REQUEST", "validation"));
        }
        cancel.check()?;
        match method {
            "getState" => return Ok(compiler::dto(&self.snapshot().state)),
            "getStandalone" => {
                self.check_open()?;
                return Ok(self.status(None));
            }
            "waitBindingApply" => return self.wait_binding_apply(revision(&request)?, cancel),
            _ => {}
        }

        let operation = self.acquire(cancel)?;
        let cancel = &operation.cancel;
        let current = self.snapshot();
        match method {
            "manageStandalone" => self.manage(&current, &request, cancel),
            "pingNodes" => self.run_ping(&current, &request, cancel, progress),
            "saveBinding"
            | "selectNode"
            | "deleteBinding"
            | "renameBindingGroup"
            | "setPingUrl"
            | "moveBinding"
            | "saveSubscription"
            | "deleteSubscription"
            | "updateSubscriptions"
            | "setSubscriptionRoute" => self.mutate(&current, method, &request, cancel),
            _ => Err(Fault::new("INVALID_REQUEST", "validation")),
        }
    }

    pub fn tick(self: &Arc<Self>) {
        let Ok(operation) = self.acquire(&self.lifetime) else {
            return;
        };
        let current = self.snapshot();
        if subscriptions::node_route(&current.state).is_some() {
            return;
        }
        let Some(id) = self.scheduler.lock().unwrap().due(&current.state) else {
            return;
        };
        let Some(source) = current.state.sources.iter().find(|source| source.id == id) else {
            return;
        };
        let request = json!({"id": id, "expectedRevision": current.state.revision});
        let result = self.mutate(&current, "updateSubscriptions", &request, &operation.cancel);
        let updated = result.is_ok_and(|value| {
            value["results"].as_array().is_some_and(|results| {
                results
                    .iter()
                    .any(|result| result["id"] == id && result["ok"] == true)
            })
        });
        if !updated && !operation.cancel.cancelled() {
            self.scheduler.lock().unwrap().defer(source);
        }
    }

    pub fn shutdown(self: &Arc<Self>) -> Api<()> {
        {
            let mut control = self.control.lock().unwrap();
            control.phase = Phase::Stopping;
            self.lifetime.cancel();
            if let Some(active) = &control.active {
                active.cancel();
            }
            self.changed.notify_all();
            while control.occupied() {
                control = self.changed.wait(control).unwrap();
            }
        }
        let _shutdown = self.shutdown_gate.lock().unwrap();
        let configured = self.snapshot().preferences.core.is_some();
        if !self.stop_cores(configured) {
            return Err(STOP_FAILED);
        }
        Ok(())
    }

    pub fn tray_enabled(self: &Arc<Self>) -> bool {
        self.runtime.lock().unwrap().tray_enabled
    }

    pub fn tray_preferences(&self) -> (bool, bool) {
        let snapshot = self.snapshot();
        (
            snapshot.preferences.close_to_tray,
            snapshot.preferences.start_hidden,
        )
    }

    fn check_open(&self) -> Api<()> {
        if self.control.lock().unwrap().phase != Phase::Open {
            return Err(NOT_READY);
        }
        Ok(())
    }

    fn acquire<'a>(&'a self, caller: &Cancel) -> Api<Operation<'a>> {
        let mut control = self.control.lock().unwrap();
        if control.phase != Phase::Open {
            return Err(NOT_READY);
        }
        if control.occupied() {
            return Err(BUSY);
        }
        let cancel = caller.child();
        cancel.check()?;
        control.active = Some(cancel.clone());
        Ok(Operation {
            manager: self,
            cancel,
            boot_complete: false,
        })
    }

    fn snapshot(&self) -> Arc<Snapshot> {
        Arc::clone(&self.control.lock().unwrap().snapshot)
    }

    fn mutate(
        self: &Arc<Self>,
        current: &Snapshot,
        method: &str,
        request: &Value,
        cancel: &Cancel,
    ) -> Api<Value> {
        check_revision(&current.state, request)?;
        if method == "setPingUrl" {
            let url = request_str(request, "url")?;
            if !PING_PRESETS.contains(&url) && network::validate_ping(url, cancel).is_err() {
                cancel.check()?;
                return Err(Fault::new("VALIDATION_FAILED", "validation"));
            }
        }
        let Change { state, results } = self.prepare_change(current, method, request, cancel)?;
        let changed = current.state.revision != state.revision;
        let apply = changed
            && matches!(method, "saveBinding" | "selectNode" | "deleteBinding")
            && listeners_changed(&current.state, &state);
        let deferred = apply && request["deferApply"] == true;
        let mut dto = compiler::dto(&state);
        if !dto.is_object() || (method == "updateSubscriptions") != results.is_some() {
            return Err(INTERNAL);
        }
        let revision = state.revision;
        subscriptions::check_cancel(method, cancel)?;
        if changed {
            self.commit(
                current,
                Arc::new(state),
                current.preferences.clone(),
                deferred,
            )?;
        }
        // The store admitted the atomic write. From this point only application
        // shutdown can cancel native application, and the reply still records the save.
        if apply {
            let receipt = if deferred {
                self.spawn_apply(revision);
                json!({"outcome": "pending", "issue": null})
            } else {
                self.apply_binding(revision).dto()
            };
            dto["bindingApply"] = receipt;
        }
        Ok(match results {
            Some(results) => json!({"state": dto, "results": results}),
            None => dto,
        })
    }

    fn commit(
        &self,
        previous: &Snapshot,
        state: Arc<State>,
        preferences: Preferences,
        deferred: bool,
    ) -> Api<()> {
        self.store
            .commit(previous.state.revision, &state, &preferences)?;
        let mut control = self.control.lock().unwrap();
        if deferred {
            control.apply = Some(Apply {
                revision: state.revision,
                receipt: None,
            });
        }
        control.snapshot = Arc::new(Snapshot { state, preferences });
        self.changed.notify_all();
        Ok(())
    }

    fn spawn_apply(self: &Arc<Self>, revision: u64) {
        // A pending record keeps the write gate occupied even if the worker starts
        // after the initiating command has returned. Drop settles spawn failure too.
        let completion = ApplyCompletion {
            manager: Arc::clone(self),
            revision,
            receipt: Receipt::failed("launchFailed"),
        };
        let _ = std::thread::Builder::new()
            .name("manager-binding-apply".into())
            .spawn(move || {
                let mut completion = completion;
                completion.receipt = completion.manager.apply_binding(revision);
            });
    }

    fn wait_binding_apply(&self, revision: u64, cancel: &Cancel) -> Api<Value> {
        let mut control = self.control.lock().unwrap();
        if control.phase != Phase::Open {
            return Err(NOT_READY);
        }
        loop {
            cancel.check()?;
            if control.snapshot.state.revision != revision {
                return Err(STALE);
            }
            let job = control
                .apply
                .as_ref()
                .filter(|job| job.revision == revision)
                .ok_or_else(|| Fault::new("NOT_FOUND", "standalone"))?;
            if let Some(receipt) = job.receipt {
                return Ok(receipt.dto());
            }
            (control, _) = self
                .changed
                .wait_timeout(control, Duration::from_millis(25))
                .unwrap();
        }
    }
}

fn core_profile_path(root: &Path) -> Api<PathBuf> {
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let failure = || Fault::retry("STORAGE_READ_FAILED", "storage");
        let absolute = std::path::absolute(root).map_err(|_| failure())?;
        let mut parts = absolute.components();
        let Some(Component::Prefix(prefix)) = parts.next() else {
            return Err(failure());
        };
        let (Prefix::Disk(drive) | Prefix::VerbatimDisk(drive)) = prefix.kind() else {
            return Err(failure());
        };
        if parts.next() != Some(Component::RootDir) {
            return Err(failure());
        }
        let mut path = PathBuf::from(format!("{}:\\", char::from(drive)));
        path.extend(parts.map(|part| part.as_os_str()));
        Ok(path)
    }
    #[cfg(not(windows))]
    std::path::absolute(root).map_err(|_| Fault::retry("STORAGE_READ_FAILED", "storage"))
}

fn request_str<'a>(request: &'a Value, key: &str) -> Api<&'a str> {
    request[key]
        .as_str()
        .ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))
}

fn revision(request: &Value) -> Api<u64> {
    request["expectedRevision"]
        .as_u64()
        .ok_or_else(|| Fault::new("INVALID_REQUEST", "validation"))
}

fn check_revision(state: &State, request: &Value) -> Api<()> {
    if revision(request)? != state.revision {
        return Err(STALE);
    }
    Ok(())
}

fn listeners_changed(before: &State, after: &State) -> bool {
    fn bound(state: &State) -> impl Iterator<Item = (&str, (u16, &str))> {
        state.port_bindings.iter().filter_map(|binding| {
            binding
                .node_id
                .as_deref()
                .map(|node| (binding.id.as_str(), (binding.port, node)))
        })
    }
    let before: HashMap<_, _> = bound(before).collect();
    before.len() != bound(after).count()
        || bound(after).any(|(id, listener)| before.get(id) != Some(&listener))
}
