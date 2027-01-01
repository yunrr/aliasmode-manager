use crate::model::MAX_SAFE_INTEGER;
use base64::{engine::general_purpose::STANDARD, Engine as _};
use serde_json::{Map, Value};
use std::borrow::Cow;

pub(super) type Mapping = Map<String, Value>;
type FieldCheck = (&'static str, fn(&Value) -> bool);

#[derive(Clone, Copy, serde::Serialize)]
pub(super) struct Issue {
    code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    field: Option<&'static str>,
}

impl Issue {
    pub(super) const fn new(code: &'static str) -> Self {
        Self { code, field: None }
    }

    pub(super) fn at(code: &'static str, key: &str) -> Self {
        const PUBLIC_FIELDS: &[&str] = &[
            "name",
            "type",
            "server",
            "port",
            "network",
            "dialer-proxy",
            "interface-name",
            "routing-mark",
            "uuid",
            "alterId",
            "cipher",
            "encryption",
            "global-padding",
            "authenticated-length",
            "udp",
            "packet-encoding",
            "packet-addr",
            "xudp",
            "tls",
            "sni",
            "servername",
            "alpn",
            "name-cert-verify",
            "skip-cert-verify",
            "certificate",
            "private-key",
            "fingerprint",
            "client-fingerprint",
            "ech-opts",
            "reality-opts",
            "smux",
            "http-opts",
            "h2-opts",
            "plugin",
            "plugin-opts",
            "ws-path",
            "ws-headers",
            "ws-opts",
            "ws-opts.path",
            "ws-opts.headers",
            "ws-opts.max-early-data",
            "ws-opts.early-data-header-name",
            "ws-opts.v2ray-http-upgrade",
            "ws-opts.v2ray-http-upgrade-fast-open",
            "grpc-opts",
            "grpc-opts.grpc-service-name",
            "grpc-opts.grpc-user-agent",
            "grpc-opts.ping-interval",
            "grpc-opts.max-connections",
            "grpc-opts.min-streams",
            "grpc-opts.max-streams",
            "alter-id",
            "alterid",
            "serverName",
            "tls-hostname",
            "udp-over-tcp",
            "flow",
            "shadow-tls-opts",
            "restls-opts",
            "jls-opts",
            "tlsmirror-opts",
            "mekya-opts",
            "mkcp-opts",
        ];
        Self {
            code,
            field: PUBLIC_FIELDS.iter().copied().find(|field| *field == key),
        }
    }
}

const BASE: &str = "name type server port udp tfo mptcp ip-version dialer-proxy";
const TLS: &str = "tls sni servername skip-cert-verify fingerprint client-fingerprint alpn";
const STREAM: &str = "network ws-opts http-opts h2-opts grpc-opts reality-opts smux";

struct Protocol {
    fields: &'static str,
    tls: bool,
    stream: bool,
    chained: bool,
}

fn protocol(kind: &str) -> Option<Protocol> {
    let (fields, tls, stream, chained) = match kind {
        "socks5" => ("username password udp-over-tcp udp-over-tcp-version", true, false, true),
        "http" => ("username password headers", true, false, true),
        "ss" => ("cipher password udp-over-tcp udp-over-tcp-version smux plugin plugin-opts client-fingerprint", false, false, true),
        "ssr" => ("cipher password obfs obfs-param protocol protocol-param", false, false, true),
        "vmess" => ("uuid alterId cipher global-padding authenticated-length packet-encoding packet-addr xudp name-cert-verify", true, true, true),
        "vless" => ("uuid flow packet-encoding packet-addr xudp name-cert-verify encryption", true, true, true),
        "trojan" => ("password", true, true, true),
        "snell" => ("psk version obfs-opts", false, false, true),
        "ssh" => ("username password", false, false, true),
        "anytls" => ("password idle-session-check-interval idle-session-timeout min-idle-session", true, false, true),
        "hysteria" => ("auth auth-str obfs protocol up down recv-window-conn recv-window disable-mtu-discovery fast-open", true, false, false),
        "hysteria2" => ("password obfs obfs-password up down ports", true, false, false),
        "tuic" => ("token uuid password heartbeat-interval request-timeout congestion-controller udp-relay-mode reduce-rtt fast-open max-udp-relay-packet-size disable-sni", true, false, false),
        "wireguard" => ("ip ipv6 private-key public-key pre-shared-key reserved mtu", false, false, false),
        "mieru" => ("username password transport multiplexing", false, false, false),
        _ => return None,
    };
    Some(Protocol {
        fields,
        tls,
        stream,
        chained,
    })
}

pub(super) fn js_space(value: char) -> bool {
    matches!(value, '\u{0009}'..='\u{000d}' | ' ' | '\u{00a0}' | '\u{1680}' | '\u{2000}'..='\u{200a}' | '\u{2028}' | '\u{2029}' | '\u{202f}' | '\u{205f}' | '\u{3000}' | '\u{feff}')
}

fn bounded_integer(value: &Value, min: u64, max: u64) -> bool {
    value
        .as_f64()
        .is_some_and(|number| number.fract() == 0.0 && (min as f64..=max as f64).contains(&number))
}

fn base_endpoint(raw: &Mapping) -> bool {
    raw.get("port")
        .is_some_and(|value| bounded_integer(value, 1, 65_535))
        && raw
            .get("server")
            .and_then(Value::as_str)
            .is_some_and(|host| {
                !host.is_empty()
                    && !host
                        .chars()
                        .any(|c| js_space(c) || c.is_control() || matches!(c, '/' | '\\'))
            })
}

fn valid_hopping_ports(value: &Value) -> bool {
    fn port(value: &str) -> Option<u16> {
        if value.starts_with('0') || !value.bytes().all(|b| b.is_ascii_digit()) {
            return None;
        }
        value.parse().ok()
    }
    value.as_str().is_some_and(|list| {
        list.len() <= 8_192
            && list.split(',').all(|segment| {
                let (start, end) = segment.split_once('-').unwrap_or((segment, segment));
                matches!((port(start), port(end)), (Some(start), Some(end)) if start <= end)
            })
    })
}

fn has_text(raw: &Mapping, key: &str) -> bool {
    raw.get(key)
        .and_then(Value::as_str)
        .is_some_and(|value| !value.trim_matches(js_space).is_empty())
}

// Called after proving a concrete host and port. Import recognizes a wider set of endpoints.
fn required(raw: &Mapping, kind: &str) -> bool {
    let text = |key| has_text(raw, key);
    let password = || text("password");
    match kind {
        "ss" | "ssr" => raw
            .get("cipher")
            .and_then(Value::as_str)
            .is_some_and(|cipher| {
                !cipher.trim_matches(js_space).is_empty()
                    && (password()
                        || (raw.get("password").and_then(Value::as_str) == Some("")
                            && (cipher.eq_ignore_ascii_case("none")
                                || cipher.eq_ignore_ascii_case("dummy"))))
            }),
        "vmess" | "vless" => text("uuid"),
        "trojan" | "anytls" => password(),
        "snell" => text("psk"),
        "ssh" => text("username") && (password() || text("private-key")),
        "hysteria2" => password() && raw.get("ports").is_none_or(valid_hopping_ports),
        "tuic" => text("token") || (text("uuid") && password()),
        "wireguard" => {
            text("private-key")
                && (text("public-key")
                    || raw
                        .get("peers")
                        .and_then(Value::as_array)
                        .is_some_and(|peers| {
                            peers
                                .iter()
                                .filter_map(Value::as_object)
                                .any(|peer| base_endpoint(peer) && has_text(peer, "public-key"))
                        }))
        }
        "mieru" => text("username") && password(),
        _ => true,
    }
}

fn forbidden(key: &str) -> bool {
    matches!(key, "__proto__" | "constructor" | "prototype" | "<<")
}

fn origin_path(value: &str) -> bool {
    value.starts_with('/')
        && !value.starts_with("//")
        && !value
            .chars()
            .any(|c| js_space(c) || c.is_control() || matches!(c, '\\' | '#'))
}

fn legacy_ws(raw: &Mapping) -> Result<Cow<'_, Mapping>, Issue> {
    let path = raw.get("ws-path");
    let headers = raw.get("ws-headers");
    if path.is_none() && headers.is_none() {
        return Ok(Cow::Borrowed(raw));
    }
    if raw.get("network").and_then(Value::as_str) != Some("ws") {
        let field = if path.is_some() {
            "ws-path"
        } else {
            "ws-headers"
        };
        return Err(Issue::at("unsupportedField", field));
    }
    if path.is_some_and(|value| {
        !value.as_str().is_some_and(|path| {
            origin_path(path)
                && path
                    .as_bytes()
                    .split(|byte| *byte == b'%')
                    .skip(1)
                    .all(|suffix| {
                        suffix
                            .get(..2)
                            .is_some_and(|digits| digits.iter().all(u8::is_ascii_hexdigit))
                    })
        })
    }) {
        return Err(Issue::at("invalidField", "ws-path"));
    }
    if headers.is_some_and(|value| {
        !value.as_object().is_some_and(|headers| {
            headers.iter().all(|(name, value)| {
                !forbidden(name)
                    && !name.is_empty()
                    && name
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&b))
                    && value
                        .as_str()
                        .is_some_and(|text| !text.chars().any(|c| c != '\t' && c.is_control()))
            })
        })
    }) {
        return Err(Issue::at("invalidField", "ws-headers"));
    }
    let mut options = match raw.get("ws-opts") {
        None => Map::new(),
        Some(Value::Object(options)) => options.clone(),
        Some(_) => return Err(Issue::at("invalidField", "ws-opts")),
    };
    for (key, old, field) in [
        ("path", path, "ws-opts.path"),
        ("headers", headers, "ws-opts.headers"),
    ] {
        if let Some(old) = old {
            if options.get(key).is_some_and(|current| current != old) {
                return Err(Issue::at("conflict", field));
            }
            options.insert(key.to_owned(), old.clone());
        }
    }
    let mut projected = raw.clone();
    projected.remove("ws-path");
    projected.remove("ws-headers");
    projected.insert("ws-opts".into(), Value::Object(options));
    Ok(Cow::Owned(projected))
}

fn inline_ss_plugin(plugin: Option<&Value>, options: &Value) -> bool {
    let Some(options) = options.as_object() else {
        return false;
    };
    let plugin = plugin.and_then(Value::as_str);
    let mode = options.get("mode").and_then(Value::as_str);
    if !matches!(
        (plugin, mode),
        (Some("obfs"), Some("tls" | "http")) | (Some("v2ray-plugin"), Some("websocket"))
    ) {
        return false;
    }
    options.iter().all(|(key, value)| match key.as_str() {
        "mode" => true,
        "host" => value.as_str().is_some_and(|host| {
            !host.is_empty()
                && !host
                    .chars()
                    .any(|c| js_space(c) || c.is_control() || "\\/?#@".contains(c))
        }),
        "tls" | "mux" if plugin == Some("v2ray-plugin") => value.is_boolean(),
        "path" if plugin == Some("v2ray-plugin") => value.as_str().is_some_and(origin_path),
        _ => false,
    })
}

fn inline_wireguard_key(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| {
        text.len() == 44 && STANDARD.decode(text).is_ok_and(|bytes| bytes.len() == 32)
    })
}

fn nested_fields(key: &str) -> Option<&'static str> {
    Some(match key {
        "ws-opts" => "path headers max-early-data early-data-header-name v2ray-http-upgrade v2ray-http-upgrade-fast-open",
        "http-opts" => "method path headers",
        "h2-opts" => "host path",
        "grpc-opts" => "grpc-service-name grpc-user-agent",
        "reality-opts" => "public-key short-id support-x25519mlkem768",
        "obfs-opts" => "mode host",
        "smux" => "enabled protocol max-connections min-streams max-streams statistic only-tcp padding brutal-opts",
        "brutal-opts" => "enabled up down",
        _ => return None,
    })
}

fn strings(value: &Value) -> bool {
    value
        .as_array()
        .is_some_and(|items| items.iter().all(Value::is_string))
}

fn literal(map: &Mapping, key: &str, value: &Value, context: &str) -> bool {
    match (key, context) {
        ("plugin-opts", _) => inline_ss_plugin(map.get("plugin"), value),
        ("headers", _) => value.as_object().is_some_and(|headers| {
            headers
                .iter()
                .all(|(name, header)| !forbidden(name) && (header.is_string() || strings(header)))
        }),
        ("reserved", _) => value.as_array().is_some_and(|bytes| {
            bytes.len() == 3 && bytes.iter().all(|value| bounded_integer(value, 0, 255))
        }),
        ("alpn", _) | ("host", "h2-opts") | ("path", "http-opts") => strings(value),
        _ => matches!(value, Value::String(_) | Value::Bool(_) | Value::Number(_)),
    }
}

fn contains(fields: &str, key: &str) -> bool {
    fields.split_ascii_whitespace().any(|field| field == key)
}

fn literal_issue(
    map: &Mapping,
    allowed: &dyn Fn(&str) -> bool,
    kind: &str,
    context: &str,
) -> Result<(), Issue> {
    let field_path = |key: &str| {
        if context.is_empty() {
            key.to_owned()
        } else {
            format!("{context}.{key}")
        }
    };
    for (key, value) in map {
        let grpc_limit = kind == "vmess"
            && context == "grpc-opts"
            && matches!(
                key.as_str(),
                "ping-interval" | "max-connections" | "min-streams" | "max-streams"
            );
        if !allowed(key) && !grpc_limit {
            let field = if !context.is_empty() || key.contains('.') {
                context
            } else {
                key
            };
            return Err(Issue::at("unsupportedField", field));
        }
        let valid = if let Some(nested) = nested_fields(key) {
            if let Some(children) = value.as_object() {
                literal_issue(
                    children,
                    &|key| contains(nested, key),
                    kind,
                    &field_path(key),
                )?;
                true
            } else {
                false
            }
        } else if grpc_limit {
            bounded_integer(value, 0, MAX_SAFE_INTEGER)
        } else {
            literal(map, key, value, context)
        };
        if !valid {
            return Err(Issue::at("invalidField", &field_path(key)));
        }
    }
    Ok(())
}

pub(super) fn parse<'a>(raw: &'a Mapping, kind: &str) -> Result<Cow<'a, Mapping>, Issue> {
    let protocol = protocol(kind).ok_or_else(|| Issue::new("unsupportedProtocol"))?;
    if !base_endpoint(raw) {
        let field = if raw
            .get("port")
            .is_some_and(|port| bounded_integer(port, 1, 65_535))
        {
            "server"
        } else {
            "port"
        };
        return Err(Issue::at("invalidEndpoint", field));
    }
    if !required(raw, kind) {
        let field = if matches!(kind, "vmess" | "vless") {
            "uuid"
        } else {
            ""
        };
        return Err(Issue::at("invalidField", field));
    }
    let proxy = if kind == "vmess" {
        legacy_ws(raw)?
    } else {
        Cow::Borrowed(raw)
    };
    literal_issue(
        &proxy,
        &|key| {
            contains(BASE, key)
                || contains(protocol.fields, key)
                || (protocol.tls && contains(TLS, key))
                || (protocol.stream && contains(STREAM, key))
        },
        kind,
        "",
    )?;
    let scalars: &[FieldCheck] = match kind {
        "vmess" => &[
            ("packet-addr", Value::is_boolean),
            ("xudp", Value::is_boolean),
            ("name-cert-verify", Value::is_string),
        ],
        "vless" => &[
            ("packet-addr", Value::is_boolean),
            ("xudp", Value::is_boolean),
            ("name-cert-verify", Value::is_string),
            ("encryption", Value::is_string),
        ],
        "ss" => &[("client-fingerprint", Value::is_string)],
        _ => &[],
    };
    for (key, test) in scalars {
        if proxy.get(*key).is_some_and(|value| !test(value)) {
            return Err(Issue::at("invalidField", key));
        }
    }
    if kind == "ss" && proxy.contains_key("plugin") {
        if !proxy.contains_key("plugin-opts") {
            return Err(Issue::at("invalidField", "plugin-opts"));
        }
        if proxy.contains_key("dialer-proxy") {
            return Err(Issue::new("dependency"));
        }
    }
    if let Some(network) = proxy.get("network") {
        match network.as_str() {
            Some("tcp" | "ws" | "http" | "h2" | "grpc") => (),
            Some(_) => return Err(Issue::at("unsupportedField", "network")),
            None => return Err(Issue::at("invalidField", "network")),
        }
    }
    if let Some(dialer) = proxy.get("dialer-proxy") {
        if !protocol.chained {
            return Err(Issue::new("dependency"));
        }
        if dialer.as_str().is_none_or(str::is_empty) {
            return Err(Issue::at("invalidField", "dialer-proxy"));
        }
    }
    if kind == "wireguard" {
        if !inline_wireguard_key(proxy.get("private-key")) {
            return Err(Issue::at("invalidField", "private-key"));
        }
        if !inline_wireguard_key(proxy.get("public-key"))
            || proxy
                .get("pre-shared-key")
                .is_some_and(|key| key.as_str() != Some("") && !inline_wireguard_key(Some(key)))
        {
            return Err(Issue::new("invalidField"));
        }
    }
    Ok(proxy)
}
