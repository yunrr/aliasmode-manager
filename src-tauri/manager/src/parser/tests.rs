use super::{parse, Parsed};
use crate::model::Cancel;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use base64::Engine as _;
use serde_json::{json, Value};

const TROJAN: &str = "trojan://synthetic-password@relay.example.test#Retained";
const YAML: &str = "proxies: [{name: Local, type: future-protocol}]\n";
const UUID: &str = "de000000-0000-4000-8000-000000000001";

fn parses(text: &str) -> Parsed {
    parse(text, &Cancel::default()).expect("synthetic subscription parses")
}

fn reject(text: &str, code: &str) {
    let fault = parse(text, &Cancel::default())
        .err()
        .expect("synthetic input is rejected");
    assert_eq!(fault.code, code);
    assert_eq!(fault.stage, "subscription");
    assert!(!fault.retryable);
}

#[test]
fn plain_wrapped_and_decoded_document_selection() {
    let rows = format!("\u{feff}# <html> comment\r\nnot a node: discarded\r\n{TROJAN}\nunknown://fixture\n{TROJAN}");
    let wrapped = STANDARD.encode(&rows);
    let wrapped = format!("\t{}\r\n{} ", &wrapped[..17], &wrapped[17..]);
    for text in [&rows, &wrapped, &URL_SAFE_NO_PAD.encode(&rows)] {
        let parsed = parses(text);
        assert_eq!(parsed.payload.proxies.len(), 2);
        assert_eq!(parsed.payload.proxies[0]["name"], "Retained");
        assert_eq!(parsed.payload.skipped_count, Some(2));
        assert!(parsed.payload.groups.is_empty() && parsed.providers.is_empty());
    }
    let yaml = format!("notice: '<form> inert </form>'\nexample: |\n  {TROJAN}\n{YAML}");
    assert_eq!(
        parses(&STANDARD.encode(yaml)).payload.proxies[0]["name"],
        "Local"
    );
    let json = json!({"proxies": [{"name": "JSON", "type": "future-protocol"}]}).to_string();
    assert_eq!(parses(&json).payload.proxies[0]["name"], "JSON");
    for (text, code) in [
        (format!("{TROJAN}\r<!DOCTYPE html>"), "SUBSCRIPTION_HTML"),
        (
            format!("HTTP/1.1 403 Forbidden\n{TROJAN}"),
            "SUBSCRIPTION_FORMAT",
        ),
        (format!("{TROJAN}\n{YAML}"), "SUBSCRIPTION_FORMAT"),
        (format!("{YAML}{TROJAN}"), "SUBSCRIPTION_FORMAT"),
        (format!("notice: prose\n  {TROJAN}"), "SUBSCRIPTION_FORMAT"),
        (
            format!("{TROJAN}\n\"proxy-\\u0070roviders\": {{}}"),
            "SUBSCRIPTION_FORMAT",
        ),
        (
            "unknown://fixture\nhttps://relay.example.test/ordinary-page".to_owned(),
            "SUBSCRIPTION_EMPTY",
        ),
    ] {
        reject(&text, code);
        reject(&STANDARD.encode(text), code);
    }
    let unicode = "hy2://auth@relay.example.test#AA🧾BB🧿x";
    let encoded = STANDARD.encode(unicode);
    assert_eq!(
        parses(encoded.trim_end_matches('=')).payload.proxies[0]["name"],
        "AA🧾BB🧿x"
    );
    for text in [
        "A".into(),
        "YR==".into(),
        "AA+_".into(),
        "Y=Q=".into(),
        "YQ=".into(),
        "YQ===".into(),
        STANDARD.encode([0xc3, 0x28]),
        STANDARD.encode(STANDARD.encode(TROJAN)),
    ] {
        reject(&text, "SUBSCRIPTION_FORMAT");
    }
}

#[test]
fn yaml_projects_literal_fields_with_merge_and_provider_order() {
    let source = r#"
---
alpha: &alpha {type: ss, server: relay.example.test, port: 443, cipher: aes-128-gcm, password: synthetic}
spare: &spare {server: spare.example.test, port: 8443, udp: true}
proxies:
  - &node {name: ' 前置 ', <<: [*alpha, *spare], port: 445.0, short-id: !!str 1234}
  - null
  - {name: Missing, type: ss}
  - *node
proxy-providers:
  z-first: &remote {type: http, url: 'https://B.data.example.net:443/fixture', path: ./providers/cache.yaml, interval: 60, health-check: {enable: true, timeout: 3, expected-status: 200-299}}
  a-duplicate: {<<: *remote, url: 'https://b.data.example.net/fixture'}
  b-inline: {type: inline, payload: [{type: future-protocol, name: Inline, extra: null}, false]}
  c-second: {type: http, url: 'https://A.data.example.net/fixture'}
proxy-groups: [{name: Fixed, type: select, proxies: [' 前置 '], use: [inert]}]
ignored: !!seq [null, .5, 0x20]
...
"#;
    let parsed = parses(source);
    assert_eq!(
        parsed.providers,
        [
            "https://B.data.example.net:443/fixture",
            "https://A.data.example.net/fixture"
        ]
    );
    assert_eq!(parsed.payload.skipped_count, Some(3));
    let proxy = json!({"name": " 前置 ", "type": "ss", "server": "relay.example.test", "port": 445, "cipher": "aes-128-gcm", "password": "synthetic", "short-id": "1234", "udp": true});
    assert_eq!(
        parsed.payload.proxies,
        [
            proxy.clone(),
            proxy,
            json!({"name": "Inline", "type": "future-protocol", "extra": null})
        ]
    );
    assert_eq!(
        parsed.payload.groups,
        [json!({"name": "Fixed", "type": "select", "proxies": [" 前置 "], "use": ["inert"]})]
    );
    assert!(parsed.payload.usage.is_none());

    let remote_only = parses("proxies: ~\nproxy-groups:\nproxy-providers: {remote: {type: http, url: https://data.example.net/abc}}");
    assert!(remote_only.payload.proxies.is_empty());
    assert!(remote_only.payload.groups.is_empty());
    assert_eq!(remote_only.providers.len(), 1);
}

#[test]
fn yaml_rejects_untrusted_structure_and_provider_settings_as_distinct_faults() {
    for bad in [
        "proxies: []",
        "---\nproxies: []",
        "ignored: {a: 1, 'a': 2}",
        "ignored: {12: a}",
        "ignored: {constructor: unexpected}",
        "ignored: {<<: {__proto__: x}}",
        "ignored: {'<<': {x: 1}}",
        "ignored: {<<: [false]}",
        "ignored: &cycle {<<: *cycle}",
        "ignored: [*ahead, &ahead {}]",
        "ignored: &cycle [*cycle]",
        "ignored: *missing",
        "ignored: !custom v",
        "ignored: !!timestamp 2020-01-02",
        "ignored: .inf",
        "ignored: [a, b",
        "proxy-groups: [null]",
        "proxy-groups: {}",
        "ignored: a\0b",
    ] {
        reject(&format!("{YAML}{bad}"), "SUBSCRIPTION_FORMAT");
    }
    for bad in [
        "null",
        "[]",
        "{bad: {type: file, path: ./cache.yaml}}",
        "{bad: {type: inline, payload: null}}",
        "{bad: {type: http, url: http://data.example.net/}}",
        "{bad: {type: http, url: https://127.0.0.1/}}",
        "{bad: {type: http, url: https://127.1/}}",
        "{bad: {type: http, url: 'https://[::ffff:127.0.0.1]/'}}",
        "{bad: {type: http, url: https://%64ata.example.net/}}",
        "{bad: {type: http, url: https://data.example.net/%00}}",
        "{bad: {type: http, url: https://localhost/}}",
        "{bad: {type: http, url: https://hidden.home.arpa/}}",
        "{bad: {type: http, url: https://fixture@data.example.net/}}",
        "{bad: {type: http, url: 'https://data.example.net/#fixture'}}",
        "{bad: {type: http, url: https://data.example.net/, path: ../cache.yaml}}",
        "{bad: {type: http, url: https://data.example.net/, health-check: {enable: 1}}}",
        "{bad: {type: http, url: https://data.example.net/, override: {udp: false}}}",
    ] {
        reject(
            &format!("{YAML}proxy-providers: {bad}"),
            "SUBSCRIPTION_PROVIDER",
        );
    }
    reject("proxies: null", "SUBSCRIPTION_FORMAT");
    reject("proxies: []", "SUBSCRIPTION_EMPTY");
    reject("proxy-providers: {}", "SUBSCRIPTION_EMPTY");
}

#[test]
fn uri_families_preserve_their_accepted_fields() {
    let key = URL_SAFE_NO_PAD.encode([7; 32]);
    let vmess = STANDARD.encode(json!({"add": "2001:db8::2", "id": UUID, "port": 8443, "aid": "0", "net": "ws", "ps": "VMess", "type": "none", "tls": "tls", "path": "/payload?ed=1024&keep=1", "host": "front.example.test", "alpn": ["h2"], "fp": "firefox", "authenticatedLength": false, "authenticated_length": 0, "globalPadding": true}).to_string());
    let ssr = URL_SAFE_NO_PAD.encode(format!("2001:db8::1:8388:auth_aes128_sha1:aes-128-cfb:tls1.2_ticket_auth:{}/?remarks={}&obfsparam={}&protoparam={}", URL_SAFE_NO_PAD.encode("synth%auth"), URL_SAFE_NO_PAD.encode("SSR"), URL_SAFE_NO_PAD.encode("front.example.test"), URL_SAFE_NO_PAD.encode("123:synthetic-part")));
    let legacy_ss = STANDARD.encode("chacha20-ietf-poly1305:synth%25@auth@edge.example.test:8388");
    let cases = [
        (format!("ss://{legacy_ss}#Legacy"), json!({"type": "ss", "cipher": "chacha20-ietf-poly1305", "password": "synth%25@auth"})),
        ("ss://aes-128-gcm:synthetic+pass@[2001:db8::1]:8388/?plugin=v2ray-plugin%3Btls%3Bpath%3D%2Fedge%3Bmux%3D0&uot=1&udp_over_tcp_version=2#SIP002".to_owned(), json!({"type": "ss", "server": "2001:db8::1", "password": "synthetic+pass", "plugin": "v2ray-plugin", "plugin-opts": {"mode": "websocket", "tls": true, "mux": false, "path": "/edge"}, "udp-over-tcp": true, "udp-over-tcp-version": 2})),
        (format!("ssr://{ssr}?udp=1"), json!({"type": "ssr", "name": "SSR", "server": "2001:db8::1", "password": "synth%auth", "udp": true, "obfs-param": "front.example.test", "protocol-param": "123:synthetic-part"})),
        (format!("vmess://{vmess}"), json!({"type": "vmess", "name": "VMess", "server": "2001:db8::2", "port": 8443, "network": "ws", "tls": true, "alpn": ["h2"], "authenticated-length": false, "global-padding": true, "client-fingerprint": "firefox", "ws-opts": {"headers": {"Host": "front.example.test"}, "max-early-data": 1024, "path": "/payload?keep=1"}})),
        (format!("vless://{UUID}@edge.example.test?type=raw&security=reality&pbk={key}&sid=00ab&spx=%2F&flow=xtls-rprx-vision&packet-encoding=xudp#Raw"), json!({"type": "vless", "uuid": UUID, "network": "tcp", "tls": true, "flow": "xtls-rprx-vision", "packet-encoding": "xudp", "reality-opts": {"public-key": key, "short-id": "00ab"}})),
        (format!("vless://{UUID}@edge.example.test?type=h2&host=front.example.test,peer.example.test&path=%2Fedge#H2"), json!({"type": "vless", "network": "h2", "tls": false, "h2-opts": {"host": ["front.example.test", "peer.example.test"], "path": "/edge"}})),
        ("trojan://synthetic-auth@edge.example.test?type=grpc&serviceName=edge.v1&peer=front.example.test&alpn=h2#RPC".to_owned(), json!({"type": "trojan", "network": "grpc", "tls": true, "skip-cert-verify": false, "sni": "front.example.test", "grpc-opts": {"grpc-service-name": "edge.v1"}})),
        ("hy2://synthetic-user:synthetic-auth@[2001:db8::1]:443,2000-2004/?obfs=salamander&obfs-password=synth%2Bmist&allowInsecure=true#Hop".to_owned(), json!({"type": "hysteria2", "port": 443, "ports": "443,2000-2004", "obfs-password": "synth+mist", "skip-cert-verify": true})),
        ("hysteria://edge.example.test?auth=synth%25auth&protocol=wechat-video&upmbps=20&down=80Mbps&obfs=synthetic-obfs#Legacy".to_owned(), json!({"type": "hysteria", "protocol": "wechat-video", "up": "20 Mbps", "down": "80 Mbps", "auth-str": "synth%auth", "obfs": "synthetic-obfs"})),
        (format!("tuic://{UUID}:synthetic%40auth@edge.example.test?congestion_control=bbr&udp_relay_mode=native&reduce_rtt=1&disable_sni=0&heartbeat_interval=10000#TUIC"), json!({"type": "tuic", "password": "synthetic@auth", "congestion-controller": "bbr", "udp-relay-mode": "native", "reduce-rtt": true, "disable-sni": false, "heartbeat-interval": 10000})),
        ("anytls://synthetic@edge.example.test?fp=chrome&idle_session_timeout=30&min_idle_session=0#AnyTLS".to_owned(), json!({"type": "anytls", "client-fingerprint": "chrome", "idle-session-timeout": 30, "min-idle-session": 0})),
        ("socks5h://synth-user:synth%3Aauth@edge.example.test?udp=false#SOCKS".to_owned(), json!({"type": "socks5", "username": "synth-user", "password": "synth:auth", "port": 1080, "udp": false})),
        ("https://synth-user:synth-auth@edge.example.test:8443#HTTPS".to_owned(), json!({"type": "http", "port": 8443, "tls": true, "skip-cert-verify": false})),
        ("http-proxy://edge.example.test#Proxy".to_owned(), json!({"type": "http", "port": 80})),
        ("https-proxy://edge.example.test#Proxy".to_owned(), json!({"type": "http", "port": 443, "tls": true})),
    ];
    let source = cases
        .iter()
        .map(|(text, _)| text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let parsed = parses(&source);
    assert_eq!(parsed.payload.skipped_count, None);
    assert_eq!(parsed.payload.proxies.len(), cases.len());
    for (proxy, (_, expected)) in parsed.payload.proxies.iter().zip(cases) {
        for (field, value) in expected.as_object().unwrap() {
            assert_eq!(proxy.get(field), Some(value), "projection of {field}");
        }
    }
}

#[test]
fn uri_ambiguity_cannot_silently_change_an_outbound_or_publish_its_credential() {
    let duplicate = STANDARD.encode(format!(
        r#"{{"id":"{UUID}","add":"relay.example.test","tls":"tls","\u0074ls":"none"}}"#
    ));
    let conflicting = STANDARD.encode(json!({"id": UUID, "add": "relay.example.test", "authenticatedLength": true, "authenticated_length": false}).to_string());
    let uri = "hy2://placeholder@relay.example.test#Valid";
    let invalid = [
        "https://edge.example.test:443/#Website".into(), "https://user:auth@edge.example.test:443/report#Website".into(),
        "hy2://auth@192.000.2.1#IP".into(), "hy2://auth@[2001:db8::1%25zone]#IP".into(),
        "hy2://auth@relay.example.test:443,444?ports=443,445#Fixture".into(),
        "hy2://auth@relay.example.test:443?insecure=0&%49nsecure=1#Fixture".into(),
        "hy2://auth@relay.example.test:443?insecure=0&allow-insecure=true#Fixture".into(),
        "hy2://auth@relay.example.test:443?tls.min-version=1.2#Fixture".into(),
        "hy2://auth@relay.example.test:443?constructor=odd#Fixture".into(),
        "hy2://ab%3Asynthetic-only@relay.example.test#Before%20%25ab%253Asyn%2574hetic%252donly%25f%20after".into(),
        "hy2://ab%3Asynthetic-only@relay.example.test#Before%20%25ab%25253Asynthetic-only%25f%20after".into(),
        "hy2://auth@relay.example.test:443#n%0AInjection".into(),
        "ss://aes-128-gcm:auth@relay.example.test:443?plugin=anything.exe%3Btls#Fixture".into(),
        "ss://aes-128-gcm:auth@relay.example.test:443?udp-over-tcp-version=2#Fixture".into(),
        format!("vmess://{duplicate}"), format!("vmess://{conflicting}"),
        format!("vless://{UUID}@relay.example.test?network=ws&transport=grpc#Fixture"),
        format!("vless://{UUID}@relay.example.test?type=ws&security=none&fp=chrome#Fixture"),
        format!("vless://{UUID}@relay.example.test?type=httpupgrade&ed=1024#Fixture"),
        format!("vless://{UUID}@relay.example.test#{}", UUID.to_uppercase()),
    ];
    for line in &invalid {
        reject(line, "SUBSCRIPTION_EMPTY");
    }
    let mut list = invalid.join("\n");
    list.push('\n');
    list.push_str(uri);
    let parsed = parses(&list);
    assert_eq!(parsed.payload.proxies.len(), 1);
    assert_eq!(parsed.payload.skipped_count, Some(invalid.len()));
    let a = parses("hy2://fixture-auth@edge.example.test");
    let b = parses("hysteria2://rotated@EDGE.example.test:443#%20");
    let name: &Value = &a.payload.proxies[0]["name"];
    assert_eq!(name, &b.payload.proxies[0]["name"]);
    assert_eq!(name.as_str().unwrap().len(), "hysteria2-".len() + 16);
}

#[test]
fn independent_limits_and_cancel_never_return_partial_documents() {
    let oversized = "x".repeat(4 * 1024 * 1024 + 1);
    reject(&oversized, "SUBSCRIPTION_LIMIT");
    let maximum = format!("{}\n{TROJAN}", "unknown://fixture\n".repeat(4_999));
    assert_eq!(parses(&maximum).payload.skipped_count, Some(4_999));
    reject(&format!("{maximum}\nrow"), "SUBSCRIPTION_LIMIT");
    reject(
        &format!("{TROJAN}\n{}", "x".repeat(8_193)),
        "SUBSCRIPTION_LIMIT",
    );
    let fields = (0..65)
        .map(|n| format!("f{n}="))
        .collect::<Vec<_>>()
        .join("&");
    reject(
        &format!("{TROJAN}\nss://aes-128-gcm:auth@relay.example.test:443?{fields}#Fixture"),
        "SUBSCRIPTION_LIMIT",
    );
    reject(
        &format!("hy2://auth@relay.example.test#{}", "界".repeat(1_025)),
        "SUBSCRIPTION_LIMIT",
    );
    for depth in [36, 90] {
        reject(
            &format!("{YAML}ignored: {}0{}", "[".repeat(depth), "]".repeat(depth)),
            "SUBSCRIPTION_LIMIT",
        );
    }
    let mut aliases = format!("{YAML}a0: &a0 [0]\n");
    for i in 1..=7 {
        aliases.push_str(&format!(
            "a{i}: &a{i} [{} *a{}]\n",
            format!("*a{}, ", i - 1).repeat(7),
            i - 1
        ));
    }
    reject(&aliases, "SUBSCRIPTION_LIMIT");
    let mut depth = format!("{YAML}a0: &a0 0\n");
    for i in 1..=34 {
        depth.push_str(&format!("a{i}: &a{i} [*a{}]\n", i - 1));
    }
    reject(&depth, "SUBSCRIPTION_LIMIT");
    reject(
        &format!(
            "{YAML}value: &s {}\nignored: [{}*s]",
            "x".repeat(1_000_000),
            "*s,".repeat(10)
        ),
        "SUBSCRIPTION_LIMIT",
    );
    let mut providers = String::from("proxy-providers:\n");
    for i in 0..8 {
        providers.push_str(&format!(
            "  p{i}: {{type: http, url: https://fixture.example.net/{i}}}\n"
        ));
    }
    assert_eq!(parses(&providers).providers.len(), 8);
    providers.push_str("  p8: {type: http, url: https://fixture.example.net/8}\n");
    reject(&providers, "SUBSCRIPTION_LIMIT");
    let cancel = Cancel::default();
    cancel.cancel();
    assert_eq!(parse(YAML, &cancel).err().unwrap().code, "CANCELLED");
}
