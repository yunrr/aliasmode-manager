use super::*;
use flate2::write::{GzEncoder, ZlibEncoder};
use flate2::Compression;
use serde_json::json;
use std::cell::RefCell;
use std::io::Cursor;
use std::sync::mpsc;

const SOURCE: &str = "https://source.example.net:9443/fixture?k=%2F";
const CHILD: &str = "https://child.example.net/provider";
const V4: &str = "1.1.1.1";
const V6: &str = "2606:4700::1111";

fn fixture_deadline() -> Deadline {
    Deadline::new(Duration::from_secs(20), &Cancel::default())
}

fn addresses(items: &[&str]) -> Vec<IpAddr> {
    items.iter().map(|ip| ip.parse().unwrap()).collect()
}

#[test]
fn retains_original_http_authority_and_pins_one_vetted_address() {
    let target = Target::parse("HTTPS://BÜCHER.example.net.:9443/a?fixture=%2F").unwrap();
    let origin = target
        .pin(&fixture_deadline(), &|host, _| {
            assert_eq!(host, "xn--bcher-kva.example.net");
            Ok(addresses(&[V6, V4]))
        })
        .unwrap();
    assert_eq!(origin.address.to_string(), "[2606:4700::1111]:9443");
    assert_eq!(origin.origin.host, "xn--bcher-kva.example.net.:9443");
    assert_eq!(origin.origin.hostname, "xn--bcher-kva.example.net");
    let mut request = Vec::new();
    transport::request(&mut request, &origin.origin, false).unwrap();
    assert_eq!(request, b"GET /a?fixture=%2F HTTP/1.1\r\nHost: xn--bcher-kva.example.net.:9443\r\nUser-Agent: mihomo/1.19.35\r\nAccept-Encoding: gzip, deflate, br, identity\r\nConnection: close\r\n\r\n");
    let literal = Target::parse("https://[2606:4700::1111]/")
        .unwrap()
        .pin(&fixture_deadline(), &|_, _| {
            panic!("a literal needs no DNS")
        })
        .unwrap();
    assert_eq!(literal.origin.literal, Some(V6.parse().unwrap()));
    assert_eq!(literal.origin.host, "[2606:4700::1111]");
    assert_eq!(literal.origin.hostname, V6);
}

#[test]
fn rejects_unsafe_literals_names_aliases_and_mixed_answers() {
    for url in [
        "http://fixture.example.net/",
        "https:/fixture.example.net/",
        "https:///fixture.example.net/",
        "https://@fixture.example.net/",
        "https://x@fixture.example.net/",
        "https://fixture.example.net/#",
        "https://fixture.example.net\\path",
        "https://fixture.example.net/\tpath",
        "https://fixture.example.net/\u{202e}path",
        "https://fixture.example.net/%0a",
        "https://fixture%2eexample.net",
        "https://fixture.example.net:",
        "https://fixture.example.net:0",
        "https://fixture.example.net:65536",
        "https://localhost",
        "https://host.local",
        "https://fixture.home.arpa",
        "https://-fixture.example.net",
        "https://1.1.1",
        "https://0x01010101",
        "https://1.1.1.1.",
        "https://0177.0.0.1",
        "https://127.0.0.1",
        "https://[::1]",
        "https://[::ffff:1.1.1.1]",
        "https://[fe80::1%25zone]",
    ] {
        assert_eq!(
            Target::parse(url).err().unwrap().code,
            "SUBSCRIPTION_URL",
            "{url}"
        );
    }
    for address in [
        "0.2.3.4",
        "10.4.3.2",
        "100.64.0.1",
        "127.1.2.3",
        "169.254.10.1",
        "172.31.0.1",
        "192.0.0.9",
        "192.0.2.1",
        "192.31.196.1",
        "192.52.193.1",
        "192.88.99.1",
        "192.168.10.1",
        "192.175.48.1",
        "198.19.0.1",
        "198.51.100.1",
        "203.0.113.1",
        "224.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::ffff:1.1.1.1",
        "64:ff9b::101:101",
        "100::1",
        "2001::1",
        "2001:db8::1",
        "2002::1",
        "2620:4f:8000::1",
        "3fff::1",
        "fc00::1",
        "fe80::1",
        "ff02::1",
    ] {
        assert_eq!(
            target::select_public(&addresses(&[V4, V6, address]))
                .unwrap_err()
                .code,
            "SUBSCRIPTION_URL"
        );
    }
    assert_eq!(target::select_public(&[]).unwrap_err(), fetch());
    assert_eq!(
        target::select_public(&addresses(&[V6, V4]))
            .unwrap()
            .to_string(),
        V6
    );
}

struct FixtureIo {
    response: Cursor<Vec<u8>>,
    output: Vec<u8>,
}

impl FixtureIo {
    fn new(response: &[u8]) -> Self {
        Self {
            response: Cursor::new(response.to_vec()),
            output: Vec::new(),
        }
    }
}

impl Read for FixtureIo {
    fn read(&mut self, bytes: &mut [u8]) -> io::Result<usize> {
        self.response.read(bytes)
    }
}

impl Write for FixtureIo {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.output.extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[test]
fn connect_writes_the_validated_authority_and_rejects_bad_proxy_replies() {
    let addr = "[2606:4700::1111]:9443";
    let mut stream = FixtureIo::new(b"HTTP/1.1 200 OK\r\n\r\n");
    transport::http_connect(&mut stream, addr, false).unwrap();
    assert_eq!(stream.output, b"CONNECT [2606:4700::1111]:9443 HTTP/1.1\r\nHost: [2606:4700::1111]:9443\r\nConnection: keep-alive\r\n\r\n");
    for reply in [
        b"HTTP/1.1 407 Authentication Required\r\n\r\n".as_slice(),
        b"HTTP/1.1 302 Moved\r\n\r\n",
        b"HTTP/1.1 200 OK\r\n\r\nunsolicited",
        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\n",
        b"HTTP/1.1 200 OK\n\n",
        b"HTTP/1.1 200 OK\r\nX: partial\r\n",
    ] {
        assert!(transport::http_connect(&mut FixtureIo::new(reply), addr, false).is_err());
    }
    let non_200 = b"HTTP/1.1 201 Created\r\n\r\n";
    assert!(transport::http_connect(&mut FixtureIo::new(non_200), addr, true).is_err());
    assert!(transport::http_connect(&mut FixtureIo::new(non_200), addr, false).is_ok());
    assert!(Proxy::parse(Some(("https", 8080))).is_err());
    assert!(Proxy::parse(Some(("socks5", 0))).is_err());
}

#[test]
fn socks5_uses_no_authentication_and_encodes_only_the_pinned_ip() {
    for (ip, address_type) in [(V4, 1), (V6, 4)] {
        let address = ip.parse::<IpAddr>().unwrap();
        let mut io = FixtureIo::new(&[5, 0, 5, 0, 0, 3, 1, b'x', 0, 7]);
        let endpoint = (address, 9443).into();
        transport::socks_connect(&mut io, endpoint, |io| {
            assert_eq!(io.output, [5, 1, 0]);
            Ok(())
        })
        .unwrap();
        let mut expected = vec![5, 1, 0, 5, 1, 0, address_type];
        match address {
            IpAddr::V4(ip) => expected.extend(ip.octets()),
            IpAddr::V6(ip) => expected.extend(ip.octets()),
        }
        expected.extend(9443_u16.to_be_bytes());
        assert_eq!(io.output, expected);
    }
    for reply in [
        &[5, 2][..],
        &[4, 0],
        &[5, 0, 5, 1, 0, 1],
        &[5, 0, 5, 0, 1, 1],
        &[5, 0, 5, 0, 0, 3, 0],
        &[5, 0, 5, 0, 0, 4, 1],
    ] {
        assert!(transport::socks_connect(
            &mut FixtureIo::new(reply),
            "1.1.1.1:443".parse().unwrap(),
            |_| Ok(())
        )
        .is_err());
    }
    let mut io = FixtureIo::new(&[5, 0, 1]);
    assert!(
        transport::socks_connect(&mut io, "1.1.1.1:443".parse().unwrap(), |_| Err(
            http::invalid()
        ))
        .is_err()
    );
    assert_eq!(io.output, [5, 1, 0]);
}

fn fixed_body(encoding: &str, bytes: &[u8]) -> Vec<u8> {
    let mut response = format!(
        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nContent-Encoding: {encoding}\r\n\r\n",
        bytes.len()
    )
    .into_bytes();
    response.extend(bytes);
    response
}

fn response(bytes: &[u8], budget: &mut Budget) -> Api<(String, Option<Value>)> {
    body::download_body(&mut BufReader::new(bytes), budget, &fixture_deadline())
}

#[test]
fn subscription_framing_rejects_redirects_ambiguous_or_incomplete_bodies() {
    for bytes in [
        b"HTTP/1.1 302 Moved\r\nLocation: https://fixture.example.net/\r\n\r\n".as_slice(),
        b"HTTP/1.1 200 OK\r\n\r\ngood", b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\ngood",
        b"HTTP/1.1 200 OK\r\nContent-Length: 3\r\n\r\ngood",
        b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nContent-Length: 4\r\n\r\ngood",
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 4\r\n\r\n4\r\ngood\r\n0\r\n\r\n",
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ngood\r\n",
        b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\ngood\r\n0\r\nContent-Length: 0\r\n\r\n",
        b"HTTP/1.1 200 OK\r\nContent-Length: 1\r\nContent-Encoding: gzip, identity\r\n\r\na",
    ] {
        assert_eq!(response(bytes, &mut Budget::default()).unwrap_err(), fetch());
    }
    for status in [401, 403] {
        let bytes = format!("HTTP/1.1 {status} Denied\r\n\r\n");
        assert_eq!(
            response(bytes.as_bytes(), &mut Budget::default())
                .unwrap_err()
                .code,
            "SUBSCRIPTION_AUTH"
        );
    }
    assert_eq!(
        response(
            &fixed_body("identity", &[0xc3, 0x28]),
            &mut Budget::default()
        )
        .unwrap_err()
        .code,
        "SUBSCRIPTION_FORMAT"
    );
    let chunked = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n2;x=fixture\r\ngo\r\n2\r\nod\r\n0\r\nX-Fixture: ok\r\n\r\n";
    assert_eq!(response(chunked, &mut Budget::default()).unwrap().0, "good");
}

#[test]
fn strict_compression_completion_and_cumulative_wire_and_output_budgets() {
    let input = "合成节点".repeat(2_000);
    let mut gzip = GzEncoder::new(Vec::new(), Compression::default());
    gzip.write_all(input.as_bytes()).unwrap();
    let mut zlib = ZlibEncoder::new(Vec::new(), Compression::default());
    zlib.write_all(input.as_bytes()).unwrap();
    let mut brotli = Vec::new();
    {
        let mut encoder = brotli::CompressorWriter::new(&mut brotli, 4096, 4, 20);
        encoder.write_all(input.as_bytes()).unwrap();
    }
    for (encoding, bytes) in [
        ("gzip", gzip.finish().unwrap()),
        ("deflate", zlib.finish().unwrap()),
        ("br", brotli),
    ] {
        let framed = fixed_body(encoding, &bytes);
        let mut budget = Budget {
            wire: bytes.len() * 2,
            decoded: input.len() + 1,
        };
        assert_eq!(response(&framed, &mut budget).unwrap().0, input);
        assert_eq!(budget.wire, bytes.len());
        assert_eq!(budget.decoded, 1);
        assert_eq!(response(&framed, &mut budget).unwrap_err(), limit());
        let truncated = fixed_body(encoding, &bytes[..bytes.len() - 1]);
        assert_eq!(
            response(&truncated, &mut Budget::default()).unwrap_err(),
            fetch()
        );
    }
    let mut budget = Budget {
        wire: 4,
        decoded: 20,
    };
    let base = fixed_body("identity", b"good");
    assert!(response(&base, &mut budget).is_ok());
    assert_eq!(response(&base, &mut budget).unwrap_err(), limit());
    let oversized = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n400001\r\n";
    assert_eq!(
        response(oversized, &mut Budget::default()).unwrap_err(),
        limit()
    );
}

#[test]
fn usage_only_accepts_unique_safe_integer_fields_from_the_preferred_header() {
    let bytes = b"HTTP/1.1 200 OK\r\nContent-Length: 4\r\nSubscription-Userinfo: Userinfo: upload=0; download=1; DOWNLOAD=2; total=9007199254740992; expire=1780000000; custom=34\r\nX-Subscription-Userinfo: total=22\r\n\r\ngood";
    assert_eq!(
        response(bytes, &mut Budget::default()).unwrap().1,
        Some(json!({"upload": 0, "expire": 1780000000}))
    );
    let bytes = b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\nX-Subscription-Userinfo: TOTAL=9007199254740991; expire=0\r\n\r\n";
    assert_eq!(
        response(bytes, &mut Budget::default()).unwrap().1,
        Some(json!({"total": 9_007_199_254_740_991_u64, "expire": 0}))
    );
}

fn provider_list(urls: &[&str]) -> String {
    let mut yaml = String::from("proxy-providers:\n");
    for (index, url) in urls.iter().enumerate() {
        yaml.push_str(&format!("  source-{index}: {{type: http, url: '{url}'}}\n"));
    }
    yaml
}

fn yaml_node(name: &str) -> String {
    format!("proxies: [{{name: '{name}', type: http, server: node.example.net, port: 80}}]\nproxy-groups: [{{name: 'Group {name}', type: select, proxies: ['{name}']}}]\n")
}

fn load_fixture(
    root: &str,
    child: &str,
    private_provider: bool,
    requests: &mut Vec<String>,
) -> Api<Payload> {
    let source = Target::parse(SOURCE).unwrap();
    let cancel = Cancel::default();
    load_with(
        &source,
        &cancel,
        &fixture_deadline(),
        |host, _| {
            if host == source.hostname {
                Ok(addresses(&[V4]))
            } else if private_provider {
                Ok(addresses(&[V6, "192.168.1.2"]))
            } else {
                Ok(addresses(&[V6]))
            }
        },
        |origin, _budget, _| {
            requests.push(origin.address.to_string());
            if origin.origin.hostname == source.hostname {
                Ok((root.to_owned(), Some(json!({"upload": 12}))))
            } else {
                Ok((child.to_owned(), Some(json!({"download": 34}))))
            }
        },
    )
}

#[test]
fn imports_one_level_providers_in_order_and_uses_only_source_usage() {
    let root =
        yaml_node("Root") + &provider_list(&[CHILD, "https://additional.example.net/proxies"]);
    let child = yaml_node("Child");
    let mut requests = Vec::new();
    let payload = load_fixture(&root, &child, false, &mut requests).unwrap();
    assert_eq!(
        requests,
        [
            "1.1.1.1:9443",
            "[2606:4700::1111]:443",
            "[2606:4700::1111]:443"
        ]
    );
    let names: Vec<_> = payload
        .proxies
        .iter()
        .map(|node| node["name"].as_str().unwrap())
        .collect();
    assert_eq!(names, ["Root", "Child", "Child"]);
    assert_eq!(payload.groups.len(), 3);
    assert_eq!(payload.usage, Some(json!({"upload": 12})));
    requests.clear();
    let provider_only = provider_list(&[CHILD, CHILD]);
    let payload = load_fixture(&provider_only, &child, false, &mut requests).unwrap();
    assert_eq!(payload.proxies.len(), 1);
    assert_eq!(requests.len(), 2);
}

#[test]
fn provider_rejections_stop_before_unapproved_requests_or_partial_results() {
    let child = yaml_node("Child");
    let url = "https://source.example.net.:9443/fixture?k=%2F";
    let over_limit: Vec<_> = (0..9).map(|index| format!("{CHILD}/{index}")).collect();
    let at_limit: Vec<_> = over_limit[..8].iter().map(String::as_str).collect();
    let mut requests = Vec::new();
    let payload = load_fixture(&provider_list(&at_limit), &child, false, &mut requests).unwrap();
    assert_eq!(payload.proxies.len(), 8);
    assert_eq!(requests.len(), 9);

    for (urls, wanted) in [
        (vec![url], "SUBSCRIPTION_PROVIDER"),
        (
            vec![CHILD, "https://child.example.net./provider"],
            "SUBSCRIPTION_PROVIDER",
        ),
        (
            over_limit.iter().map(String::as_str).collect(),
            "SUBSCRIPTION_LIMIT",
        ),
    ] {
        let mut requests = Vec::new();
        let root = yaml_node("Root") + &provider_list(&urls);
        assert_eq!(
            load_fixture(&root, &child, false, &mut requests)
                .err()
                .map(|fault| fault.code),
            Some(wanted),
            "provider URLs: {urls:?}"
        );
        assert_eq!(requests.len(), 1);
    }
    let root = yaml_node("Root") + &provider_list(&[CHILD, "https://later.example.net/provider"]);
    let mut requests = Vec::new();
    assert_eq!(
        load_fixture(&root, &child, true, &mut requests)
            .err()
            .unwrap()
            .code,
        "SUBSCRIPTION_PROVIDER"
    );
    assert_eq!(requests.len(), 1);
    let nested = child + &provider_list(&["https://nested.example.net/provider"]);
    requests.clear();
    assert_eq!(
        load_fixture(&root, &nested, false, &mut requests)
            .err()
            .unwrap()
            .code,
        "SUBSCRIPTION_PROVIDER"
    );
    assert_eq!(requests.len(), 2);
    let mut result = Payload {
        proxies: vec![Value::Null; MAX_NODES_PER_SOURCE - 3],
        skipped_count: Some(1),
        ..Payload::default()
    };
    append(
        &mut result,
        Payload {
            proxies: vec![Value::Null],
            skipped_count: Some(1),
            ..Payload::default()
        },
    )
    .unwrap();
    assert_eq!(result.skipped_count, Some(2));
    assert_eq!(
        append(
            &mut result,
            Payload {
                skipped_count: Some(1),
                ..Payload::default()
            }
        )
        .unwrap_err(),
        limit()
    );
}

#[test]
fn resolution_failure_cannot_reach_the_request_seam() {
    let calls = RefCell::new(Vec::new());
    let source = Target::parse(SOURCE).unwrap();
    let err = load_with(
        &source,
        &Cancel::default(),
        &fixture_deadline(),
        |host, _| {
            dns::resolve_both(host, |name, ipv6| {
                assert_eq!(
                    String::from_utf16(&name[..name.len() - 1]).unwrap(),
                    "source.example.net."
                );
                assert_eq!(name.last(), Some(&0));
                calls.borrow_mut().push(ipv6);
                if ipv6 {
                    Err(fetch())
                } else {
                    Ok(addresses(&[V4]))
                }
            })
        },
        |_, _, _| panic!("an unconfirmed address family makes the whole answer unusable"),
    )
    .err()
    .unwrap();
    assert_eq!(err, fetch());
    assert_eq!(*calls.borrow(), [false, true]);
    assert_eq!(
        dns::resolve_both("fixture.example.net", |_, ipv6| {
            if ipv6 {
                Ok(Vec::new())
            } else {
                Ok(addresses(&[V4]))
            }
        })
        .unwrap(),
        addresses(&[V4])
    );
}

#[test]
fn built_in_pings_send_connect_and_get_without_local_dns() {
    let deadline = fixture_deadline();
    for (url, host) in [
        (DEFAULT_PING_URL, "www.gstatic.com"),
        (
            "https://cp.cloudflare.com/generate_204",
            "cp.cloudflare.com",
        ),
    ] {
        let target = pin_ping(&ping_url(url).unwrap(), &deadline, |_, _| {
            panic!("a built-in preset leaves name resolution to the loopback proxy")
        })
        .unwrap();
        assert!(target.preset);
        assert_eq!(target.authority, format!("{host}:443"));
        let mut tunnel = FixtureIo::new(b"HTTP/1.1 200 OK\r\n\r\n");
        transport::http_connect(&mut tunnel, &target.authority, true).unwrap();
        assert_eq!(
            tunnel.output,
            format!(
                "CONNECT {host}:443 HTTP/1.1\r\nHost: {host}:443\r\nConnection: keep-alive\r\n\r\n"
            )
            .into_bytes()
        );
        let mut socket = FixtureIo::new(b"HTTP/1.1 204 No Content\r\n\r\n");
        let (delay, total) = probe_with(&target, &deadline, || Ok(&mut socket)).unwrap();
        assert!(delay > 0 && total >= delay);
        assert_eq!(
            socket.output,
            format!("GET /generate_204 HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\n\r\n")
                .into_bytes()
        );
        let ok = b"HTTP/1.1 200 OK\r\n\r\n";
        assert!(probe_with(&target, &deadline, || Ok(FixtureIo::new(ok))).is_err());
    }
}

#[test]
fn custom_pings_require_validated_public_targets_even_on_a_preset_host() {
    let deadline = fixture_deadline();
    for url in [
        "https://www.gstatic.com/latency",
        "https://www.gstatic.com./generate_204",
    ] {
        let target = ping_url(url).unwrap();
        assert!(pin_ping(&target, &deadline, |_, _| Ok(addresses(&[V4, "127.0.0.1"]))).is_err());
        let target = pin_ping(&target, &deadline, |host, _| {
            assert_eq!(host, "www.gstatic.com");
            Ok(addresses(&[V6, V4]))
        })
        .unwrap();
        assert!(!target.preset);
        assert_eq!(target.authority, "[2606:4700::1111]:443");
    }
    for url in [
        "https://fixture.example.net/?query",
        "https://fixture.example.net:444/",
        "https://fixture.example.net/%E2%80%AE",
        "https://fixture.example.net/%FF",
    ] {
        assert!(ping_url(url).is_err());
    }
    let ok = b"HTTP/1.1 200 OK\r\n\r\n";
    let custom = pin_ping(
        &ping_url("https://[2606:4700::1111]/latency").unwrap(),
        &deadline,
        |_, _| panic!("literal ping must bypass DNS"),
    )
    .unwrap();
    assert_eq!(custom.authority, "[2606:4700::1111]:443");
    let mut socket = FixtureIo::new(ok);
    assert!(probe_with(&custom, &deadline, || Ok(&mut socket)).is_ok());
    assert_eq!(
        socket.output,
        b"GET /latency HTTP/1.1\r\nHost: [2606:4700::1111]\r\nConnection: close\r\n\r\n"
    );
    assert!(probe_with(&custom, &deadline, || Ok(FixtureIo::new(
        b"HTTP/1.1 302 Moved\r\n\r\n"
    )))
    .is_err());
}

#[test]
fn truncated_tls_handshake_never_reaches_the_ping_request() {
    let deadline = fixture_deadline();
    let target = pin_ping(&ping_url(DEFAULT_PING_URL).unwrap(), &deadline, |_, _| {
        panic!("built-in preset must not use DNS locally")
    })
    .unwrap();
    let mut wire = FixtureIo::new(b"");
    let result = probe_with(&target, &deadline, || {
        transport::secure(&mut wire, &target.origin, &deadline)
    });
    assert!(result.is_err());
    assert!(wire.output.starts_with(&[22, 3]));
}

#[test]
fn public_subscription_target_checks_syntax_and_literals_without_resolution() {
    assert!(public_subscription_target(SOURCE));
    assert!(public_subscription_target(DEFAULT_PING_URL));
    assert!(public_subscription_target(
        "https://[2606:4700::1111]/fixture"
    ));
    assert!(!public_subscription_target(
        "https://[::ffff:1.1.1.1]/fixture"
    ));
    assert!(!public_subscription_target(
        "https://fixture.example.net:0/"
    ));
    assert!(!public_subscription_target(
        "https://fixture.example.net/%0d"
    ));
}

#[test]
fn temporary_provider_io_drains_before_cancelled_or_timed_out_load_returns() {
    #[derive(Debug, PartialEq)]
    enum Event {
        EnteredProvider,
        ExitedProvider,
        UnexpectedProvider,
        Returned(Option<Fault>),
    }

    const WAIT: Duration = Duration::from_secs(5);
    for cancel_first in [true, false] {
        let lease = Cancel::default();
        let caller_lease = lease.clone();
        let timeout = if cancel_first {
            LOAD_TIMEOUT
        } else {
            Duration::from_secs(1)
        };
        let deadline = Deadline::for_temporary_port(timeout, &lease);
        let (report, events) = mpsc::channel();
        let (resume, release) = mpsc::channel();
        let caller = std::thread::spawn(move || {
            let from_worker = report.clone();
            let result = load_on_worker(
                Target::parse(SOURCE).unwrap(),
                &caller_lease,
                deadline,
                |_, _| Ok(addresses(&[V4])),
                move |origin, _, _| match origin.origin.hostname.as_str() {
                    "source.example.net" => Ok((
                        provider_list(&[CHILD, "https://later.example.net/provider"]),
                        None,
                    )),
                    "child.example.net" => {
                        from_worker.send(Event::EnteredProvider).unwrap();
                        release.recv_timeout(WAIT).unwrap();
                        from_worker.send(Event::ExitedProvider).unwrap();
                        // A successful reply from this stage must never publish.
                        Ok((yaml_node("Late"), None))
                    }
                    _ => {
                        from_worker.send(Event::UnexpectedProvider).unwrap();
                        Err(fetch())
                    }
                },
            );
            report.send(Event::Returned(result.err())).unwrap();
        });

        assert_eq!(events.recv_timeout(WAIT), Ok(Event::EnteredProvider));
        let grace = Duration::from_millis(100);
        let observation = if cancel_first {
            lease.cancel();
            grace
        } else {
            timeout + grace
        };
        let while_port_is_busy = events.recv_timeout(observation);
        resume.send(()).unwrap();
        assert_eq!(while_port_is_busy, Err(mpsc::RecvTimeoutError::Timeout));
        assert_eq!(events.recv_timeout(WAIT), Ok(Event::ExitedProvider));
        let fault = if cancel_first {
            subscription_fault("CANCELLED")
        } else {
            fetch()
        };
        assert_eq!(events.recv_timeout(WAIT), Ok(Event::Returned(Some(fault))));
        caller.join().unwrap();
        assert_eq!(
            events.recv_timeout(WAIT),
            Err(mpsc::RecvTimeoutError::Disconnected)
        );
    }
}

#[test]
fn temporary_load_can_leave_late_provider_dns_but_never_reopen_the_port() {
    const WAIT: Duration = Duration::from_secs(5);
    let lease = Cancel::default();
    let caller_lease = lease.clone();
    let (entered, dns_started) = mpsc::channel();
    let (resume, release_dns) = mpsc::channel();
    let (request, requests) = mpsc::channel();
    let (done, result) = mpsc::channel();
    let caller = std::thread::spawn(move || {
        let loaded = load_on_worker(
            Target::parse(SOURCE).unwrap(),
            &caller_lease,
            Deadline::for_temporary_port(LOAD_TIMEOUT, &caller_lease),
            move |hostname, _| {
                if hostname == "child.example.net" {
                    entered.send(()).unwrap();
                    release_dns.recv_timeout(WAIT).unwrap();
                }
                Ok(addresses(&[V4]))
            },
            move |origin, _, _| {
                request.send(origin.origin.hostname.clone()).unwrap();
                Ok((provider_list(&[CHILD]), None))
            },
        );
        done.send(loaded.err()).unwrap();
    });

    dns_started.recv_timeout(WAIT).unwrap();
    assert_eq!(requests.recv_timeout(WAIT).unwrap(), "source.example.net");
    lease.cancel();
    let while_dns_is_busy = result.recv_timeout(WAIT / 2);
    resume.send(()).unwrap();
    assert_eq!(while_dns_is_busy, Ok(Some(subscription_fault("CANCELLED"))));
    assert_eq!(
        requests.recv_timeout(WAIT),
        Err(mpsc::RecvTimeoutError::Disconnected)
    );
    caller.join().unwrap();
}

#[test]
fn cancellation_releases_the_caller_before_late_work_and_fresh_attempts_succeed() {
    let parent = Cancel::default();
    let deadline = Deadline::new(Duration::from_secs(20), &parent);
    let (started, entered) = mpsc::channel();
    let (resume, wait) = mpsc::channel();
    let (finished, exited) = mpsc::channel();
    let caller = std::thread::spawn(move || {
        deadline.run(move |_, active| {
            started.send(()).unwrap();
            wait.recv().unwrap();
            finished.send(active.cancelled()).unwrap();
            "too late"
        })
    });
    entered.recv_timeout(Duration::from_secs(5)).unwrap();
    parent.cancel();
    let result = caller.join().unwrap();
    resume.send(()).unwrap();
    assert_eq!(result.unwrap_err().kind(), io::ErrorKind::ConnectionAborted);
    assert!(exited.recv_timeout(Duration::from_secs(5)).unwrap());
    assert_eq!(fixture_deadline().run(|_, _| 42).unwrap(), 42);
    let expired = Deadline::new(Duration::ZERO, &Cancel::default());
    assert_eq!(
        expired
            .run::<()>(|_, _| panic!("expired work started"))
            .unwrap_err()
            .kind(),
        io::ErrorKind::TimedOut
    );
}
