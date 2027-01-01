use super::{identity::node_identity, mutate, Change, Scheduler, DEFAULT_PING_URL};
use crate::model::{
    validate_request, Api, Binding, Cancel, Fault, Node, Payload, Source, State, MAX_NODES,
    MAX_NODES_PER_SOURCE,
};
use chrono::DateTime;
use serde_json::{json, Value};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

fn id(n: usize) -> String {
    format!("00000000-0000-4000-8000-{n:012x}")
}

fn source(n: usize) -> Source {
    Source {
        id: id(n),
        subscription_name: format!("订阅 {n}"),
        url: format!("https://source-{n}.example.test/catalog?token=synthetic-only"),
        last_read_at: "2020-01-01T00:00:00.000Z".to_owned(),
        groups: Vec::new(),
        skipped_count: None,
        usage: None,
        auto_update_minutes: None,
    }
}

fn proxy(name: &str) -> Value {
    json!({"name": name, "type": "ss", "server": "synthetic-server.invalid", "port": 443,
        "cipher": "aes-128-gcm", "password": "synthetic-proxy-secret"})
}

fn node(n: usize, source: &Source, name: &str) -> Node {
    Node {
        id: id(n),
        source_id: source.id.clone(),
        name: name.to_owned(),
        raw_mapping: proxy(name),
        source_status: "present".to_owned(),
    }
}

fn payload(names: &[&str]) -> Payload {
    Payload {
        proxies: names.iter().map(|&name| proxy(name)).collect(),
        ..Payload::default()
    }
}

fn binding(n: usize, port: u16, node: Option<&Node>) -> Binding {
    Binding {
        id: id(n),
        port,
        label: String::new(),
        description: None,
        group: None,
        node_id: node.map(|node| node.id.clone()),
    }
}

fn no_load(_: &str) -> Api<Payload> {
    panic!("mutation unexpectedly invoked the loader");
}

fn call(
    state: &State,
    method: &str,
    request: Value,
    load: &(dyn Fn(&str) -> Api<Payload> + Sync),
) -> Api<Change> {
    let mut request = request;
    if request.get("expectedRevision").is_none() {
        request["expectedRevision"] = json!(state.revision);
    }
    validate_request(method, &request)?;
    mutate(state, method, &request, load, &Cancel::default())
}

fn failure(result: Api<Change>) -> Fault {
    result.err().expect("expected a fault")
}

#[test]
fn exact_node_id_matches_typescript_golden_values() {
    let a = id(1);
    let b = id(2);
    // Direct outputs of src/main/catalog/identity.ts for the same inputs.
    for (source_id, name, expected) in [
        (&a, "Edge", "3ae6ba3c-b288-5c52-b6b2-65218e09bb01"),
        (&a, "edge", "55b7c3ae-ec37-541b-a873-008126f78fdc"),
        (&a, "Edge ", "cd39b7de-ec25-5a20-a0cb-209ea7462168"),
        (
            &a,
            "节点😀\u{2028}\"\\\n\0",
            "ffc87475-ca12-59a8-8abe-e3cc47f70ddd",
        ),
        (&b, "Edge", "37e7477f-f2ef-5edf-883b-f1ab58301f1b"),
    ] {
        assert_eq!(node_identity(source_id, name), expected);
    }
}

#[test]
fn imports_edits_and_preserves_order_and_ids_through_reconciliation() {
    let initial = State::default();
    let url = source(1).url;
    let added = call(&initial, "saveSubscription", json!({"url": url}), &|_| {
        Ok(payload(&["Edge", "edge", "Edge "]))
    })
    .unwrap()
    .state;
    let source_id = &added.sources[0].id;
    let target_id = &added.nodes[0].id;
    assert_eq!(added.sources[0].subscription_name, "订阅 1");
    assert_eq!(target_id, &node_identity(source_id, "Edge"));
    assert!(added.sources[0].last_read_at.ends_with('Z'));
    let edited = call(&added, "saveSubscription", json!({"id": source_id, "url": url, "subscriptionName": " 工作订阅\u{feff}", "autoUpdateMinutes": 30}), &no_load).unwrap().state;
    assert_eq!(edited.revision, 2);
    assert_eq!(edited.sources[0].subscription_name, "工作订阅");
    assert!(
        edited.nodes == added.nodes
            && edited.sources[0].last_read_at == added.sources[0].last_read_at
    );
    assert!(
        call(
            &edited,
            "saveSubscription",
            json!({"id": source_id}),
            &no_load
        )
        .unwrap()
        .state
            == edited
    );

    let draft = call(
        &edited,
        "saveBinding",
        json!({"binding": {"port": 4000, "label": "", "nodeId": null}}),
        &no_load,
    )
    .unwrap()
    .state;
    let binding_id = &draft.port_bindings[0].id;
    let bound = call(
        &draft,
        "selectNode",
        json!({"bindingId": binding_id, "nodeId": target_id}),
        &no_load,
    )
    .unwrap()
    .state;
    let extra = call(
        &bound,
        "saveBinding",
        json!({"binding": {"port": 4001, "label": "", "nodeId": null}}),
        &no_load,
    )
    .unwrap()
    .state;
    let moved = call(&extra, "moveBinding", json!({"bindingId": binding_id, "anchorId": extra.port_bindings[1].id, "position": "after"}), &no_load).unwrap().state;
    assert_eq!(moved.port_bindings[1].id, *binding_id);

    let updated = call(
        &moved,
        "updateSubscriptions",
        json!({"id": source_id}),
        &|_| Ok(payload(&["Edge ", "edge", "edge", "Another"])),
    )
    .unwrap();
    assert_eq!(
        updated.results,
        Some(vec![json!({"id": source_id, "ok": true, "error": null})])
    );
    let state = updated.state;
    let view: Vec<_> = state
        .nodes
        .iter()
        .map(|node| (node.name.as_str(), node.source_status.as_str()))
        .collect();
    assert_eq!(
        view,
        [
            ("Edge ", "present"),
            ("edge", "ambiguous"),
            ("Another", "present"),
            ("Edge", "missing")
        ]
    );
    assert!(state.nodes[1].raw_mapping == json!({}));
    assert_eq!(state.nodes[3].id, *target_id);
    assert_eq!(
        failure(call(
            &state,
            "deleteSubscription",
            json!({"id": source_id}),
            &no_load
        )),
        Fault::new("SOURCE_IN_USE", "subscription")
    );
    let restored = call(
        &state,
        "updateSubscriptions",
        json!({"id": source_id}),
        &|_| Ok(payload(&["Edge", "edge"])),
    )
    .unwrap()
    .state;
    assert_eq!(restored.nodes[0].id, *target_id);
    assert_eq!(restored.nodes[1].id, state.nodes[1].id);
    assert!(restored
        .nodes
        .iter()
        .all(|node| node.source_status == "present"));
    let removed = call(
        &restored,
        "deleteBinding",
        json!({"bindingId": binding_id}),
        &no_load,
    )
    .unwrap()
    .state;
    let deleted = call(
        &removed,
        "deleteSubscription",
        json!({"id": source_id}),
        &no_load,
    )
    .unwrap()
    .state;
    assert!(deleted.sources.is_empty() && deleted.nodes.is_empty());
    assert_eq!(deleted.port_bindings[0].port, 4001);
}

#[test]
fn handles_source_preferences_replacement_and_conflicts() {
    let a = source(1);
    let mut b = source(3);
    b.subscription_name = " 其他 ".to_owned();
    let legacy = node(10, &a, "Legacy");
    let initial = State {
        sources: vec![a.clone(), b],
        nodes: vec![legacy.clone()],
        ..State::default()
    };
    assert_eq!(
        failure(call(
            &initial,
            "saveSubscription",
            json!({"id": a.id, "subscriptionName": "其他"}),
            &no_load
        ))
        .code,
        "VALIDATION_FAILED"
    );
    assert_eq!(
        failure(call(
            &initial,
            "saveSubscription",
            json!({"id": id(99)}),
            &no_load
        )),
        Fault::new("NOT_FOUND", "validation")
    );
    assert_eq!(
        failure(call(
            &initial,
            "saveSubscription",
            json!({"id": a.id, "expectedRevision": 2}),
            &no_load
        )),
        Fault::retry("REVISION_CONFLICT", "validation")
    );
    let added = call(
        &initial,
        "saveSubscription",
        json!({"url": a.url, "autoUpdateMinutes": 15}),
        &|_| Ok(payload(&["Legacy"])),
    )
    .unwrap()
    .state;
    assert_eq!(added.sources[2].subscription_name, "订阅 2");
    assert_ne!(added.sources[2].id, a.id);
    assert_ne!(added.nodes[1].id, legacy.id);
    let new_url = source(4).url;
    let request = json!({"id": a.id, "url": new_url, "autoUpdateMinutes": 0});
    assert_eq!(
        failure(call(&added, "saveSubscription", request.clone(), &|_| Err(
            Fault::retry("SUBSCRIPTION_AUTH", "ipc")
        ))),
        Fault::retry("SUBSCRIPTION_AUTH", "subscription")
    );
    let replaced = call(&added, "saveSubscription", request, &|_| {
        Ok(payload(&["Legacy", "New"]))
    })
    .unwrap()
    .state;
    assert!(
        replaced.sources[0].url == new_url && replaced.sources[0].auto_update_minutes == Some(0)
    );
    assert_eq!(replaced.nodes[0].id, legacy.id);
    assert_eq!(replaced.nodes[2].source_id, added.sources[2].id);
}

#[test]
fn guards_new_targets_and_honors_metadata_omission_and_clear() {
    let source = source(1);
    let mut missing = node(2, &source, "Missing");
    missing.source_status = "missing".to_owned();
    let mut duplicate = node(3, &source, "Ambiguous");
    duplicate.source_status = "ambiguous".to_owned();
    duplicate.raw_mapping = json!({});
    let mut unsupported = node(4, &source, "Unsupported");
    unsupported.raw_mapping["dialer-proxy"] = json!("no such dialer");
    let healthy = node(5, &source, "Healthy");
    let mut row = binding(10, 4010, Some(&missing));
    row.label = "  Stored label  ".to_owned();
    row.group = Some("原组".to_owned());
    row.description = Some("Stored description".to_owned());
    let initial = State {
        sources: vec![source],
        nodes: vec![missing, duplicate, unsupported, healthy],
        port_bindings: vec![row.clone(), binding(11, 4011, None)],
        ..State::default()
    };
    let same = json!({"binding": {"id": row.id, "port": row.port, "nodeId": row.node_id}});
    assert!(call(&initial, "saveBinding", same, &no_load).unwrap().state == initial);
    for (target, expected) in [
        (id(99), Fault::retry("NOT_FOUND", "validation")),
        (id(2), Fault::retry("VALIDATION_FAILED", "validation")),
        (id(3), Fault::new("NODE_NAME_AMBIGUOUS", "validation")),
        (id(4), Fault::new("CORE_SEMANTICS_UNVERIFIED", "validation")),
    ] {
        let request = json!({"binding": {"id": row.id, "port": 4012, "nodeId": target}});
        assert_eq!(
            failure(call(&initial, "saveBinding", request, &no_load)),
            expected
        );
    }
    assert_eq!(
        failure(call(
            &initial,
            "saveBinding",
            json!({"binding": {"id": row.id, "port": 4011, "nodeId": id(5)}}),
            &no_load
        ))
        .code,
        "PORT_DUPLICATE"
    );
    let edited = call(&initial, "saveBinding", json!({"binding": {"id": row.id, "port": row.port, "nodeId": row.node_id, "description": " \u{feff}", "group": " 新组 "}}), &no_load).unwrap().state;
    assert!(
        edited.port_bindings[0].label == row.label && edited.port_bindings[0].description.is_none()
    );
    assert_eq!(edited.port_bindings[0].group.as_deref(), Some("新组"));
    let repaired = call(
        &edited,
        "selectNode",
        json!({"bindingId": row.id, "nodeId": id(5)}),
        &no_load,
    )
    .unwrap()
    .state;
    assert_eq!(
        failure(call(
            &repaired,
            "selectNode",
            json!({"bindingId": row.id, "nodeId": null}),
            &no_load
        ))
        .code,
        "VALIDATION_FAILED"
    );
    let cleared = call(&repaired, "saveBinding", json!({"binding": {"id": row.id, "port": row.port, "nodeId": id(5), "label": "", "group": " "}}), &no_load).unwrap().state;
    assert!(cleared.port_bindings[0].group.is_none() && cleared.port_bindings[0].label.is_empty());
}

#[test]
fn group_rename_and_relative_move_keep_other_rows_and_skip_noops() {
    let mut state = State {
        port_bindings: (10..14)
            .map(|n| binding(n, 4000 + n as u16, None))
            .collect(),
        ..State::default()
    };
    for index in [0, 2] {
        state.port_bindings[index].group = Some("Team".to_owned());
    }
    state.port_bindings[1].group = Some("Other".to_owned());
    assert_eq!(
        failure(call(
            &state,
            "renameBindingGroup",
            json!({"from": "Team", "to": "Other"}),
            &no_load
        ))
        .code,
        "GROUP_DUPLICATE"
    );
    assert_eq!(
        failure(call(
            &state,
            "renameBindingGroup",
            json!({"from": "Missing", "to": "Missing"}),
            &no_load
        )),
        Fault::retry("NOT_FOUND", "validation")
    );
    assert!(
        call(
            &state,
            "renameBindingGroup",
            json!({"from": "Team", "to": " Team "}),
            &no_load
        )
        .unwrap()
        .state
            == state
    );
    assert!(
        call(
            &state,
            "moveBinding",
            json!({"bindingId": id(10), "anchorId": id(11), "position": "before"}),
            &no_load
        )
        .unwrap()
        .state
            == state
    );
    let renamed = call(
        &state,
        "renameBindingGroup",
        json!({"from": " Team ", "to": " New "}),
        &no_load,
    )
    .unwrap()
    .state;
    let moved = call(
        &renamed,
        "moveBinding",
        json!({"bindingId": id(10), "anchorId": id(12), "position": "after"}),
        &no_load,
    )
    .unwrap()
    .state;
    assert_eq!(moved.revision, 2);
    assert_eq!(
        moved
            .port_bindings
            .iter()
            .map(|row| row.port)
            .collect::<Vec<_>>(),
        [4011, 4012, 4010, 4013]
    );
    assert_eq!(
        moved
            .port_bindings
            .iter()
            .map(|row| row.group.as_deref())
            .collect::<Vec<_>>(),
        [Some("Other"), Some("New"), Some("New"), None]
    );
}

#[test]
fn only_proved_bound_fixed_chains_survive_a_partial_update() {
    let mut a = source(1);
    a.groups = vec![json!({"name": "Dialer", "type": "select", "proxies": ["Hop"]})];
    a.usage = Some(json!({"total": 50}));
    a.auto_update_minutes = Some(30);
    let b = source(2);
    let mut trunk = node(10, &a, "Root");
    trunk.raw_mapping["dialer-proxy"] = json!("Dialer");
    let hop = node(11, &a, "Hop");
    let initial = State {
        sources: vec![a.clone(), b.clone()],
        nodes: vec![trunk.clone(), hop.clone()],
        port_bindings: vec![binding(20, 4020, Some(&trunk))],
        ..State::default()
    };
    let mut changed_hop = hop.raw_mapping.clone();
    changed_hop["port"] = json!(444);
    let result = call(&initial, "updateSubscriptions", json!({}), &|url| {
        if url == b.url {
            return Ok(payload(&["Peer"]));
        }
        Ok(Payload {
            proxies: vec![trunk.raw_mapping.clone(), changed_hop.clone()],
            groups: a.groups.clone(),
            skipped_count: Some(1),
            usage: None,
        })
    })
    .unwrap();
    assert_eq!(result.state.revision, 1);
    assert!(
        result.state.sources[0] == a
            && result.state.nodes[..2] == initial.nodes
            && result.state.port_bindings == initial.port_bindings
    );
    assert_eq!(
        result.results,
        Some(vec![
            json!({"id": a.id, "ok": false, "error": Fault::new("SUBSCRIPTION_PARTIAL", "subscription")}),
            json!({"id": b.id, "ok": true, "error": null}),
        ])
    );
    let accepted = call(
        &result.state,
        "updateSubscriptions",
        json!({"id": a.id}),
        &|_| {
            Ok(Payload {
                proxies: vec![
                    trunk.raw_mapping.clone(),
                    hop.raw_mapping.clone(),
                    proxy("Unbound"),
                ],
                groups: a.groups.clone(),
                skipped_count: Some(1),
                usage: None,
            })
        },
    )
    .unwrap()
    .state;
    assert_eq!(accepted.revision, 2);
    assert!(
        accepted.nodes[..2] == initial.nodes && accepted.port_bindings == initial.port_bindings
    );
    assert!(accepted.sources[0].usage.is_none());
    assert_eq!(accepted.sources[0].auto_update_minutes, Some(30));
    assert_eq!(accepted.sources[0].skipped_count, Some(1));
}

#[test]
fn batch_errors_stay_source_local_and_do_not_serialize_input() {
    let [a, b, c] = [source(1), source(2), source(3)];
    let initial = State {
        sources: vec![a.clone(), b.clone(), c.clone()],
        ..State::default()
    };
    let unchanged = call(&initial, "updateSubscriptions", json!({}), &|url| {
        if url == a.url {
            return Err(Fault::new("SUBSCRIPTION_PROVIDER", "storage"));
        }
        if url == b.url {
            return Err(Fault::new("synthetic-proxy-secret", "storage"));
        }
        Ok(Payload {
            usage: Some(json!({"total": 1, "header": c.url})),
            ..payload(&["Incoming"])
        })
    })
    .unwrap();
    assert!(unchanged.state == initial);
    let reports = unchanged.results.unwrap();
    assert_eq!(
        reports,
        vec![
            json!({"id": a.id, "ok": false, "error": Fault::new("SUBSCRIPTION_PROVIDER", "subscription")}),
            json!({"id": b.id, "ok": false, "error": Fault::retry("SUBSCRIPTION_FETCH", "subscription")}),
            json!({"id": c.id, "ok": false, "error": Fault::new("SUBSCRIPTION_FORMAT", "subscription")}),
        ]
    );
    let wire = serde_json::to_string(&reports).unwrap();
    assert!(!wire.contains("synthetic-") && !wire.contains("https://"));
    let empty = call(
        &State::default(),
        "updateSubscriptions",
        json!({}),
        &no_load,
    )
    .unwrap();
    assert_eq!(empty.results, Some(vec![]));
    assert_eq!(empty.state.revision, 0);
}

#[test]
fn keeps_retained_rows_and_allocates_shrinkage_before_growth() {
    let [a, b, c] = [source(1), source(2), source(3)];
    let fixed: Vec<_> = (10..10 + (MAX_NODES - 4).div_ceil(MAX_NODES_PER_SOURCE))
        .map(source)
        .collect();
    let mut state = State {
        sources: vec![a.clone(), b.clone(), c.clone()],
        nodes: vec![
            node(50, &a, "A"),
            node(51, &b, "B"),
            node(52, &c, "C1"),
            node(53, &c, "C2"),
        ],
        ..State::default()
    };
    state.nodes.extend((0..MAX_NODES - 4).map(|i| Node {
        id: id(100 + i),
        source_id: fixed[i / MAX_NODES_PER_SOURCE].id.clone(),
        name: format!("Fixed {i}"),
        raw_mapping: json!({}),
        source_status: "ambiguous".to_owned(),
    }));
    state.sources.extend(fixed);
    let updated = call(&state, "updateSubscriptions", json!({}), &|url| match url {
        url if url == a.url => Ok(payload(&["A", "A grows"])),
        url if url == b.url => Ok(payload(&["B", "B grows"])),
        url if url == c.url => Ok(payload(&["C1"])),
        _ => Err(Fault::retry("SUBSCRIPTION_FETCH", "subscription")),
    })
    .unwrap();
    assert_eq!(updated.state.nodes.len(), MAX_NODES);
    let reports = updated.results.unwrap();
    assert!(reports[0]["ok"] == true && reports[2]["ok"] == true);
    assert_eq!(reports[1]["error"]["code"], "SUBSCRIPTION_LIMIT");
    assert!(updated.state.nodes[2] == state.nodes[1]);

    let bound = node(50, &a, "Bound");
    let state = State {
        sources: vec![a],
        port_bindings: vec![binding(60, 4060, Some(&bound))],
        nodes: vec![bound],
        ..State::default()
    };
    let report = call(&state, "updateSubscriptions", json!({}), &|_| {
        Ok(Payload {
            proxies: (0..MAX_NODES_PER_SOURCE)
                .map(|i| proxy(&format!("Incoming {i}")))
                .collect(),
            ..Payload::default()
        })
    })
    .unwrap();
    assert_eq!(
        report.results.unwrap()[0]["error"]["code"],
        "SUBSCRIPTION_LIMIT"
    );
    assert!(report.state == state);
}

#[test]
fn cancelled_batch_waits_for_at_most_four_started_loads_and_returns_no_candidate() {
    let initial = State {
        sources: (1..11).map(source).collect(),
        ..State::default()
    };
    let entered = Mutex::new(0);
    let wake = Condvar::new();
    let cancel = Cancel::default();
    let run = mutate(
        &initial,
        "updateSubscriptions",
        &json!({"expectedRevision": 0}),
        &|_| {
            let mut count = entered.lock().unwrap();
            *count += 1;
            if *count == 4 {
                cancel.cancel();
                wake.notify_all();
            } else {
                let _guard = wake
                    .wait_timeout_while(count, Duration::from_secs(2), |_| !cancel.cancelled())
                    .unwrap();
                cancel.cancel();
                wake.notify_all();
            }
            Ok(payload(&["Should not publish"]))
        },
        &cancel,
    );
    assert_eq!(failure(run), Fault::new("CANCELLED", "subscription"));
    assert_eq!(*entered.lock().unwrap(), 4);
}

#[test]
fn subscription_route_validates_node_and_ping_target_versions_only_on_change() {
    let initial = State::default();
    assert_eq!(
        failure(call(
            &initial,
            "setSubscriptionRoute",
            json!({"route": {"mode": "node", "nodeId": id(99)}}),
            &no_load
        ))
        .code,
        "SUBSCRIPTION_NODE"
    );
    assert!(
        call(
            &initial,
            "setPingUrl",
            json!({"url": DEFAULT_PING_URL}),
            &no_load
        )
        .unwrap()
        .state
            == initial
    );
    let route = json!({"mode": "local", "protocol": "socks5", "port": 4050});
    let routed = call(
        &initial,
        "setSubscriptionRoute",
        json!({"route": route}),
        &no_load,
    )
    .unwrap()
    .state;
    assert_eq!(routed.subscription_route, Some(route));
    let custom = json!({"url": "https://cp.cloudflare.com/generate_204"});
    let changed = call(&routed, "setPingUrl", custom.clone(), &no_load)
        .unwrap()
        .state;
    let unchanged = call(&changed, "setPingUrl", custom, &no_load)
        .unwrap()
        .state;
    assert!(unchanged == changed && changed.ping_target_id.is_some());
    let restored = call(
        &changed,
        "setPingUrl",
        json!({"url": DEFAULT_PING_URL}),
        &no_load,
    )
    .unwrap()
    .state;
    assert_eq!(restored.revision, 3);
    assert_ne!(restored.ping_target_id, changed.ping_target_id);
}

#[test]
fn scheduler_uses_stored_order_backoff_and_successful_read_time() {
    let now = DateTime::parse_from_rfc3339("2026-12-22T00:00:00Z")
        .unwrap()
        .timestamp_millis();
    let minute = 60_000;
    let mut oldest = source(1);
    oldest.auto_update_minutes = Some(15);
    oldest.last_read_at = "2026-12-21T22:00Z".to_owned();
    let mut waiting = source(2);
    waiting.auto_update_minutes = Some(15);
    waiting.last_read_at = "2026-12-22T07:44:00+08:00".to_owned();
    let mut tie = waiting.clone();
    tie.id = id(3);
    let mut state = State {
        sources: vec![waiting.clone(), oldest.clone(), tie],
        ..State::default()
    };
    let mut scheduler = Scheduler::default();
    assert_eq!(scheduler.due_at(&state, now), Some(oldest.id.clone()));
    scheduler.defer_at(&oldest, now);
    assert_eq!(scheduler.due_at(&state, now + 5 * minute), Some(waiting.id));
    state.sources[1].auto_update_minutes = Some(0);
    scheduler.due_at(&state, now);
    state.sources = vec![oldest.clone()];
    assert_eq!(scheduler.due_at(&state, now), Some(oldest.id.clone()));
    scheduler.defer_at(&oldest, now);
    state.sources[0].last_read_at = "2026-12-21T23:45:00Z".to_owned();
    assert_eq!(scheduler.due_at(&state, now), Some(oldest.id));
}
