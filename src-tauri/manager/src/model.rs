use serde::ser::{Error, SerializeStruct};
use serde::{Serialize, Serializer};
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;

mod request;
mod rules;
mod state;

pub use request::validate_request;
pub use rules::{safe_description, safe_text, valid_ping_url, valid_subscription_url};
pub use state::{
    validate_preferences, validate_state, Binding, Node, Preferences, Source, State, TrustedCore,
};

pub const MAX_SOURCES: usize = 100;
pub const MAX_NODES_PER_SOURCE: usize = 5_000;
pub const MAX_NODES: usize = 50_000;
pub const MAX_BINDINGS: usize = 512;
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

#[derive(Clone, Default)]
pub struct Payload {
    pub proxies: Vec<Value>,
    pub groups: Vec<Value>,
    pub skipped_count: Option<usize>,
    pub usage: Option<Value>,
}

#[derive(Copy, Clone, Debug, PartialEq)]
pub struct Fault {
    pub code: &'static str,
    pub stage: &'static str,
    pub retryable: bool,
}

impl Fault {
    pub const fn new(code: &'static str, stage: &'static str) -> Self {
        Self {
            code,
            stage,
            retryable: false,
        }
    }

    pub const fn retry(code: &'static str, stage: &'static str) -> Self {
        Self {
            code,
            stage,
            retryable: true,
        }
    }
}

impl Serialize for Fault {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        // Keep internal strings outside the wire contract even when constructed directly.
        let public_code = matches!(
            self.code,
            "INVALID_REQUEST"
                | "VALIDATION_FAILED"
                | "INTERNAL_ERROR"
                | "NOT_READY"
                | "NOT_FOUND"
                | "REVISION_CONFLICT"
                | "BUSY"
                | "STORAGE_ENCRYPTION_UNAVAILABLE"
                | "STORAGE_READ_FAILED"
                | "STORAGE_DECRYPT_FAILED"
                | "STORAGE_CORRUPT"
                | "STORAGE_WRITE_FAILED"
                | "PORT_CONFLICT"
                | "PORT_DUPLICATE"
                | "GROUP_DUPLICATE"
                | "NODE_NAME_AMBIGUOUS"
                | "CORE_SEMANTICS_UNVERIFIED"
                | "APPROVAL_UNAVAILABLE"
                | "CANCELLED"
                | "SUBSCRIPTION_URL"
                | "SUBSCRIPTION_FETCH"
                | "SUBSCRIPTION_FORMAT"
                | "SUBSCRIPTION_LIMIT"
                | "SUBSCRIPTION_EMPTY"
                | "SUBSCRIPTION_HTML"
                | "SUBSCRIPTION_PROVIDER"
                | "SUBSCRIPTION_PARTIAL"
                | "SUBSCRIPTION_AUTH"
                | "SUBSCRIPTION_PROXY"
                | "SUBSCRIPTION_NODE"
                | "SOURCE_IN_USE"
                | "PING_FAILED"
        );
        let public_stage = matches!(
            self.stage,
            "validation" | "storage" | "compile" | "standalone" | "subscription" | "ping" | "ipc"
        );
        if !public_code || !public_stage {
            return Err(S::Error::custom("fault outside the public contract"));
        }
        let mut fault = serializer.serialize_struct("Fault", 3)?;
        fault.serialize_field("code", self.code)?;
        fault.serialize_field("stage", self.stage)?;
        fault.serialize_field("retryable", &self.retryable)?;
        fault.end()
    }
}

pub type Api<T> = Result<T, Fault>;

#[derive(Clone, Default)]
pub struct Cancel(Arc<CancelState>);

#[derive(Default)]
struct CancelState {
    cancelled: AtomicBool,
    parent: Option<Cancel>,
}

impl Cancel {
    pub fn cancel(&self) {
        self.0.cancelled.store(true, Ordering::Release);
    }

    pub fn cancelled(&self) -> bool {
        let mut current = Some(self);
        while let Some(cancel) = current {
            if cancel.0.cancelled.load(Ordering::Acquire) {
                return true;
            }
            current = cancel.0.parent.as_ref();
        }
        false
    }

    pub fn check(&self) -> Api<()> {
        if self.cancelled() {
            return Err(Fault::new("CANCELLED", "ipc"));
        }
        Ok(())
    }

    pub fn child(&self) -> Self {
        Self(Arc::new(CancelState {
            cancelled: AtomicBool::new(false),
            parent: Some(self.clone()),
        }))
    }
}

pub trait Platform: Send + Sync {
    fn choose_core(&self, cancel: &Cancel) -> Api<Option<TrustedCore>>;
    fn confirm_subscription_node(&self, cancel: &Cancel) -> Api<bool>;
    fn set_tray(&self, enabled: bool) -> bool;
}

pub type Progress = dyn Fn(Value) + Send + Sync;

#[cfg(test)]
mod tests;
