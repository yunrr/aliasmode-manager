use super::{check_revision, request_str, Manager, Snapshot, INTERNAL, NOT_READY, STALE};
use crate::compiler::{self, Plan};
use crate::core::{self, Owned};
use crate::model::{Api, Cancel, Fault, Progress, TrustedCore};
use crate::ping;
use serde_json::{json, Value};
use std::path::Path;
use std::sync::Arc;

struct Owner {
    process: Owned,
    ports: Vec<u16>,
}

pub(super) struct Runtime {
    phase: &'static str,
    issue: Option<&'static str>,
    pub(super) tray_enabled: bool,
    tray_issue: Option<&'static str>,
    pub(super) cleanup_unknown: bool,
    manually_stopped: bool,
    owner: Option<Owner>,
    applied: Option<String>,
}

impl Default for Runtime {
    fn default() -> Self {
        Self {
            phase: "unconfigured",
            issue: None,
            tray_enabled: false,
            tray_issue: None,
            cleanup_unknown: false,
            manually_stopped: false,
            owner: None,
            applied: None,
        }
    }
}

impl Runtime {
    fn update(&mut self, phase: &'static str, issue: Option<&'static str>) {
        self.phase = phase;
        self.issue = issue;
    }

    fn report(&mut self, issue: &'static str) {
        self.update(if issue == "empty" { "idle" } else { "error" }, Some(issue));
    }

    fn observe(&mut self) {
        if let Some(owner) = &mut self.owner {
            if !owner.ports.is_empty() && !owner.process.alive() {
                owner.ports.clear();
                // Keep the handle until a stop confirms cleanup, even on natural exit.
                self.report("exited");
            }
        }
    }

    fn cleanup_pending(&self) -> bool {
        self.cleanup_unknown || self.issue == Some("stopFailed")
    }

    fn retain_failed_stop(&mut self, process: Option<Owned>) {
        if let Some(process) = process {
            self.owner = Some(Owner {
                process,
                ports: Vec::new(),
            });
        } else {
            self.cleanup_unknown = true;
        }
        self.report("stopFailed");
    }
}

#[derive(Clone, Copy)]
pub(super) struct Receipt {
    outcome: &'static str,
    issue: Option<&'static str>,
}

impl Receipt {
    pub(super) fn failed(issue: &'static str) -> Self {
        Self {
            outcome: "failed",
            issue: Some(safe_issue(issue)),
        }
    }

    fn success(outcome: &'static str) -> Self {
        Self {
            outcome,
            issue: None,
        }
    }

    pub(super) fn dto(self) -> Value {
        json!({"outcome": self.outcome, "issue": self.issue})
    }
}

impl Manager {
    pub(super) fn boot_runtime(&self, current: &Snapshot, cancel: &Cancel) {
        if current.preferences.close_to_tray && !cancel.cancelled() && !self.change_tray(true) {
            self.runtime.lock().unwrap().tray_issue = Some("tray");
        }
        if let Some(core) = &current.preferences.core {
            if !cancel.cancelled() {
                // Activation reports startup failures through standalone status.
                let _ = self.activate(current, core, cancel, false);
            }
        }
    }

    pub(super) fn status(&self, action_issue: Option<&'static str>) -> Value {
        let (snapshot, tray, phase, ports, applied, pending_without_plan, issue) = {
            let control = self.control.lock().unwrap();
            let mut runtime = self.runtime.lock().unwrap();
            runtime.observe();
            let ports = runtime
                .owner
                .as_ref()
                .map_or_else(Vec::new, |owner| owner.ports.clone());
            let normal_cleanup = runtime.cleanup_pending();
            let temporary_cleanup = self.temporary.pending();
            let phase = if (normal_cleanup || temporary_cleanup) && ports.is_empty() {
                "error"
            } else {
                runtime.phase
            };
            let issue = if temporary_cleanup {
                Some("stopFailed")
            } else {
                action_issue.or_else(|| {
                    if normal_cleanup {
                        Some("stopFailed")
                    } else if runtime.issue == Some("empty") {
                        runtime.tray_issue.or(runtime.issue)
                    } else {
                        runtime.issue.or(runtime.tray_issue)
                    }
                })
            };
            (
                Arc::clone(&control.snapshot),
                runtime.tray_enabled,
                phase,
                ports,
                runtime.applied.clone(),
                normal_cleanup || runtime.issue == Some("exited"),
                issue,
            )
        };
        let pending = applied.is_some_and(|fingerprint| {
            pending_without_plan
                || !compiler::compile(&snapshot.state)
                    .is_ok_and(|plan| plan.fingerprint == fingerprint)
        });
        json!({
            "configured": snapshot.preferences.core.is_some(),
            "closeToTray": tray,
            "startHidden": snapshot.preferences.start_hidden,
            "phase": phase,
            "ports": ports,
            "pendingChanges": pending,
            "issue": issue,
        })
    }

    pub(super) fn manage(
        &self,
        current: &Snapshot,
        request: &Value,
        cancel: &Cancel,
    ) -> Api<Value> {
        cancel.check()?;
        let action = request_str(request, "action")?;
        let configured = current.preferences.core.is_some();
        if self.cleanup_pending() && !matches!(action, "stop" | "setTray" | "setStartHidden") {
            return Ok(self.status(None));
        }
        let issue = match action {
            "stop" => {
                self.runtime.lock().unwrap().manually_stopped = true;
                self.stop_cores(configured);
                None
            }
            "forgetCore" => {
                if self.stop_owner(configured).is_ok() {
                    let mut next = current.preferences.clone();
                    next.core = None;
                    cancel.check()?;
                    if configured
                        && self
                            .commit(current, Arc::clone(&current.state), next, false)
                            .is_err()
                    {
                        self.runtime.lock().unwrap().report("storage");
                    } else {
                        let mut runtime = self.runtime.lock().unwrap();
                        runtime.applied = None;
                        runtime.update("unconfigured", None);
                    }
                }
                None
            }
            "setTray" => {
                let enabled = request["enabled"].as_bool().ok_or(INTERNAL)?;
                self.configure_tray(current, enabled, cancel)?
            }
            "setStartHidden" => {
                let enabled = request["enabled"].as_bool().ok_or(INTERNAL)?;
                if enabled == current.preferences.start_hidden {
                    None
                } else {
                    let mut next = current.preferences.clone();
                    next.start_hidden = enabled;
                    cancel.check()?;
                    self.commit(current, Arc::clone(&current.state), next, false)
                        .err()
                        .map(|_| "storage")
                }
            }
            "chooseCore" => {
                check_revision(&current.state, request)?;
                self.choose_core(current, cancel)?
            }
            "restart" => {
                check_revision(&current.state, request)?;
                let core = current.preferences.core.as_ref().ok_or(NOT_READY)?;
                if self.activate(current, core, cancel, false).is_ok() {
                    self.runtime.lock().unwrap().manually_stopped = false;
                }
                cancel.check()?;
                None
            }
            _ => return Err(Fault::new("INVALID_REQUEST", "validation")),
        };
        Ok(self.status(issue))
    }

    fn choose_core(&self, current: &Snapshot, cancel: &Cancel) -> Api<Option<&'static str>> {
        let selection = self.platform.choose_core(cancel);
        cancel.check()?;
        let Some(approved) = selection? else {
            return Ok(Some("cancelled"));
        };
        let pinned = core::pin(Path::new(&approved.path));
        cancel.check()?;
        let checked = match pinned {
            Ok(checked) if checked == approved => checked,
            Ok(_) | Err("coreChanged") => {
                self.runtime.lock().unwrap().report("coreChanged");
                return Ok(None);
            }
            Err(_) => {
                self.runtime.lock().unwrap().report("invalidCore");
                return Ok(None);
            }
        };
        let configured = current.preferences.core.is_some();
        if self.stop_owner(configured).is_err() {
            return Ok(None);
        }
        let mut next = current.preferences.clone();
        next.core = Some(checked.clone());
        cancel.check()?;
        if self
            .commit(current, Arc::clone(&current.state), next, false)
            .is_err()
        {
            self.runtime.lock().unwrap().report("storage");
            return Ok(None);
        }
        {
            let mut runtime = self.runtime.lock().unwrap();
            runtime.manually_stopped = false;
            runtime.update("idle", None);
        }
        // The approval may already be persisted if this window dies during I/O.
        // Its cancellation still fences startup and any late owner is drained.
        let result = self.activate(current, &checked, cancel, false);
        Ok((result == Err("cancelled")).then_some("cancelled"))
    }

    fn change_tray(&self, enabled: bool) -> bool {
        if !self.platform.set_tray(enabled) {
            return false;
        }
        self.runtime.lock().unwrap().tray_enabled = enabled;
        true
    }

    fn configure_tray(
        &self,
        current: &Snapshot,
        enabled: bool,
        cancel: &Cancel,
    ) -> Api<Option<&'static str>> {
        let prior = self.runtime.lock().unwrap().tray_enabled;
        if prior != enabled && !self.change_tray(enabled) {
            self.runtime.lock().unwrap().tray_issue = Some("tray");
            return Ok(Some("tray"));
        }
        let checked = cancel.check();
        let mut next = current.preferences.clone();
        next.close_to_tray = enabled;
        let saved = checked.and_then(|()| {
            if next != current.preferences {
                self.commit(current, Arc::clone(&current.state), next, false)?;
            }
            Ok(())
        });
        let issue = match saved {
            Ok(()) => None,
            Err(_) if prior != enabled && !self.change_tray(prior) => Some("tray"),
            Err(error) if error.code == "CANCELLED" => return Err(error),
            Err(_) => Some("storage"),
        };
        self.runtime.lock().unwrap().tray_issue = issue;
        Ok(issue)
    }

    pub(super) fn apply_binding(&self, revision: u64) -> Receipt {
        if self.lifetime.cancelled() {
            return Receipt::failed("cancelled");
        }
        let current = self.snapshot();
        if current.state.revision != revision {
            return Receipt::failed("busy");
        }
        let Some(core) = &current.preferences.core else {
            return Receipt::success("unconfigured");
        };
        {
            let mut runtime = self.runtime.lock().unwrap();
            runtime.observe();
            if runtime.cleanup_pending()
                || self.temporary.pending()
                || (runtime.manually_stopped && runtime.owner.is_some())
            {
                return Receipt::failed("stopFailed");
            }
            if runtime.manually_stopped {
                return Receipt::success("stopped");
            }
        }
        let result = self.activate(&current, core, &self.lifetime, true);
        match result {
            Err("stopFailed") => Receipt::failed("stopFailed"),
            _ if self.lifetime.cancelled() => Receipt::failed("cancelled"),
            Ok(()) => Receipt::success("applied"),
            Err(issue) => Receipt::failed(issue),
        }
    }

    fn activate(
        &self,
        current: &Snapshot,
        trusted: &TrustedCore,
        cancel: &Cancel,
        only_if_changed: bool,
    ) -> Result<(), &'static str> {
        ensure_active(cancel)?;
        if self.temporary.pending() {
            return Err("stopFailed");
        }
        let plan = match compiler::compile(&current.state) {
            Ok(plan) => plan,
            Err("empty") => {
                self.stop_owner(true)?;
                ensure_active(cancel)?;
                let mut runtime = self.runtime.lock().unwrap();
                runtime.applied = None;
                runtime.report("empty");
                return Ok(());
            }
            Err(issue) => return Err(self.report_runtime_issue(issue)),
        };
        ensure_active(cancel)?;
        let checked = core::pin(Path::new(&trusted.path));
        ensure_active(cancel)?;
        match checked {
            Ok(core) if core == *trusted => {}
            Ok(_) => return Err(self.report_runtime_issue("coreChanged")),
            Err(issue) => return Err(self.report_runtime_issue(issue)),
        }
        {
            let mut runtime = self.runtime.lock().unwrap();
            runtime.observe();
            if only_if_changed
                && runtime.applied.as_deref() == Some(plan.fingerprint.as_str())
                && runtime
                    .owner
                    .as_ref()
                    .is_some_and(|owner| !owner.ports.is_empty())
            {
                runtime.update("running", None);
                return Ok(());
            }
        }
        self.stop_owner(true)?;
        self.launch(trusted, plan, current.state.revision, cancel)
    }

    fn launch(
        &self,
        trusted: &TrustedCore,
        plan: Plan,
        revision: u64,
        cancel: &Cancel,
    ) -> Result<(), &'static str> {
        ensure_active(cancel)?;
        if self.snapshot().state.revision != revision {
            return Err(self.report_runtime_issue("busy"));
        }
        self.runtime.lock().unwrap().update("starting", None);
        let mut process = match core::launch_retaining(
            trusted,
            &self.normal_home,
            &plan.config,
            &plan.ports,
            cancel,
        ) {
            Ok(process) => process,
            Err(failure) if failure.issue == "stopFailed" => {
                self.runtime
                    .lock()
                    .unwrap()
                    .retain_failed_stop(failure.owner.map(|owner| *owner));
                return Err("stopFailed");
            }
            Err(failure) => {
                if cancel.cancelled() {
                    self.mark_stopped(true);
                    return Err("cancelled");
                }
                return Err(self.report_runtime_issue(failure.issue));
            }
        };
        let current = self.snapshot();
        let refusal = {
            let mut runtime = self.runtime.lock().unwrap();
            if cancel.cancelled() {
                "cancelled"
            } else if current.state.revision != revision {
                "busy"
            } else if !process.alive() {
                "exited"
            } else {
                runtime.owner = Some(Owner {
                    process,
                    ports: plan.ports,
                });
                runtime.applied = Some(plan.fingerprint);
                runtime.update("running", None);
                return Ok(());
            }
        };
        if process.stop().is_err() {
            self.runtime
                .lock()
                .unwrap()
                .retain_failed_stop(Some(process));
            return Err("stopFailed");
        }
        if refusal == "cancelled" {
            self.mark_stopped(true);
            return Err(refusal);
        }
        Err(self.report_runtime_issue(refusal))
    }

    pub(super) fn stop_cores(&self, configured: bool) -> bool {
        let temporary_stopped = self.temporary.retry_cleanup();
        let normal_stopped = self.stop_owner(configured).is_ok();
        if normal_stopped {
            self.mark_stopped(configured);
        }
        temporary_stopped && normal_stopped && !self.runtime.lock().unwrap().cleanup_unknown
    }

    fn stop_owner(&self, configured: bool) -> Result<(), &'static str> {
        let owner = {
            let mut runtime = self.runtime.lock().unwrap();
            let owner = runtime.owner.take();
            if owner.is_some() && !runtime.cleanup_pending() {
                runtime.update("stopped", None);
            }
            owner
        };
        if let Some(mut owner) = owner {
            if owner.process.stop().is_err() {
                self.runtime
                    .lock()
                    .unwrap()
                    .retain_failed_stop(Some(owner.process));
                return Err("stopFailed");
            }
            self.mark_stopped(configured);
        }
        Ok(())
    }

    fn mark_stopped(&self, configured: bool) {
        let mut runtime = self.runtime.lock().unwrap();
        if !runtime.cleanup_unknown {
            runtime.update(
                if configured {
                    "stopped"
                } else {
                    "unconfigured"
                },
                None,
            );
        }
    }

    pub(super) fn cleanup_pending(&self) -> bool {
        let mut runtime = self.runtime.lock().unwrap();
        runtime.observe();
        runtime.cleanup_pending() || self.temporary.pending()
    }

    fn report_runtime_issue(&self, issue: &'static str) -> &'static str {
        let issue = safe_issue(issue);
        self.runtime.lock().unwrap().report(issue);
        issue
    }

    pub(super) fn run_ping(
        &self,
        current: &Snapshot,
        request: &Value,
        cancel: &Cancel,
        progress: Option<&Progress>,
    ) -> Api<Value> {
        let denied = |code| Fault::retry(code, "ping");
        let trusted = current
            .preferences
            .core
            .as_ref()
            .ok_or_else(|| denied("NOT_READY"))?;
        if self.cleanup_pending() {
            return Err(denied("PING_FAILED"));
        }
        check_revision(&current.state, request).map_err(|error| {
            if error == STALE {
                denied("REVISION_CONFLICT")
            } else {
                error
            }
        })?;
        let mut cache = self.cache.lock().unwrap();
        let batch = ping::Runtime::new(trusted, &self.temporary_home, &self.temporary).prepare(
            &current.state,
            request,
            cancel,
            progress,
            &cache,
        )?;
        let ids = request["nodeIds"].as_array().ok_or(INTERNAL)?;
        let validated = batch
            .response
            .as_object()
            .filter(|batch| batch.len() == 1)
            .and_then(|batch| batch.get("results"))
            .and_then(Value::as_array)
            .is_some_and(|rows| {
                rows.len() == ids.len()
                    && rows
                        .iter()
                        .zip(ids)
                        .all(|(row, id)| valid_ping_row(row, id))
            });
        if !validated {
            return Err(INTERNAL);
        }
        batch.finish(cancel, &mut cache)
    }
}

fn valid_ping_row(row: &Value, id: &Value) -> bool {
    let Some(row) = row.as_object() else {
        return false;
    };
    if row.get("nodeId") != Some(id) {
        return false;
    }
    let time = |value: &Value| value.as_u64().filter(|ms| (1..=65_535).contains(ms));
    let Some(delay) = row.get("delayMs") else {
        return false;
    };
    match row.get("status").and_then(Value::as_str) {
        Some("ok") => time(delay).is_some_and(|delay| match row.get("totalMs") {
            Some(total) => row.len() == 4 && time(total).is_some_and(|total| total >= delay),
            None => row.len() == 3,
        }),
        Some("timeout" | "failed" | "unverified" | "unavailable") => {
            row.len() == 3 && delay.is_null()
        }
        _ => false,
    }
}

fn ensure_active(cancel: &Cancel) -> Result<(), &'static str> {
    if cancel.cancelled() {
        Err("cancelled")
    } else {
        Ok(())
    }
}

fn safe_issue(issue: &'static str) -> &'static str {
    match issue {
        "empty" | "invalid" | "notFixed" | "invalidCore" | "coreChanged" | "occupied"
        | "launchFailed" | "verifyFailed" | "stopFailed" | "exited" | "storage" | "tray"
        | "busy" | "cancelled" => issue,
        _ => "launchFailed",
    }
}
