use crate::model::{Source, State};
use chrono::{DateTime, Utc};
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;

const MINUTE_MS: i64 = 60_000;
const RETRY_MS: i64 = 5 * MINUTE_MS;

#[derive(Default)]
pub struct Scheduler {
    retries: Mutex<HashMap<String, Retry>>,
}

struct Retry {
    last_read_at: String,
    eligible_at: i64,
}

impl Scheduler {
    pub fn due(&self, state: &State) -> Option<String> {
        self.due_at(state, Utc::now().timestamp_millis())
    }

    pub fn defer(&mut self, source: &Source) {
        self.defer_at(source, Utc::now().timestamp_millis());
    }

    pub(super) fn due_at(&self, state: &State, now: i64) -> Option<String> {
        let mut retries = self
            .retries
            .lock()
            .expect("subscription scheduler lock poisoned");
        let mut enabled = HashSet::with_capacity(state.sources.len());
        let mut earliest = None;
        for source in &state.sources {
            let Some(minutes) = source.auto_update_minutes.filter(|minutes| *minutes != 0) else {
                continue;
            };
            enabled.insert(source.id.as_str());
            let Some(read_at) = read_time(&source.last_read_at) else {
                continue;
            };
            let mut eligible = read_at + i64::from(minutes) * MINUTE_MS;
            if let Some(retry) = retries.get(&source.id) {
                if retry.last_read_at == source.last_read_at {
                    // Retain the effective due time after backoff expires to avoid starving peers.
                    eligible = eligible.max(retry.eligible_at);
                } else {
                    retries.remove(&source.id);
                }
            }
            if eligible <= now && earliest.is_none_or(|(time, _)| eligible < time) {
                earliest = Some((eligible, &source.id));
            }
        }
        retries.retain(|id, _| enabled.contains(id.as_str()));
        earliest.map(|(_, id)| id.clone())
    }

    pub(super) fn defer_at(&mut self, source: &Source, now: i64) {
        self.retries
            .get_mut()
            .expect("subscription scheduler lock poisoned")
            .insert(
                source.id.clone(),
                Retry {
                    last_read_at: source.last_read_at.clone(),
                    eligible_at: now + RETRY_MS,
                },
            );
    }
}

fn read_time(text: &str) -> Option<i64> {
    // The legacy date schema permits minute precision as well as seconds.
    let parsed = if matches!(text.as_bytes().get(16), Some(b'Z' | b'+' | b'-')) {
        DateTime::parse_from_rfc3339(&format!("{}:00{}", &text[..16], &text[16..]))
    } else {
        DateTime::parse_from_rfc3339(text)
    };
    parsed.ok().map(|date| date.timestamp_millis())
}
