use super::*;
use crate::model::{Binding, Node, Source};
use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicUsize};
use std::sync::{Arc, Mutex};

fn id(kind: u8, index: u16) -> String {
    format!("0000000{kind}-0000-4000-8000-{index:012x}")
}

fn fixture(count: u16) -> State {
    let source = Source {
        id: id(1, 1),
        subscription_name: "Synthetic catalog".into(),
        url: "https://source.example.invalid/sub".into(),
        last_read_at: "2027-01-01T00:00:00Z".into(),
        groups: Vec::new(),
        skipped_count: None,
        usage: None,
        auto_update_minutes: None,
    };
    let nodes: Vec<_> = (1..=count).map(|index| {
        let name = format!("Fixture {index}");
        Node {
            id: id(2, index),
            source_id: source.id.clone(),
            raw_mapping: json!({"name": name, "type": "socks5", "server": "proxy.example.invalid", "port": 443}),
            name,
            source_status: "present".into(),
        }
    }).collect();
    State {
        revision: 7,
        port_bindings: vec![Binding {
            id: id(3, 1),
            port: u16::MAX,
            label: "Reserved port".into(),
            description: None,
            group: None,
            node_id: Some(nodes[0].id.clone()),
        }],
        nodes,
        sources: vec![source],
        ..State::default()
    }
}

fn request(state: &State, ids: impl IntoIterator<Item = u16>) -> Value {
    json!({"expectedRevision": state.revision, "nodeIds": ids.into_iter().map(|n| id(2, n)).collect::<Vec<_>>()})
}

fn numeric_id(id: &str) -> u16 {
    u16::from_str_radix(id.rsplit_once('-').unwrap().1, 16).unwrap()
}

fn mapping(config: &str) -> HashMap<u16, u16> {
    let config: Value = serde_json::from_str(config).unwrap();
    assert_eq!(config["rules"], json!(["MATCH,REJECT"]));
    assert_eq!(config["dns"]["enable"], false);
    config["listeners"]
        .as_array()
        .unwrap()
        .iter()
        .map(|listener| {
            assert_eq!(listener["listen"], "127.0.0.1");
            assert_eq!(listener["type"], "mixed");
            assert_eq!(listener["udp"], false);
            let port = listener["port"].as_u64().unwrap() as u16;
            assert_ne!(port, u16::MAX);
            (port, numeric_id(listener["proxy"].as_str().unwrap()))
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
enum Event {
    Resolve(String),
    Check(usize),
    Launch(usize),
    Stop,
}

type ProbeWork<'a> = dyn Fn(u16, &Cancel) -> Result<(u16, u16), &'static str> + Sync + 'a;

#[derive(Default)]
struct Fake<'a> {
    temporary: Temporary,
    check_fault: Option<&'static str>,
    events: Arc<Mutex<Vec<Event>>>,
    ports: Mutex<HashMap<u16, u16>>,
    candidates: Mutex<Vec<Vec<u16>>>,
    alive: Arc<AtomicBool>,
    calls: AtomicUsize,
    launches: AtomicUsize,
    launch_faults: Mutex<VecDeque<&'static str>>,
    reject_node: Option<u16>,
    fail_cleanup_on: Option<usize>,
    cleanup_failures: usize,
    stop_leaves_alive: bool,
    cancel_on_launch: Option<&'a Cancel>,
    resolve_fault: Option<Fault>,
    probe_work: Option<&'a ProbeWork<'a>>,
}

struct FakeOwner {
    alive: Arc<AtomicBool>,
    events: Arc<Mutex<Vec<Event>>>,
    cleanup_failures: usize,
    stop_leaves_alive: bool,
}

impl Owner for FakeOwner {
    fn alive(&self) -> bool {
        self.alive.load(Ordering::Acquire)
    }

    fn stop(&mut self) -> Result<(), &'static str> {
        self.events.lock().unwrap().push(Event::Stop);
        if !self.stop_leaves_alive {
            self.alive.store(false, Ordering::Release);
        }
        if self.cleanup_failures != 0 {
            self.cleanup_failures -= 1;
            Err("stopFailed")
        } else {
            Ok(())
        }
    }
}

impl Backend for Fake<'_> {
    type Owned = FakeOwner;
    type Target = ();

    fn temporary(&self) -> &Temporary {
        &self.temporary
    }

    fn resolve(&self, url: &str, cancel: &Cancel) -> Api<()> {
        assert!(!cancel.cancelled());
        self.events
            .lock()
            .unwrap()
            .push(Event::Resolve(url.to_owned()));
        self.resolve_fault.map_or(Ok(()), Err)
    }

    fn check(&self, config: &str, cancel: &Cancel) -> Result<(), core::StartFailure<Self::Owned>> {
        assert!(!self.alive.load(Ordering::Acquire));
        if cancel.cancelled() {
            return Err("launchFailed".into());
        }
        let ports = mapping(config);
        self.events.lock().unwrap().push(Event::Check(ports.len()));
        if let Some(fault) = self.check_fault {
            return Err(fault.into());
        }
        if self
            .reject_node
            .is_some_and(|id| ports.values().any(|&value| value == id))
        {
            return Err("invalid".into());
        }
        Ok(())
    }

    fn launch(
        &self,
        config: &str,
        ports: &[u16],
        cancel: &Cancel,
    ) -> Result<FakeOwner, core::StartFailure<Self::Owned>> {
        assert!(!self.alive.load(Ordering::Acquire));
        if cancel.cancelled() {
            return Err("launchFailed".into());
        }
        let actual = mapping(config);
        assert_eq!(actual.len(), ports.len());
        assert!(ports.iter().all(|port| actual.contains_key(port)));
        self.candidates.lock().unwrap().push(ports.to_vec());
        self.events.lock().unwrap().push(Event::Launch(ports.len()));
        if let Some(fault) = self.launch_faults.lock().unwrap().pop_front() {
            return Err(fault.into());
        }
        *self.ports.lock().unwrap() = actual;
        self.alive.store(true, Ordering::Release);
        if let Some(cancel) = self.cancel_on_launch {
            cancel.cancel();
        }
        let launch = self.launches.fetch_add(1, Ordering::Relaxed) + 1;
        Ok(FakeOwner {
            alive: self.alive.clone(),
            events: self.events.clone(),
            cleanup_failures: if self.fail_cleanup_on == Some(launch) {
                self.cleanup_failures.max(1)
            } else {
                0
            },
            stop_leaves_alive: self.stop_leaves_alive,
        })
    }

    fn probe(&self, _target: &(), port: u16, cancel: &Cancel) -> Result<(u16, u16), &'static str> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        let node = self.ports.lock().unwrap()[&port];
        self.probe_work
            .map_or_else(|| Ok((node, node + 1)), |work| work(node, cancel))
    }
}

impl Fake<'_> {
    fn run(
        &self,
        state: &State,
        ids: impl IntoIterator<Item = u16>,
        cache: &mut Cache,
    ) -> Api<Value> {
        run_with(
            state,
            &request(state, ids),
            &Cancel::default(),
            None,
            cache,
            self,
            TOTAL_BUDGET,
        )
    }
}

fn wait_until(cancel: &Cancel, ready: impl Fn() -> bool) -> bool {
    while !ready() {
        if cancel.cancelled() {
            return false;
        }
        thread::sleep(Duration::from_millis(1));
    }
    true
}

#[test]
fn one_target_two_chunks_eight_workers_and_completion_order_progress() {
    let state = fixture(65);
    let in_flight = AtomicUsize::new(0);
    let peak = AtomicUsize::new(0);
    let released_first = Arc::new(AtomicBool::new(false));
    let reached_eight = AtomicBool::new(false);
    let work = |node: u16, cancel: &Cancel| {
        let running = in_flight.fetch_add(1, Ordering::AcqRel) + 1;
        peak.fetch_max(running, Ordering::AcqRel);
        if running == 8 {
            reached_eight.store(true, Ordering::Release);
        }
        let ready = wait_until(cancel, || {
            reached_eight.load(Ordering::Acquire)
                && (node != 1 || released_first.load(Ordering::Acquire))
        });
        in_flight.fetch_sub(1, Ordering::AcqRel);
        ready.then_some((node, node + 1)).ok_or("failed")
    };
    let fake = Fake {
        probe_work: Some(&work),
        ..Fake::default()
    };
    let seen = Arc::new(Mutex::new(Vec::new()));
    let progress = {
        let seen = seen.clone();
        let released_first = released_first.clone();
        move |row: Value| {
            seen.lock()
                .unwrap()
                .push(numeric_id(row["nodeId"].as_str().unwrap()));
            released_first.store(true, Ordering::Release);
        }
    };
    let mut cache = Cache::default();
    let result = run_with(
        &state,
        &request(&state, 1..=65),
        &Cancel::default(),
        Some(&progress),
        &mut cache,
        &fake,
        Duration::from_secs(5),
    )
    .unwrap();
    let seen = seen.lock().unwrap();
    assert_eq!(peak.load(Ordering::Acquire), 8);
    assert_eq!(seen.len(), 65);
    assert_ne!(seen[0], 1);
    assert_eq!(seen[64], 65);
    assert_eq!(
        result["results"],
        json!((1..=65)
            .map(|i| json!({
                "nodeId": id(2, i), "status": "ok", "delayMs": i, "totalMs": i + 1,
            }))
            .collect::<Vec<_>>())
    );
    assert_eq!(
        *fake.events.lock().unwrap(),
        [
            Event::Resolve(network::DEFAULT_PING_URL.into()),
            Event::Check(64),
            Event::Launch(64),
            Event::Stop,
            Event::Check(1),
            Event::Launch(1),
            Event::Stop,
        ]
    );
    assert_eq!(cache.samples.len(), 65);
}

#[test]
fn only_rejected_config_is_split_and_every_successful_child_is_cleaned_before_its_sibling() {
    let state = fixture(4);
    let fake = Fake {
        reject_node: Some(2),
        ..Fake::default()
    };
    let result = fake.run(&state, 1..=4, &mut Cache::default()).unwrap();
    let rows = result["results"].as_array().unwrap();
    assert_eq!(
        rows[1],
        json!({"nodeId": id(2, 2), "status": "failed", "delayMs": null})
    );
    assert!(rows
        .iter()
        .enumerate()
        .all(|(i, row)| i == 1 || row["status"] == "ok"));
    assert_eq!(
        *fake.events.lock().unwrap(),
        [
            Event::Resolve(network::DEFAULT_PING_URL.into()),
            Event::Check(4),
            Event::Check(2),
            Event::Check(1),
            Event::Launch(1),
            Event::Stop,
            Event::Check(1),
            Event::Check(2),
            Event::Launch(2),
            Event::Stop,
        ]
    );
    let fake = Fake {
        launch_faults: Mutex::new(["verifyFailed"].into()),
        ..Fake::default()
    };
    assert_eq!(
        fake.run(&state, 1..=4, &mut Cache::default()),
        Err(Failure::Startup.ping())
    );
    assert_eq!(fake.candidates.lock().unwrap().len(), 1);
    assert_eq!(fake.calls.load(Ordering::Relaxed), 0);
}

#[test]
fn occupancy_tries_three_distinct_exact_plans_and_never_uses_a_reserved_port() {
    let state = fixture(2);
    let fake = Fake {
        launch_faults: Mutex::new(["occupied"; 3].into()),
        ..Fake::default()
    };
    let cancel = Cancel::default();
    let budget = Budget {
        caller: &cancel,
        active: cancel.child(),
        end: Instant::now() + TOTAL_BUDGET,
    };
    let mut isolated = Isolated::new(&state, u16::MAX);
    let selection = [&*state.nodes[0].id, &*state.nodes[1].id];
    assert!(matches!(
        isolated.start(&fake, &selection, &budget, true),
        Err(Failure::Occupied)
    ));
    assert_eq!(
        *fake.candidates.lock().unwrap(),
        [vec![49152, 49153], vec![49154, 49155], vec![49156, 49157]]
    );
}

#[test]
fn prefers_no_probe_for_unavailable_unverified_or_unresolved_target() {
    let mut state = fixture(2);
    state.nodes[0].source_status = "missing".into();
    state.nodes[1].raw_mapping["type"] = json!("unsupported");
    let fake = Fake::default();
    let result = fake.run(&state, [3, 1, 2], &mut Cache::default()).unwrap();
    assert_eq!(
        result,
        json!({"results": [
            {"nodeId": id(2, 3), "status": "unavailable", "delayMs": null},
            {"nodeId": id(2, 1), "status": "unavailable", "delayMs": null},
            {"nodeId": id(2, 2), "status": "unverified", "delayMs": null},
        ]})
    );
    assert!(fake.events.lock().unwrap().is_empty());
    let fake = Fake {
        resolve_fault: Some(Failure::Startup.ping()),
        ..Fake::default()
    };
    assert_eq!(
        fake.run(&fixture(2), [1, 2], &mut Cache::default()),
        Err(Failure::Startup.ping())
    );
    assert_eq!(
        *fake.events.lock().unwrap(),
        [Event::Resolve(network::DEFAULT_PING_URL.into())]
    );
}

#[test]
fn cache_expires_scopes_refresh_and_target_version_and_single_bypasses_older_success() {
    let mut state = fixture(2);
    let mut cache = Cache::default();
    let fake = Fake::default();
    let result = fake.run(&state, [1, 2], &mut cache).unwrap();
    assert_eq!(fake.run(&state, [1, 2], &mut cache).unwrap(), result);
    assert_eq!(fake.calls.load(Ordering::Relaxed), 2);
    let sample = &cache.samples[&id(2, 1)];
    let expires = sample.sample.measured + CACHE_TTL;
    let source = &state.sources[0];
    assert!(sample.matches(
        &source.id,
        &source.last_read_at,
        expires - Duration::from_millis(1)
    ));
    assert!(!sample.matches(&source.id, &source.last_read_at, expires));
    state.sources[0].last_read_at = "2027-01-01T00:01:00Z".into();
    fake.run(&state, [1, 2], &mut cache).unwrap();
    assert_eq!(fake.calls.load(Ordering::Relaxed), 4);
    state.ping_target_id = Some(id(4, 1));
    fake.run(&state, [1, 2], &mut cache).unwrap();
    assert_eq!(fake.calls.load(Ordering::Relaxed), 6);
    state.ping_url = Some("https://ping.example.com/ready".into());
    fake.run(&state, [1, 2], &mut cache).unwrap();
    assert_eq!(fake.calls.load(Ordering::Relaxed), 8);
    let timeout = |_, _: &Cancel| Err("timeout");
    let single = Fake {
        probe_work: Some(&timeout),
        ..Fake::default()
    };
    assert_eq!(
        single.run(&state, [1], &mut cache).unwrap()["results"][0]["status"],
        "timeout"
    );
    assert_eq!(single.calls.load(Ordering::Relaxed), 1);
    assert!(!cache.samples.contains_key(&id(2, 1)));
    fake.run(&state, [1, 2], &mut cache).unwrap();
    assert_eq!(fake.calls.load(Ordering::Relaxed), 9);
}

#[test]
fn late_cancelled_launch_is_stopped_without_probe_or_progress() {
    let state = fixture(2);
    let cancel = Cancel::default();
    let fake = Fake {
        cancel_on_launch: Some(&cancel),
        ..Fake::default()
    };
    let progress = Arc::new(AtomicUsize::new(0));
    let observed = progress.clone();
    let result = run_with(
        &state,
        &request(&state, [1, 2]),
        &cancel,
        Some(&move |_| {
            observed.fetch_add(1, Ordering::Relaxed);
        }),
        &mut Cache::default(),
        &fake,
        TOTAL_BUDGET,
    );
    assert_eq!(result, Err(Failure::Cancelled.ping()));
    assert_eq!(progress.load(Ordering::Relaxed), 0);
    assert_eq!(fake.calls.load(Ordering::Relaxed), 0);
    assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
    assert!(!fake.alive.load(Ordering::Acquire));
}

#[test]
fn supervision_loss_cancels_in_flight_probes_and_drops_late_replies() {
    let state = fixture(2);
    let alive = Arc::new(AtomicBool::new(false));
    let work = |_, cancel: &Cancel| {
        alive.store(false, Ordering::Release);
        assert!(!wait_until(cancel, || false));
        Ok((1, 2))
    };
    let fake = Fake {
        alive: alive.clone(),
        probe_work: Some(&work),
        ..Fake::default()
    };
    let progress = Arc::new(AtomicUsize::new(0));
    let observed = progress.clone();
    let result = run_with(
        &state,
        &request(&state, [1, 2]),
        &Cancel::default(),
        Some(&move |_| {
            observed.fetch_add(1, Ordering::Relaxed);
        }),
        &mut Cache::default(),
        &fake,
        Duration::from_secs(5),
    );
    assert_eq!(result, Err(Failure::Supervision.ping()));
    assert!(fake.calls.load(Ordering::Relaxed) > 0);
    assert_eq!(progress.load(Ordering::Relaxed), 0);
    assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
}

#[test]
fn deadline_cancels_running_probes_and_never_starts_the_next_chunk() {
    let state = fixture(65);
    let work = |_, cancel: &Cancel| {
        assert!(!wait_until(cancel, || false));
        Ok((1, 2))
    };
    let fake = Fake {
        probe_work: Some(&work),
        ..Fake::default()
    };
    let progress = Arc::new(AtomicUsize::new(0));
    let observed = progress.clone();
    let mut cache = Cache::default();
    let result = run_with(
        &state,
        &request(&state, 1..=65),
        &Cancel::default(),
        Some(&move |_| {
            observed.fetch_add(1, Ordering::Relaxed);
        }),
        &mut cache,
        &fake,
        Duration::from_millis(500),
    );
    assert_eq!(result, Err(Failure::Deadline.ping()));
    assert_eq!(fake.launches.load(Ordering::Relaxed), 1);
    assert!((1..=8).contains(&fake.calls.load(Ordering::Relaxed)));
    assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
    assert_eq!(progress.load(Ordering::Relaxed), 0);
    assert!(cache.samples.is_empty());
}

#[test]
fn cleanup_failure_rejects_every_provisional_result_and_cache_update() {
    let state = fixture(65);
    for (fail_cleanup_on, stop_leaves_alive) in [(Some(2), false), (None, true)] {
        let fake = Fake {
            fail_cleanup_on,
            stop_leaves_alive,
            ..Fake::default()
        };
        let progress = Arc::new(AtomicUsize::new(0));
        let observed = progress.clone();
        let mut cache = Cache::default();
        let result = run_with(
            &state,
            &request(&state, 1..=65),
            &Cancel::default(),
            Some(&move |_| {
                observed.fetch_add(1, Ordering::Relaxed);
            }),
            &mut cache,
            &fake,
            TOTAL_BUDGET,
        );
        assert_eq!(result, Err(Failure::Cleanup.ping()));
        assert_eq!(
            progress.load(Ordering::Relaxed),
            if stop_leaves_alive { 64 } else { 65 }
        );
        assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
        assert!(cache.samples.is_empty());
    }
}

#[test]
fn unconfirmed_cleanup_blocks_the_other_temporary_operation() {
    let state = fixture(1);
    let fake = Fake {
        fail_cleanup_on: Some(1),
        cleanup_failures: 2,
        ..Fake::default()
    };
    let cancel = Cancel::default();
    let mut cache = Cache::default();
    assert_eq!(
        fake.run(&state, [1], &mut cache),
        Err(Failure::Cleanup.ping())
    );
    assert!(cache.samples.is_empty());
    assert!(fake.temporary.pending());
    let result = with_node_using(
        &state,
        &state.nodes[0].id,
        &cancel,
        &fake,
        SUBSCRIPTION_BUDGET,
        |_, _| Ok(12),
    );
    assert_eq!(result, Err(Failure::Cleanup.subscription()));
    assert_eq!(fake.launches.load(Ordering::Relaxed), 1);
    assert!(!fake.temporary.retry_cleanup());
    assert!(fake.temporary.pending());
    let count = fake.events.lock().unwrap().len();
    assert_eq!(
        fake.run(&state, [1], &mut cache),
        Err(Failure::Cleanup.ping())
    );
    assert_eq!(
        with_node_using(
            &state,
            &state.nodes[0].id,
            &cancel,
            &fake,
            SUBSCRIPTION_BUDGET,
            |_, _| panic!("unresolved cleanup must not lend another port")
        ),
        Err::<(), _>(Failure::Cleanup.subscription())
    );
    assert_eq!(fake.events.lock().unwrap().len(), count);
    assert!(cache.samples.is_empty());
    assert!(fake.temporary.retry_cleanup());
    assert!(!fake.temporary.pending());
    assert_eq!(
        fake.events
            .lock()
            .unwrap()
            .iter()
            .filter(|event| **event == Event::Stop)
            .count(),
        3
    );
    assert_eq!(
        with_node_using(
            &state,
            &state.nodes[0].id,
            &cancel,
            &fake,
            SUBSCRIPTION_BUDGET,
            |_, _| Ok(12)
        ),
        Ok(12)
    );
}

#[test]
fn cancellation_after_measurement_and_cleanup_discards_the_prepared_batch() {
    let state = fixture(1);
    let request = request(&state, [1]);
    let fake = Fake::default();
    let cancel = Cancel::default();
    let mut cache = Cache::default();
    let batch = prepare_with(&state, &request, &cancel, None, &cache, &fake, TOTAL_BUDGET).unwrap();
    assert_eq!(batch.response["results"][0]["status"], "ok");
    assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
    cancel.cancel();
    assert_eq!(
        batch.finish(&cancel, &mut cache),
        Err(Failure::Cancelled.ping())
    );
    assert!(cache.samples.is_empty());
}

#[test]
fn unknown_cleanup_from_check_or_launch_cannot_be_cleared_by_retry() {
    let state = fixture(1);
    for fake in [
        Fake {
            check_fault: Some("stopFailed"),
            ..Fake::default()
        },
        Fake {
            launch_faults: Mutex::new(["stopFailed"].into()),
            ..Fake::default()
        },
    ] {
        let mut cache = Cache::default();
        assert_eq!(
            fake.run(&state, [1], &mut cache),
            Err(Failure::Cleanup.ping())
        );
        assert!(cache.samples.is_empty());
        assert!(fake.temporary.pending());
        assert!(!fake.temporary.retry_cleanup());
        let event_count = fake.events.lock().unwrap().len();
        assert_eq!(
            fake.run(&state, [1], &mut cache),
            Err(Failure::Cleanup.ping())
        );
        assert_eq!(
            with_node_using(
                &state,
                &state.nodes[0].id,
                &Cancel::default(),
                &fake,
                SUBSCRIPTION_BUDGET,
                |_, _| Ok(12)
            ),
            Err(Failure::Cleanup.subscription())
        );
        assert_eq!(fake.events.lock().unwrap().len(), event_count);
    }
}

#[test]
fn node_lease_cancels_the_catalog_queue_and_joins_started_downloads_before_stop() {
    let mut state = fixture(1);
    for index in 2..=7 {
        let mut source = state.sources[0].clone();
        source.id = id(1, index);
        source.url = format!("https://synthetic.example.com/source/{index}");
        state.sources.push(source);
    }
    for failure in [Failure::Supervision, Failure::Deadline, Failure::Cancelled] {
        let fake = Fake::default();
        let cancel = Cancel::default();
        let started = AtomicUsize::new(0);
        let finished = AtomicUsize::new(0);
        let span = if matches!(failure, Failure::Deadline) {
            Duration::from_secs(1)
        } else {
            Duration::from_secs(5)
        };
        let result = with_node_using(
            &state,
            &state.nodes[0].id,
            &cancel,
            &fake,
            span,
            |_, lease| {
                crate::catalog::mutate(
                    &state,
                    "updateSubscriptions",
                    &json!({"expectedRevision": state.revision}),
                    &|_| {
                        if started.fetch_add(1, Ordering::AcqRel) == 3 {
                            match failure {
                                Failure::Supervision => fake.alive.store(false, Ordering::Release),
                                Failure::Cancelled => cancel.cancel(),
                                _ => {}
                            }
                        }
                        assert!(!wait_until(lease, || false));
                        thread::sleep(Duration::from_millis(10));
                        assert_ne!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
                        finished.fetch_add(1, Ordering::AcqRel);
                        Ok(crate::model::Payload::default())
                    },
                    lease,
                )
            },
        );
        assert_eq!(result.err(), Some(failure.subscription()));
        assert_eq!(started.load(Ordering::Acquire), 4);
        assert_eq!(finished.load(Ordering::Acquire), 4);
        assert_eq!(
            *fake.events.lock().unwrap(),
            [Event::Launch(1), Event::Stop]
        );
        assert!(!fake.temporary.pending());
    }
}

#[test]
fn node_supervision_loss_cancels_the_loader_before_cleanup() {
    let state = fixture(1);
    let fake = Fake::default();
    let cancel = Cancel::default();
    let mut observed = false;
    let result = with_node_using(
        &state,
        &state.nodes[0].id,
        &cancel,
        &fake,
        SUBSCRIPTION_BUDGET,
        |_, lease| {
            fake.alive.store(false, Ordering::Release);
            let until = Instant::now() + Duration::from_millis(500);
            while !lease.cancelled() && Instant::now() < until {
                thread::sleep(Duration::from_millis(1));
            }
            observed = lease.cancelled();
            assert!(!cancel.cancelled());
            assert_ne!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
            Ok(12)
        },
    );
    assert_eq!(result, Err(Failure::Supervision.subscription()));
    assert_eq!(fake.events.lock().unwrap().last(), Some(&Event::Stop));
    assert!(
        observed,
        "owner exited but the loader's signal remained live"
    );
}

#[test]
fn node_subscription_uses_only_verified_mixed_port_and_cleans_before_return() {
    let state = fixture(1);
    let cancel = Cancel::default();
    let fake = Fake::default();
    let result = with_node_using(
        &state,
        &state.nodes[0].id,
        &cancel,
        &fake,
        SUBSCRIPTION_BUDGET,
        |port, _| {
            assert_eq!(fake.ports.lock().unwrap()[&port], 1);
            assert!(fake.alive.load(Ordering::Acquire));
            Ok(12)
        },
    );
    assert_eq!(result, Ok(12));
    assert_eq!(
        *fake.events.lock().unwrap(),
        [Event::Launch(1), Event::Stop]
    );
    let fake = Fake::default();
    let result = with_node_using::<(), _>(
        &state,
        &state.nodes[0].id,
        &cancel,
        &fake,
        SUBSCRIPTION_BUDGET,
        |_, _| Err(Fault::retry("SUBSCRIPTION_FETCH", "subscription")),
    );
    assert_eq!(
        result,
        Err(Fault::retry("SUBSCRIPTION_FETCH", "subscription"))
    );
    assert_eq!(
        *fake.events.lock().unwrap(),
        [Event::Launch(1), Event::Stop]
    );
    let fake = Fake {
        fail_cleanup_on: Some(1),
        ..Fake::default()
    };
    let result = with_node_using(
        &state,
        &state.nodes[0].id,
        &cancel,
        &fake,
        SUBSCRIPTION_BUDGET,
        |_, _| {
            cancel.cancel();
            Ok(12)
        },
    );
    assert_eq!(result, Err(Failure::Cleanup.subscription()));
    assert_eq!(
        *fake.events.lock().unwrap(),
        [Event::Launch(1), Event::Stop]
    );
}
