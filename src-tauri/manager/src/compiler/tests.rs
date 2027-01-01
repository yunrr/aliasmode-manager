use super::*;
use crate::model::{Binding, Node, Source};

const UUID: &str = "00000000-0000-4000-8000-000000000001";

fn id(kind: u8, index: usize) -> String {
    format!("0000000{kind}-0000-4000-8000-{index:012}")
}

fn source(index: usize, groups: Vec<Value>) -> Source {
    Source {
        id: id(1, index),
        subscription_name: format!("Synthetic catalog {index}"),
        url: "https://source.example.invalid/sub?token=synthetic-url-secret".to_owned(),
        last_read_at: "2027-01-01T00:00:00Z".to_owned(),
        groups,
        skipped_count: None,
        usage: None,
        auto_update_minutes: None,
    }
}

fn node(source: &Source, index: usize, name: &str, kind: &str, fields: Value) -> Node {
    let mut raw =
        json!({ "name": name, "type": kind, "server": "proxy.example.invalid", "port": 443 });
    raw.as_object_mut()
        .unwrap()
        .extend(fields.as_object().unwrap().clone());
    Node {
        id: id(2, index),
        source_id: source.id.clone(),
        name: name.to_owned(),
        raw_mapping: raw,
        source_status: "present".to_owned(),
    }
}

fn group(name: &str, member: &str) -> Value {
    json!({ "name": name, "type": "select", "proxies": [member] })
}

fn binding(index: usize, port: u16, node: Option<&Node>) -> Binding {
    Binding {
        id: id(3, index),
        port,
        label: "Synthetic binding".to_owned(),
        group: None,
        description: None,
        node_id: node.map(|node| node.id.clone()),
    }
}

fn fixture() -> State {
    let source = source(0, vec![group("Gateway", "Inner"), group("Inner", "Hop")]);
    let foreign = self::source(1, vec![]);
    let entry = node(
        &source,
        0,
        "Entry",
        "socks5",
        json!({ "dialer-proxy": "Gateway" }),
    );
    let hop = node(
        &source,
        1,
        "Hop",
        "http",
        json!({ "password": "synthetic-proxy-secret", "tls": true }),
    );
    let other = node(
        &foreign,
        2,
        "Hop",
        "trojan",
        json!({ "password": "synthetic-other-secret" }),
    );
    State {
        revision: 12,
        sources: vec![source, foreign],
        port_bindings: vec![
            binding(2, 22002, Some(&other)),
            binding(0, 22000, Some(&entry)),
            binding(1, 22001, Some(&entry)),
            binding(3, 22001, None),
        ],
        nodes: vec![entry, hop, other],
        ..State::default()
    }
}

fn config(plan: &Plan) -> Value {
    serde_json::from_str(&plan.config).expect("configuration is JSON")
}

#[test]
fn emits_sorted_loopback_listeners_and_deduplicates_dependency_first() {
    let mut state = fixture();
    let plan = compile(&state).unwrap();
    let actual = config(&plan);
    let entry = proxy_name(&state.nodes[0].id);
    let hop = proxy_name(&state.nodes[1].id);
    let other = proxy_name(&state.nodes[2].id);
    assert_eq!(plan.ports, [22000, 22001, 22002]);
    assert_eq!(actual["proxies"].as_array().unwrap().len(), 3);
    assert_eq!(actual["proxies"][0]["name"], hop);
    assert_eq!(actual["proxies"][1]["name"], entry);
    assert_eq!(actual["proxies"][1]["dialer-proxy"], hop);
    assert_eq!(actual["proxies"][2]["name"], other);
    assert_eq!(actual["rules"], json!(["MATCH,REJECT"]));
    assert_eq!(
        actual["profile"],
        json!({ "store-selected": false, "store-fake-ip": false })
    );
    for (index, name) in [entry.as_str(), entry.as_str(), other.as_str()]
        .into_iter()
        .enumerate()
    {
        assert_eq!(
            actual["listeners"][index],
            json!({
                "name": format!("am_port_{}", id(3, index)), "type": "mixed", "listen": "127.0.0.1",
                "port": 22000 + index, "proxy": name, "udp": false,
            })
        );
    }
    assert_eq!(
        plan.fingerprint,
        hex::encode(Sha256::digest(json!(plan.config).to_string()))
    );
    state.sources[0].last_read_at = "2027-01-02T00:00:00Z".to_owned();
    state.nodes.reverse();
    state.port_bindings.reverse();
    state.sources[0].groups.reverse();
    state.revision += 1;
    state.port_bindings[0].label = "Presentation only".to_owned();
    let reordered = compile(&state).unwrap();
    assert_eq!(reordered.config, plan.config);
    assert_eq!(reordered.fingerprint, plan.fingerprint);
    state.nodes[1].raw_mapping["password"] = json!("synthetic-replacement");
    assert_ne!(compile(&state).unwrap().fingerprint, plan.fingerprint);
}

#[test]
fn canonical_numbers_and_keys_follow_ecmascript_presentation() {
    assert_eq!(
        canonical(&json!({
            "\u{e000}": "bmp", "\u{10000}": "astral", "a": [1.0, -0.0, 0.000001, 0.0000001, 1e20, 1e21],
        })),
        concat!(
            "{\"a\":[1,0,0.000001,1e-7,100000000000000000000,1e+21],\"",
            "\u{10000}",
            "\":\"astral\",\"",
            "\u{e000}",
            "\":\"bmp\"}"
        )
    );
}

#[test]
fn validates_only_bound_listener_limits_and_rejects_unusable_dependencies() {
    let mut state = fixture();
    let bindings = state.port_bindings.clone();
    state.port_bindings = vec![binding(10, 0, None)];
    assert_eq!(compile(&state).err(), Some("empty"));
    state.port_bindings = bindings;
    state.port_bindings[1].port = 0;
    assert_eq!(compile(&state).err(), Some("invalid"));
    state.port_bindings[1].port = 22001;
    assert_eq!(compile(&state).err(), Some("invalid"));
    state.port_bindings[1].port = 22000;
    state.port_bindings[1].id = state.port_bindings[0].id.clone();
    assert_eq!(compile(&state).err(), Some("invalid"));
    state.port_bindings = (0..513)
        .map(|i| binding(i, 23000 + i as u16, Some(&state.nodes[0])))
        .collect();
    assert_eq!(compile(&state).err(), Some("invalid"));
    state.port_bindings.pop();
    assert_eq!(compile(&state).unwrap().ports.len(), 512);
    for status in ["missing", "ambiguous"] {
        state.nodes[1].source_status = status.to_owned();
        assert_eq!(compile(&state).err(), Some("notFixed"));
        assert!(supported(&state, &state.nodes[2].id));
    }
    state.nodes[1].source_status = "present".to_owned();
    state.nodes[1].raw_mapping["name"] = json!("Wrong name");
    assert_eq!(compile(&state).err(), Some("invalid"));
    assert_eq!(
        dto(&state)["nodes"][0]["materializationIssue"],
        json!({ "code": "dependency" })
    );
    state.nodes[1].raw_mapping["name"] = json!("Hop");
    assert_eq!(compile(&state).unwrap().ports.len(), 512);
}

#[test]
fn recognizes_all_supported_protocols_and_rejects_noncanonical_options() {
    let s = source(0, vec![]);
    let key = format!("{}=", "A".repeat(43));
    let protocols = [
        ("socks5", json!({})),
        (
            "http",
            json!({ "headers": {"Host": "front.example.invalid"} }),
        ),
        ("ss", json!({ "cipher": "none", "password": "" })),
        (
            "ssr",
            json!({ "cipher": "aes-128-cfb", "password": "synthetic", "obfs": "plain" }),
        ),
        (
            "vmess",
            json!({ "uuid": UUID, "alterId": 0, "cipher": "auto" }),
        ),
        ("vless", json!({ "uuid": UUID, "encryption": "none" })),
        ("trojan", json!({ "password": "synthetic" })),
        ("snell", json!({ "psk": "synthetic", "version": 3 })),
        (
            "ssh",
            json!({ "username": "synthetic", "password": "synthetic" }),
        ),
        ("anytls", json!({ "password": "synthetic" })),
        ("hysteria", json!({ "auth": "synthetic" })),
        (
            "hysteria2",
            json!({ "password": "synthetic", "ports": "443,30000-30004,65535" }),
        ),
        ("tuic", json!({ "uuid": UUID, "password": "synthetic" })),
        (
            "wireguard",
            json!({ "private-key": key, "public-key": key, "ip": "192.0.2.1", "reserved": [0, 2, 255] }),
        ),
        (
            "mieru",
            json!({ "username": "synthetic", "password": "synthetic", "transport": "TCP" }),
        ),
    ];
    let mut state = State {
        sources: vec![s.clone()],
        ..State::default()
    };
    for (index, (kind, fields)) in protocols.into_iter().enumerate() {
        state.nodes = vec![node(&s, index, "Outbound", kind, fields)];
        state.port_bindings = vec![binding(index, 24000, state.nodes.first())];
        assert_eq!(
            config(&compile(&state).unwrap())["proxies"][0]["type"],
            kind
        );
        if kind != "hysteria2" {
            state.nodes[0].raw_mapping["ports"] = json!("443-450");
            assert_eq!(compile(&state).err(), Some("notFixed"), "{kind}");
        }
    }
    for kind in ["direct", "reject", "SS", "synthetic-unknown"] {
        state.nodes[0].raw_mapping["type"] = json!(kind);
        assert_eq!(compile(&state).err(), Some("notFixed"));
        assert_eq!(
            dto(&state)["nodes"][0]["materializationIssue"],
            json!({ "code": "unsupportedProtocol" })
        );
    }
}

#[test]
fn projects_only_proved_vmess_aliases_and_keeps_raw_identity_for_reconciliation() {
    let mut state = fixture();
    let ws = json!({ "uuid": UUID, "dialer-proxy": "Gateway", "network": "ws",
        "ws-path": "/edge%20test?mode=ws", "ws-headers": { "Host": "ws.example.invalid" },
        "ws-opts": { "headers": { "Host": "ws.example.invalid" }, "max-early-data": 32 },
        "packet-addr": false, "xudp": true, "name-cert-verify": "cert.example.invalid",
    });
    state.nodes[0] = node(&state.sources[0], 0, "Entry", "vmess", ws);
    let original = state.nodes[0].raw_mapping.clone();
    let plan = compile(&state).unwrap();
    let out = &config(&plan)["proxies"][1];
    assert_eq!(
        out["ws-opts"],
        json!({ "path": "/edge%20test?mode=ws", "headers": { "Host": "ws.example.invalid" }, "max-early-data": 32 })
    );
    assert!(out.get("ws-path").is_none() && out.get("ws-headers").is_none());
    assert_eq!(state.nodes[0].raw_mapping, original);
    let mut modern = state.clone();
    let raw = modern.nodes[0].raw_mapping.as_object_mut().unwrap();
    raw.remove("ws-path");
    raw.remove("ws-headers");
    raw.get_mut("ws-opts").unwrap()["path"] = json!("/edge%20test?mode=ws");
    assert_eq!(compile(&modern).unwrap().fingerprint, plan.fingerprint);
    let ids = HashSet::from([state.nodes[0].id.clone()]);
    assert!(!preserves_bound_chains(&state, &modern, &ids));
    for (key, value, error, field) in [
        ("network", json!("tcp"), "unsupportedField", "ws-path"),
        ("ws-path", json!("/bad%xx"), "invalidField", "ws-path"),
        (
            "ws-headers",
            json!({ "Bad Header": "synthetic" }),
            "invalidField",
            "ws-headers",
        ),
        (
            "ws-headers",
            json!({ "Host": "synthetic\r\nother" }),
            "invalidField",
            "ws-headers",
        ),
        (
            "ws-opts",
            json!({ "path": "/other" }),
            "conflict",
            "ws-opts.path",
        ),
        (
            "ws-opts",
            json!({ "headers": { "Host": "other.example.invalid" } }),
            "conflict",
            "ws-opts.headers",
        ),
        ("packet-addr", json!("false"), "invalidField", "packet-addr"),
        ("xudp", json!(1), "invalidField", "xudp"),
        (
            "name-cert-verify",
            json!(true),
            "invalidField",
            "name-cert-verify",
        ),
        ("alter-id", json!(0), "unsupportedField", "alter-id"),
        (
            "serverName",
            json!("front.example.invalid"),
            "unsupportedField",
            "serverName",
        ),
    ] {
        state.nodes[0].raw_mapping = original.clone();
        state.nodes[0].raw_mapping[key] = value;
        assert_eq!(compile(&state).err(), Some("notFixed"), "{key}");
        assert_eq!(
            dto(&state)["nodes"][0]["materializationIssue"],
            json!({ "code": error, "field": field })
        );
    }
    state.nodes[0] = node(
        &state.sources[0],
        0,
        "Entry",
        "vmess",
        json!({ "uuid": UUID, "network": "grpc" }),
    );
    for limit in [
        "ping-interval",
        "max-connections",
        "min-streams",
        "max-streams",
    ] {
        for value in [
            json!(-1),
            json!(0.5),
            json!(false),
            json!("5"),
            json!(MAX_SAFE_INTEGER + 1),
        ] {
            state.nodes[0].raw_mapping["grpc-opts"] = json!({ (limit): value });
            assert_eq!(
                dto(&state)["nodes"][0]["materializationIssue"],
                json!({ "code": "invalidField", "field": format!("grpc-opts.{limit}") })
            );
        }
        state.nodes[0].raw_mapping["grpc-opts"] = json!({ (limit): MAX_SAFE_INTEGER });
        assert!(compile(&state).is_ok());
    }
}

#[test]
fn rejects_extra_or_file_backed_options_and_validates_hopping_without_expansion() {
    let mut state = fixture();
    let original = state.nodes[1].clone();
    for list in [
        "", "1-2,", "0-1", "3-2", "1-65536", "01-2", "+1-2", "１-２", "1-2\n",
    ] {
        state.nodes[1] = node(
            &state.sources[0],
            1,
            "Hop",
            "hysteria2",
            json!({ "ports": list, "password": "synthetic" }),
        );
        assert_eq!(compile(&state).err(), Some("notFixed"));
    }
    state.nodes[1].raw_mapping["ports"] = json!("1-65535,80,65535");
    assert!(compile(&state).is_ok());
    state.nodes[1]
        .raw_mapping
        .as_object_mut()
        .unwrap()
        .remove("port");
    assert_eq!(compile(&state).err(), Some("notFixed"));
    state.nodes[1] = node(
        &state.sources[0],
        1,
        "Hop",
        "ss",
        json!({
            "cipher": "aes-128-gcm", "password": "synthetic", "plugin": "v2ray-plugin",
            "plugin-opts": { "mode": "websocket", "tls": true, "path": "/edge" },
        }),
    );
    assert!(compile(&state).is_ok());
    state.nodes[1].raw_mapping["plugin-opts"]["certificate"] = json!("./synthetic.pem");
    assert_eq!(compile(&state).err(), Some("notFixed"));
    state.nodes[1] = original;
    state.nodes[1].raw_mapping["headers"] = json!({ "__proto__": "synthetic" });
    assert_eq!(compile(&state).err(), Some("notFixed"));
    state.nodes[1] = node(
        &state.sources[0],
        1,
        "Hop",
        "wireguard",
        json!({
            "private-key": "./synthetic.key", "public-key": format!("{}=", "A".repeat(43))
        }),
    );
    assert_eq!(
        dto(&state)["nodes"][1]["materializationIssue"],
        json!({ "code": "invalidField", "field": "private-key" })
    );
}

#[test]
fn fails_closed_on_cycles_ambiguity_and_reserved_names_and_recovers() {
    let state = fixture();
    let ids = HashSet::from([state.nodes[0].id.clone()]);
    assert!(preserves_bound_chains(&state, &state, &ids));
    let mut draft = state.clone();
    draft.sources[0].groups[1]["proxies"] = json!(["Gateway"]);
    assert!(!preserves_bound_chains(&state, &draft, &ids));
    assert!(supported(&draft, &draft.nodes[2].id));
    for alternate in [
        group("Inner", "hop"),
        group("Inner", "Hop "),
        group("Inner", "dIrEcT"),
        json!({ "name": "Inner", "type": "fallback", "proxies": ["Hop"] }),
        json!({ "name": "Inner", "type": "select", "proxies": ["Hop", "DIRECT"] }),
        json!({ "name": "Inner", "type": "select", "proxies": ["Hop"], "include-all": false }),
    ] {
        draft.sources[0].groups[1] = alternate;
        assert!(!preserves_bound_chains(&state, &draft, &ids));
        assert_eq!(compile(&draft).err(), Some("notFixed"));
    }
    draft.sources[0].groups[1] = state.sources[0].groups[1].clone();
    draft.sources[0].groups.push(group("Hop", "Entry"));
    assert_eq!(
        dto(&draft)["nodes"][1]["materializationIssue"],
        json!({ "code": "conflict", "field": "name" })
    );
    draft.sources[0].groups.pop();
    draft.nodes[2].id = draft.nodes[1].id.clone();
    assert_eq!(compile(&draft).err(), Some("notFixed"));
    draft.nodes[2].id = state.nodes[2].id.clone();
    draft.nodes[1].source_status = "missing".to_owned();
    assert!(!preserves_bound_chains(&state, &draft, &ids));
    draft.nodes[1] = state.nodes[1].clone();
    assert!(preserves_bound_chains(&state, &draft, &ids));
}

#[test]
fn dto_exposes_only_closed_diagnostics_and_public_display_data() {
    let mut state = fixture();
    state.sources[0].subscription_name = "https://source.example.invalid/hidden".to_owned();
    state.sources[0].usage =
        Some(json!({ "upload": 0, "total": 5, "unknownUsage": "sensitive-usage" }));
    state.sources[0].skipped_count = Some(1);
    state.sources[0].auto_update_minutes = Some(0);
    state.nodes[0].name = "../synthetic/private.pem".to_owned();
    state.nodes[0].raw_mapping["name"] = json!(state.nodes[0].name);
    state.nodes[1].raw_mapping["/synthetic/unknown-option"] = json!("sensitive-value");
    state.nodes[2].source_status = "missing".to_owned();
    state.nodes[2].raw_mapping["type"] = json!("f".repeat(64));
    state.port_bindings[1].label = "password=synthetic-label-secret".to_owned();
    state.port_bindings[1].description = Some("路径：C:/synthetic/description".to_owned());
    state.port_bindings[1].group = Some("  Primary / Secondary  ".to_owned());
    state.subscription_route = Some(
        json!({ "mode": "local", "port": 1080, "protocol": "socks5", "hiddenRoute": "sensitive-route" }),
    );
    let snapshot = dto(&state);
    assert_eq!(
        snapshot["sources"][0],
        json!({ "id": state.sources[0].id, "subscriptionName": "订阅名称已隐藏",
            "lastReadAt": state.sources[0].last_read_at, "nodeCount": 2, "usage": { "upload": 0, "total": 5 },
            "skippedCount": 1, "autoUpdateMinutes": 0,
        })
    );
    assert_eq!(snapshot["sources"][1]["nodeCount"], 0);
    assert_eq!(
        snapshot["nodes"][0]["materializationIssue"],
        json!({ "code": "dependency" })
    );
    assert_eq!(snapshot["nodes"][0]["boundPortCount"], 2);
    assert_eq!(
        snapshot["nodes"][1]["materializationIssue"],
        json!({ "code": "unsupportedField" })
    );
    assert!(snapshot["nodes"][2]["protocol"].is_null());
    assert!(snapshot["nodes"][2].get("materializationIssue").is_none());
    assert_eq!(
        snapshot["portBindings"][1],
        json!({
            "id": state.port_bindings[1].id, "port": 22000, "label": "标签内容已隐藏", "nodeId": state.nodes[0].id,
            "description": "描述内容已隐藏", "group": "Primary / Secondary",
            "draftTarget": { "nodeId": state.nodes[0].id, "nodeName": "节点名称已隐藏", "sourceName": "订阅名称已隐藏" },
        })
    );
    assert!(snapshot["portBindings"][3]["draftTarget"].is_null());
    assert_eq!(
        snapshot["subscriptionRoute"],
        json!({ "mode": "local", "port": 1080, "protocol": "socks5" })
    );
    let encoded = snapshot.to_string();
    for hidden in [
        "synthetic-url-secret",
        "synthetic-proxy-secret",
        "synthetic-label-secret",
        "unknown-option",
        "private.pem",
        "C:/synthetic",
        "proxy.example.invalid",
        "sensitive-",
        "rawMapping",
        "password",
        "groups",
    ] {
        assert!(
            !encoded.contains(hidden),
            "public DTO included synthetic marker {hidden}"
        );
    }
}

#[test]
fn resolves_a_deep_catalog_iteratively_and_reuses_the_valid_suffix() {
    let s = source(0, vec![]);
    let nodes: Vec<_> = (0..5000)
        .map(|i| {
            let fields = if i < 4999 {
                json!({ "dialer-proxy": format!("Node {}", i + 1) })
            } else {
                json!({})
            };
            node(&s, i, &format!("Node {i}"), "socks5", fields)
        })
        .collect();
    let mut state = State {
        sources: vec![s],
        nodes,
        ..State::default()
    };
    let mut resolver = Resolver::new(&state);
    assert!(resolver.resolve(&state.nodes[0].id).is_err());
    assert!(resolver.resolve(&state.nodes[5000 - 256].id).is_ok());
    assert!(resolver.resolve(&state.nodes[5000 - 257].id).is_err());
    assert_eq!(resolver.resolved_count(), 5000);
    state.port_bindings = vec![binding(0, 22000, Some(&state.nodes[5000 - 256]))];
    assert_eq!(
        config(&compile(&state).unwrap())["proxies"]
            .as_array()
            .unwrap()
            .len(),
        256
    );
}

#[test]
fn resolves_a_whole_snapshot_with_shared_suffixes() {
    let sources: Vec<_> = (0..10)
        .map(|index| source(index, vec![group("Gateway", "Node 0")]))
        .collect();
    let mut nodes = Vec::with_capacity(50_000);
    for (source_index, source) in sources.iter().enumerate() {
        for index in 0..5000 {
            let fields = if index == 0 {
                json!({})
            } else {
                json!({ "dialer-proxy": "Gateway" })
            };
            let mut node = node(
                source,
                source_index * 5000 + index,
                &format!("Node {index}"),
                "socks5",
                fields,
            );
            if index == 1 {
                node.source_status = "missing".to_owned();
            }
            nodes.push(node);
        }
    }
    let state = State {
        sources,
        nodes,
        ..State::default()
    };
    let mut resolver = Resolver::new(&state);
    assert_eq!(
        state
            .nodes
            .iter()
            .filter(|node| resolver.resolve(&node.id).is_ok())
            .count(),
        49_990
    );
    assert_eq!(resolver.resolved_count(), 50_010);
}
