use crate::model::Cancel;
use std::io;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

pub(super) const POLL: Duration = Duration::from_millis(25);

// A Windows DNS or TCP connect call can outlive caller cancellation.
// Hold the slot until that worker actually exits.
const MAX_WORKERS: usize = 16;
static WORKERS: AtomicUsize = AtomicUsize::new(0);

#[derive(Clone)]
pub(super) struct Deadline {
    pub(super) started: Instant,
    end: Instant,
    cancel: Cancel,
    port_io: Option<Arc<Mutex<()>>>,
}

impl Deadline {
    pub(super) fn new(timeout: Duration, cancel: &Cancel) -> Self {
        let started = Instant::now();
        Self {
            started,
            end: started + timeout,
            cancel: cancel.child(),
            port_io: None,
        }
    }

    pub(super) fn for_temporary_port(timeout: Duration, cancel: &Cancel) -> Self {
        Self {
            port_io: Some(Arc::new(Mutex::new(()))),
            ..Self::new(timeout, cancel)
        }
    }

    /// Keep the guard until the socket has closed. Check permission after taking
    /// the guard so a worker returning late from DNS cannot use a released port.
    pub(super) fn with_port_io<T>(&self, work: impl FnOnce() -> T) -> io::Result<T> {
        let _io = self
            .port_io
            .as_ref()
            .map(|io| io.lock().unwrap_or_else(PoisonError::into_inner));
        self.check()?;
        Ok(work())
    }

    pub(super) fn remaining(&self) -> io::Result<Duration> {
        if self.cancel.cancelled() {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        let duration = self.end.saturating_duration_since(Instant::now());
        if duration.is_zero() {
            return Err(io::ErrorKind::TimedOut.into());
        }
        Ok(duration)
    }

    pub(super) fn check(&self) -> io::Result<()> {
        self.remaining().map(|_| ())
    }

    pub(super) fn run<T: Send + 'static>(
        &self,
        work: impl FnOnce(&Self, &Cancel) -> T + Send + 'static,
    ) -> io::Result<T> {
        let slot = loop {
            let delay = self.remaining()?.min(POLL);
            if let Some(slot) = Slot::acquire() {
                break slot;
            }
            thread::sleep(delay);
        };
        self.check()?;
        let (send, receive) = mpsc::sync_channel(1);
        let worker = self.clone();
        thread::Builder::new()
            .name("manager-network".into())
            .spawn(move || {
                let _slot = slot;
                if worker.check().is_ok() {
                    let result = work(&worker, &worker.cancel);
                    let _ = send.send(result);
                }
            })?;

        let result = self.receive(&receive);
        if result.is_err() {
            self.cancel.cancel();
            if let Some(io) = &self.port_io {
                // Only bounded socket work holds this guard. In particular,
                // neither DNS nor catalog parsing can delay cancellation here.
                drop(io.lock().unwrap_or_else(PoisonError::into_inner));
            }
        }
        result
    }

    fn receive<T>(&self, results: &mpsc::Receiver<T>) -> io::Result<T> {
        loop {
            match results.recv_timeout(self.remaining()?.min(POLL)) {
                Ok(result) => {
                    self.check()?;
                    return Ok(result);
                }
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    self.check()?;
                    return Err(io::ErrorKind::BrokenPipe.into());
                }
            }
        }
    }
}

struct Slot;

impl Slot {
    fn acquire() -> Option<Self> {
        WORKERS
            .fetch_update(Ordering::AcqRel, Ordering::Relaxed, |used| {
                (used < MAX_WORKERS).then_some(used + 1)
            })
            .ok()?;
        Some(Self)
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        WORKERS.fetch_sub(1, Ordering::AcqRel);
    }
}
