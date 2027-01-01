use super::*;
use serde_json::json;
use std::thread;

const SOURCE: &str = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NODE: &str = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BINDING: &str = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SUBSCRIPTION: &str = "https://subscriptions.example.invalid/list?token=synthetic";
const PING: &str = "https://probe.example.net:443/a%20b";

fn state_json() -> Value {
    json!({
        "schemaVersion": 2,
        "revision": 1,
        "sources": [{
            "id": SOURCE,
            "subscriptionName": "示例订阅",
            "url": SUBSCRIPTION,
            "lastReadAt": "2026-01-02T03:04:05.000Z",
            "groups": [{"name": "前置组", "proxies": ["节点"]}],
            "skippedCount": 0,
            "usage": {"total": MAX_SAFE_INTEGER},
            "autoUpdateMinutes": 15
        }],
        "nodes": [{
            "id": NODE, "sourceId": SOURCE, "name": "节点",
            "rawMapping": {"type": "ss", "nested": {"password": "synthetic"}},
            "sourceStatus": "missing"
        }],
        "portBindings": [{"id": BINDING, "port": 4001, "label": "", "nodeId": NODE}],
        "subscriptionRoute": {"mode": "node", "nodeId": BINDING},
        "pingUrl": PING,
        "pingTargetId": SOURCE
    })
}

fn state() -> State {
    serde_json::from_value(state_json()).expect("synthetic fixture shape")
}

fn id(n: usize) -> String {
    format!("00000000-0000-4000-8000-{n:012x}")
}

#[test]
fn v2_round_trips_old_and_populated_shapes() {
    let empty =
        json!({"schemaVersion": 2, "revision": 0, "sources": [], "nodes": [], "portBindings": []});
    let mut old_binding = state_json();
    old_binding["portBindings"][0]["nodeId"] = Value::Null;
    let mut optional_metadata = state_json();
    optional_metadata["portBindings"][0]["description"] = json!("日常 / 工作");
    optional_metadata["portBindings"][0]["group"] = json!("工作/日常");
    assert!(serde_json::to_value(State::default()).is_ok_and(|value| value == empty));
    for data in [empty, state_json(), old_binding, optional_metadata] {
        let parsed: State = serde_json::from_value(data.clone()).expect("synthetic fixture shape");
        assert!(validate_state(&parsed).is_ok());
        assert!(serde_json::to_value(parsed).is_ok_and(|value| value == data));
    }
}

#[test]
fn serde_rejects_wrong_shape_optional_null_and_missing_nullable_fields() {
    for pointer in [
        "/subscriptionRoute",
        "/pingUrl",
        "/pingTargetId",
        "/sources/0/skippedCount",
        "/sources/0/usage",
        "/sources/0/autoUpdateMinutes",
        "/portBindings/0/description",
        "/portBindings/0/group",
        "/revision",
        "/portBindings/0/port",
    ] {
        let mut data = state_json();
        let (parent, field) = pointer.rsplit_once('/').unwrap();
        data.pointer_mut(parent).unwrap()[field] = Value::Null;
        assert!(serde_json::from_value::<State>(data).is_err(), "{pointer}");
    }
    for pointer in ["", "/sources/0", "/nodes/0", "/portBindings/0"] {
        let mut data = state_json();
        data.pointer_mut(pointer).unwrap()["unknown"] = json!(true);
        assert!(serde_json::from_value::<State>(data).is_err(), "{pointer}");
    }
    let mut data = state_json();
    data["portBindings"][0]
        .as_object_mut()
        .unwrap()
        .remove("nodeId");
    assert!(serde_json::from_value::<State>(data).is_err());
    for prefs in [
        json!({"closeToTray": false}),
        json!({"core": null}),
        json!({"core": null, "closeToTray": null}),
        json!({"core": null, "closeToTray": false, "start_hidden": false}),
        json!({"core": {"path": "synthetic.exe", "sha256": "0".repeat(64), "other": true}, "closeToTray": false}),
    ] {
        assert!(serde_json::from_value::<Preferences>(prefs).is_err());
    }
}

#[test]
fn state_enforces_bounds_and_case_sensitive_references() {
    let mut state = state();
    state.nodes[0].source_id = SOURCE.to_ascii_uppercase();
    assert!(validate_state(&state).is_err());
    state.nodes[0].source_id = SOURCE.to_owned();
    state.port_bindings[0].node_id = Some(NODE.to_ascii_uppercase());
    assert!(validate_state(&state).is_err());
    state.port_bindings[0].node_id = Some(NODE.to_owned());
    state.revision = MAX_SAFE_INTEGER;
    assert!(validate_state(&state).is_ok());
    state.revision += 1;
    assert!(validate_state(&state).is_err());
    state.revision = 1;
    state.schema_version = 1;
    assert!(validate_state(&state).is_err());
    state.schema_version = 2;

    let original = state.clone();
    let mut duplicate_node = original.nodes[0].clone();
    duplicate_node.id.make_ascii_uppercase();
    state.nodes.push(duplicate_node);
    assert!(validate_state(&state).is_err());
    state = original.clone();
    let mut duplicate_binding = original.port_bindings[0].clone();
    duplicate_binding.id = id(1);
    state.port_bindings.push(duplicate_binding);
    assert!(validate_state(&state).is_err());
    state.port_bindings[1].port = 4002;
    state.port_bindings[1].id = BINDING.to_ascii_uppercase();
    assert!(validate_state(&state).is_err());
    state = original;
    let mut duplicate_source = state.sources[0].clone();
    duplicate_source.id.make_ascii_uppercase();
    state.sources.push(duplicate_source);
    assert!(validate_state(&state).is_err());
}

#[test]
fn accepts_exact_collection_limits_and_rejects_each_excess() {
    let template = state();
    let mut state = State {
        sources: (0..MAX_SOURCES)
            .map(|n| Source {
                id: id(n),
                ..template.sources[0].clone()
            })
            .collect(),
        nodes: (0..MAX_NODES)
            .map(|n| Node {
                id: id(n),
                source_id: id(n / MAX_NODES_PER_SOURCE),
                ..template.nodes[0].clone()
            })
            .collect(),
        port_bindings: (0..MAX_BINDINGS)
            .map(|n| Binding {
                id: id(n),
                port: (n + 1) as u16,
                node_id: Some(id(n)),
                ..template.port_bindings[0].clone()
            })
            .collect(),
        ..State::default()
    };
    assert!(validate_state(&state).is_ok());

    state.nodes.push(Node {
        id: id(MAX_NODES),
        source_id: id(MAX_SOURCES - 1),
        ..template.nodes[0].clone()
    });
    assert!(validate_state(&state).is_err());
    state.nodes.pop();
    state.nodes[MAX_NODES_PER_SOURCE].source_id = id(0);
    assert!(validate_state(&state).is_err());
    state.nodes[MAX_NODES_PER_SOURCE].source_id = id(1);
    state.sources.push(Source {
        id: id(MAX_SOURCES),
        ..template.sources[0].clone()
    });
    assert!(validate_state(&state).is_err());
    state.sources.pop();
    state.port_bindings.push(Binding {
        id: id(MAX_BINDINGS),
        port: (MAX_BINDINGS + 1) as u16,
        ..template.port_bindings[0].clone()
    });
    assert!(validate_state(&state).is_err());
}

#[test]
fn state_validates_value_records_depth_metadata_and_calendar() {
    for (pointer, invalid) in [
        ("/sources/0/groups/0", json!([])),
        ("/sources/0/groups/0", json!({"constructor": {}})),
        ("/sources/0/usage", json!({})),
        ("/sources/0/usage", json!({"total": MAX_SAFE_INTEGER + 1})),
        ("/sources/0/usage", json!({"total": 0.5})),
        ("/sources/0/usage", json!({"header": 5})),
        ("/sources/0/skippedCount", json!(MAX_NODES_PER_SOURCE + 1)),
        ("/sources/0/autoUpdateMinutes", json!(14)),
        ("/sources/0/lastReadAt", json!("2026-02-29T03:04Z")),
        ("/sources/0/lastReadAt", json!("2026-02-28T03:04")),
        ("/sources/0/subscriptionName", json!("\u{feff} ")),
        (
            "/nodes/0/rawMapping",
            json!({"nested": [{"__proto__": {}}]}),
        ),
        ("/nodes/0/rawMapping", json!({"prototype": null})),
        ("/nodes/0/rawMapping", Value::Null),
        ("/nodes/0/sourceStatus", json!("unverified")),
        ("/nodes/0/name", json!("🌐".repeat(513))),
        ("/portBindings/0/port", json!(0)),
        (
            "/subscriptionRoute",
            json!({"mode": "direct", "nodeId": NODE}),
        ),
        ("/pingUrl", json!("https://localhost/")),
        ("/pingTargetId", json!("bad")),
    ] {
        let mut data = state_json();
        *data.pointer_mut(pointer).unwrap() = invalid;
        let state: State = serde_json::from_value(data).expect("semantic test must decode");
        assert!(validate_state(&state).is_err(), "{pointer}");
    }
    let mut state = state();
    state.sources[0].last_read_at = "2024-02-29T03:04+05:30".to_owned();
    let nested = (0..61).fold(Value::Null, |inner, _| json!({"inner": inner}));
    state.nodes[0].raw_mapping = nested;
    assert!(validate_state(&state).is_ok());
    state.nodes[0].raw_mapping = json!({"inner": state.nodes[0].raw_mapping});
    assert!(validate_state(&state).is_err());
}

#[test]
fn validates_preferences_and_serializes_only_safe_fault_fields() {
    let default = json!({"core": null, "closeToTray": false});
    assert!(serde_json::to_value(Preferences::default()).is_ok_and(|value| value == default));
    let approved =
        json!({"core": {"path": "synthetic.exe", "sha256": "a".repeat(64)}, "closeToTray": true});
    let prefs: Preferences =
        serde_json::from_value(approved.clone()).expect("synthetic fixture shape");
    assert!(validate_preferences(&prefs).is_ok());
    assert!(serde_json::to_value(prefs).is_ok_and(|value| value == approved));
    for (path, sha256) in [
        (String::new(), "0".repeat(64)),
        ("🌐".repeat(16_384), "0".repeat(64)),
        ("synthetic.exe".to_owned(), "A".repeat(64)),
        ("synthetic.exe".to_owned(), "0".repeat(63)),
    ] {
        let core = TrustedCore { path, sha256 };
        assert!(validate_preferences(&Preferences {
            core: Some(core),
            close_to_tray: true,
            start_hidden: false,
        })
        .is_err());
    }
    let value = serde_json::to_value(Fault::retry("SUBSCRIPTION_FETCH", "subscription"));
    assert!(value.is_ok_and(|value| value
        == json!({"code": "SUBSCRIPTION_FETCH", "stage": "subscription", "retryable": true})));
    assert!(serde_json::to_value(Fault::new("OUTSIDE_CONTRACT", "ipc")).is_err());
    assert!(serde_json::to_value(Fault::new("CANCELLED", "unknown")).is_err());
}

#[test]
fn start_hidden_preserves_legacy_preferences_bytes_and_requires_a_boolean() {
    let legacy = r#"{"core":null,"closeToTray":true}"#;
    let prefs: Preferences = serde_json::from_str(legacy).unwrap();
    assert!(prefs.close_to_tray);
    assert!(!prefs.start_hidden);
    assert_eq!(serde_json::to_string(&prefs).unwrap(), legacy);

    let explicit_false = r#"{"core":null,"closeToTray":true,"startHidden":false}"#;
    let prefs: Preferences = serde_json::from_str(explicit_false).unwrap();
    assert!(!prefs.start_hidden);
    assert_eq!(serde_json::to_string(&prefs).unwrap(), legacy);

    let opt_in = r#"{"core":null,"closeToTray":true,"startHidden":true}"#;
    let prefs: Preferences = serde_json::from_str(opt_in).unwrap();
    assert!(prefs.start_hidden);
    assert_eq!(serde_json::to_string(&prefs).unwrap(), opt_in);

    for invalid in [Value::Null, json!(1), json!("false"), json!([]), json!({})] {
        let prefs = json!({"core": null, "closeToTray": true, "startHidden": invalid});
        assert!(serde_json::from_value::<Preferences>(prefs).is_err());
    }
}

#[test]
fn validates_every_manager_request_and_rejects_extra_fields() {
    let request = [
        ("getState", json!({})),
        ("getStandalone", json!({})),
        (
            "manageStandalone",
            json!({"action": "chooseCore", "expectedRevision": 0}),
        ),
        (
            "manageStandalone",
            json!({"action": "restart", "expectedRevision": MAX_SAFE_INTEGER}),
        ),
        ("manageStandalone", json!({"action": "stop"})),
        ("manageStandalone", json!({"action": "forgetCore"})),
        (
            "manageStandalone",
            json!({"action": "setTray", "enabled": false}),
        ),
        (
            "manageStandalone",
            json!({"action": "setStartHidden", "enabled": true}),
        ),
        (
            "saveBinding",
            json!({"expectedRevision": 0, "deferApply": true, "binding": {"port": 65535, "label": "", "nodeId": null}}),
        ),
        (
            "saveBinding",
            json!({"expectedRevision": 0, "binding": {"id": BINDING, "port": 1, "nodeId": NODE, "description": "", "group": " "}}),
        ),
        (
            "selectNode",
            json!({"expectedRevision": 0, "bindingId": BINDING, "nodeId": null}),
        ),
        (
            "deleteBinding",
            json!({"expectedRevision": 0, "deferApply": true, "bindingId": BINDING}),
        ),
        ("waitBindingApply", json!({"expectedRevision": 0})),
        (
            "renameBindingGroup",
            json!({"expectedRevision": 0, "from": "工作", "to": "日常 / 工作"}),
        ),
        ("setPingUrl", json!({"expectedRevision": 0, "url": PING})),
        (
            "moveBinding",
            json!({"expectedRevision": 0, "bindingId": BINDING, "anchorId": SOURCE, "position": "after"}),
        ),
        (
            "pingNodes",
            json!({"expectedRevision": 0, "nodeIds": [NODE]}),
        ),
        (
            "saveSubscription",
            json!({"expectedRevision": 0, "url": SUBSCRIPTION}),
        ),
        (
            "saveSubscription",
            json!({"expectedRevision": 0, "id": SOURCE, "subscriptionName": " 新名称 ", "autoUpdateMinutes": 10080}),
        ),
        (
            "deleteSubscription",
            json!({"expectedRevision": 0, "id": SOURCE}),
        ),
        ("updateSubscriptions", json!({"expectedRevision": 0})),
        (
            "updateSubscriptions",
            json!({"expectedRevision": 0, "id": SOURCE}),
        ),
        (
            "setSubscriptionRoute",
            json!({"expectedRevision": 0, "route": {"mode": "direct"}}),
        ),
        (
            "setSubscriptionRoute",
            json!({"expectedRevision": 0, "route": {"mode": "node", "nodeId": NODE}}),
        ),
        (
            "setSubscriptionRoute",
            json!({"expectedRevision": 0, "route": {"mode": "local", "protocol": "socks5", "port": 4001}}),
        ),
    ];
    for (method, mut value) in request {
        assert!(validate_request(method, &value).is_ok(), "{method}");
        value["extraneous"] = json!(true);
        assert!(validate_request(method, &value).is_err(), "{method}");
        assert!(validate_request(method, &Value::Null).is_err(), "{method}");
    }
    assert!(validate_request("get_state", &json!({})).is_err());
}

#[test]
fn set_start_hidden_rejects_missing_non_boolean_and_versioned_requests() {
    for request in [
        json!({"action": "setStartHidden"}),
        json!({"action": "setStartHidden", "enabled": null}),
        json!({"action": "setStartHidden", "enabled": 1}),
        json!({"action": "setStartHidden", "enabled": "false"}),
        json!({"action": "setStartHidden", "enabled": true, "expectedRevision": 0}),
        json!({"action": "setStartHidden", "enabled": true, "closeToTray": true}),
        json!({"action": "setTray", "enabled": true, "startHidden": true}),
    ] {
        assert_eq!(
            validate_request("manageStandalone", &request)
                .unwrap_err()
                .code,
            "INVALID_REQUEST"
        );
    }
}

#[test]
fn rejects_invalid_nested_requests_and_ping_duplicates() {
    let drafts = [
        json!({"port": 1, "nodeId": null}),
        json!({"port": 1, "label": ""}),
        json!({"port": 0, "label": "", "nodeId": null}),
        json!({"port": 1, "label": null, "nodeId": null, "id": BINDING}),
        json!({"port": 1, "label": "", "nodeId": null, "path": "synthetic"}),
        json!({"port": 1, "label": "", "nodeId": null, "description": null}),
    ];
    for draft in drafts {
        assert!(validate_request(
            "saveBinding",
            &json!({"expectedRevision": 0, "binding": draft})
        )
        .is_err());
    }
    for (method, value) in [
        (
            "manageStandalone",
            json!({"action": "chooseCore", "expectedRevision": 0, "path": "synthetic.exe"}),
        ),
        (
            "manageStandalone",
            json!({"action": "setTray", "enabled": 1}),
        ),
        (
            "deleteBinding",
            json!({"expectedRevision": 0, "bindingId": BINDING, "deferApply": false}),
        ),
        (
            "deleteBinding",
            json!({"expectedRevision": 0, "bindingId": BINDING, "deferApply": null}),
        ),
        (
            "waitBindingApply",
            json!({"expectedRevision": MAX_SAFE_INTEGER + 1}),
        ),
        ("waitBindingApply", json!({"expectedRevision": 0.5})),
        ("waitBindingApply", json!({"expectedRevision": -1})),
        (
            "waitBindingApply",
            json!({"expectedRevision": 0, "deferApply": true}),
        ),
        (
            "renameBindingGroup",
            json!({"expectedRevision": 0, "from": " ", "to": "日常"}),
        ),
        (
            "saveSubscription",
            json!({"expectedRevision": 0, "id": null, "url": SUBSCRIPTION}),
        ),
        (
            "saveSubscription",
            json!({"expectedRevision": 0, "id": SOURCE, "autoUpdateMinutes": 10081}),
        ),
        (
            "updateSubscriptions",
            json!({"expectedRevision": 0, "id": null}),
        ),
        (
            "setSubscriptionRoute",
            json!({"expectedRevision": 0, "route": {"mode": "local", "protocol": "http", "port": 1, "host": "127.0.0.1"}}),
        ),
        (
            "setSubscriptionRoute",
            json!({"expectedRevision": 0, "route": {"mode": "node", "nodeId": null}}),
        ),
        ("pingNodes", json!({"expectedRevision": 0, "nodeIds": []})),
        (
            "pingNodes",
            json!({"expectedRevision": 0, "nodeIds": [null]}),
        ),
        (
            "pingNodes",
            json!({"expectedRevision": 0, "nodeIds": [NODE, NODE.to_ascii_uppercase()]}),
        ),
    ] {
        assert_eq!(
            validate_request(method, &value),
            Err(Fault::new("INVALID_REQUEST", "validation")),
            "{method}"
        );
    }
    let mut request =
        json!({"expectedRevision": 0, "nodeIds": (0..MAX_NODES).map(id).collect::<Vec<_>>()});
    assert!(validate_request("pingNodes", &request).is_ok());
    request["nodeIds"].as_array_mut().unwrap().push(json!(NODE));
    assert!(validate_request("pingNodes", &request).is_err());
}

#[test]
fn validates_https_targets_without_resolving_names() {
    assert!(valid_subscription_url(SUBSCRIPTION));
    assert!(valid_subscription_url("HTTPS://localhost:8443/a?b=c"));
    for value in [
        "http://example.net/",
        "https:///example.net/",
        "https://@example.net/",
        "https://example.net/#fragment",
        "https://example.net/path\n",
        "https://example.net\\path",
        "https://example.net/\u{202e}",
    ] {
        assert!(!valid_subscription_url(value));
    }
    for value in [
        PING,
        "https://www.gstatic.com/generate_204",
        "HTTPS://8.8.8.8/",
        "https://[2606:4700::1111]/",
        "https://bücher.example.net./%2F",
    ] {
        assert!(valid_ping_url(value));
    }
    for value in [
        SUBSCRIPTION,
        "https://probe.example.net:444/",
        "https://probe.example.net:/",
        "https://probe.example.net/?",
        "https://probe.example.net/#",
        "https://probe.example.net/%0d",
        "https://probe.example.net/%E2%80%AE",
        "https://probe.example.net/%ff",
        "https://probe.example.net/%0x",
        "https://user@probe.example.net/",
        "https://%70robe.example.net/",
        "https://probe.home.arpa/",
        "https://probe.internal/",
        "https://localhost/",
        "https://8.8.2056/",
        "https://0x08080808/",
        "https://100.64.0.1/",
        "https://192.0.2.1/",
        "https://[::ffff:127.0.0.1]/",
        "https://[2001:db8::1]/",
        "https://[3fff::1]/",
    ] {
        assert!(!valid_ping_url(value));
    }
}

#[test]
fn hides_locators_and_credentials_and_rejects_unsafe_groups() {
    for input in [
        SUBSCRIPTION,
        "C:/synthetic/private",
        "token=synthetic",
        "bearer synthetic",
        "节点\u{202e}",
        &"f".repeat(64),
    ] {
        assert!(safe_text(input, "hidden") == "hidden");
    }
    assert!(safe_text("日常", "hidden") == "日常");
    assert!(safe_description(" 工作 / 日常 ") == " 工作 / 日常 ");
    assert!(safe_description("工作 / 日常：/synthetic/private") == "描述内容已隐藏");
    for group in [
        " 工作 / 日常 ",
        "Team  A",
        "项目/日常",
        "（工作） / 日常：备用",
        " ",
    ] {
        assert!(validate_request("saveBinding", &json!({"expectedRevision": 0, "binding": {"port": 1, "nodeId": null, "label": "", "group": group}})).is_ok());
    }
    for group in [
        "C:/private",
        "C:private",
        "路径～/private",
        "路径：~/.ssh/config",
        "~synthetic/private",
        "路径./private",
        "Team / .. / private",
        "Team / /private",
        "Team\u{202e}",
        "Bearer synthetic",
        &"x".repeat(129),
        &"🌐".repeat(65),
    ] {
        assert!(validate_request("saveBinding", &json!({"expectedRevision": 0, "binding": {"port": 1, "nodeId": null, "label": "", "group": group}})).is_err());
    }
}

#[test]
fn cancellation_propagates_downward_across_threads() {
    let root = Cancel::default();
    let branch = root.child();
    let sibling = root.child();
    let leaf = branch.child();
    let cloned = branch.clone();
    assert!(leaf.check().is_ok());
    thread::spawn(move || cloned.cancel()).join().unwrap();
    assert!(branch.cancelled());
    assert_eq!(leaf.check(), Err(Fault::new("CANCELLED", "ipc")));
    assert!(root.check().is_ok());
    assert!(sibling.check().is_ok());
    root.cancel();
    assert!(sibling.cancelled());
    assert!(root.child().cancelled());
}
