use super::{
    decode_base64, empty, first_hopping_port, format, js_whitespace, limit, link, trim, units,
    yaml, Parsed, MAX_LINK, MAX_NODES,
};
use crate::model::{valid_subscription_url, Api, Cancel, Fault, Payload, MAX_SAFE_INTEGER};
use regex::Regex;
use serde_json::Value;
use std::collections::HashSet;
use std::net::{Ipv4Addr, Ipv6Addr};
use std::sync::LazyLock;
use url::{Host, Url};

static URI: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)\A[a-z][a-z0-9+.-]*://").expect("URI pattern"));
static HTML: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)<(?:[!?]|/?[a-z][\w:.-]*(?:[ \t/>]|\z))").expect("HTML pattern")
});
static AUTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A(?:HTTP/[0-9](?:\.[0-9])?[ \t]+(?:401|403)\b|(?:(?:401|403)[ \t]+)?(?:unauthorized|forbidden|(?:authentication|login|sign in) required)\b)").expect("status pattern")
});
static YAML_START: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A(?:[\[\{"'!?&*%]|(?:---|\.\.\.|-)(?:[ \t]|\z))"#).expect("YAML syntax pattern")
});
static YAML_MAP: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\A[^<]*?:(?:[ \t]+|\z)").expect("YAML map pattern"));
static YAML_BOUNDARY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r#"\A(?:[\{?&!%]|(?:---|\.\.\.)(?:[ \t]|\z)|(?:proxies|proxy-providers|proxy-groups|<<|".*"|'.*')[ \t]*:)"#).expect("YAML boundary pattern")
});
static CACHE_PATH_CHARS: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#"[<>:"|?*#%\p{Cc}\p{Cf}]"#).expect("cache path characters"));
static PROVIDER_HOST: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?i-u:https://)(\[[^\]]+\]|[^:/?#]+)(?::[0-9]+)?(?:[/?]|\z)")
        .expect("provider host pattern")
});
static ENCODED_CONTROL: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i-u)%(?:[01][0-9a-f]|7f)").expect("encoded control pattern"));

enum Kind {
    Yaml,
    Lines,
}

pub(super) fn parse(text: &str, cancel: &Cancel) -> Api<Parsed> {
    let input = checked_text(text, cancel)?;
    if let Some(kind) = classify(input, cancel)? {
        return parse_kind(input, kind, cancel);
    }
    if !input
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"+/_= \t\r\n-".contains(&b))
    {
        return Err(format());
    }
    let compact: String = input
        .chars()
        .filter(|c| !matches!(c, ' ' | '\t' | '\n' | '\r'))
        .collect();
    cancel.check()?;
    let decoded = decode_base64(&compact)?;
    let decoded = decoded.strip_prefix('\u{feff}').unwrap_or(&decoded);
    let input = checked_text(decoded, cancel)?;
    parse_kind(input, classify(input, cancel)?.ok_or_else(format)?, cancel)
}

fn checked_text<'a>(input: &'a str, cancel: &Cancel) -> Api<&'a str> {
    cancel.check()?;
    if input.len() > 4 * 1024 * 1024 {
        return Err(limit());
    }
    for (index, character) in input.chars().enumerate() {
        if index % 16_384 == 0 {
            cancel.check()?;
        }
        if character.is_control() && !matches!(character, '\t' | '\r' | '\n') {
            return Err(format());
        }
    }
    Ok(input.strip_prefix('\u{feff}').unwrap_or(input))
}

fn candidate_lines(
    input: &str,
    cancel: &Cancel,
    mut visit: impl FnMut(&str, usize) -> Api<bool>,
) -> Api<()> {
    for (index, row) in input.split(['\n', '\r']).enumerate() {
        if index % 64 == 0 {
            cancel.check()?;
        }
        let line = row.trim_start_matches(js_whitespace);
        if !line.is_empty()
            && !line.starts_with('#')
            && visit(line.trim_end_matches(js_whitespace), row.len() - line.len())?
        {
            break;
        }
    }
    Ok(())
}

fn classify(input: &str, cancel: &Cancel) -> Api<Option<Kind>> {
    let mut first = true;
    let mut yaml_indentation = None;
    let mut is_yaml = false;
    let mut has_uri = false;
    let mut yaml_boundary = false;
    let mut list_failure = None;
    candidate_lines(input, cancel, |line, indent| {
        if URI.is_match(line) {
            if yaml_indentation.is_none_or(|leading| indent <= leading) {
                has_uri = true;
            }
        } else {
            let boundary = YAML_BOUNDARY.is_match(line);
            if first {
                if YAML_START.is_match(line) || boundary {
                    is_yaml = true;
                    return Ok(true);
                }
                if let Some(mapping) = YAML_MAP.find(line) {
                    if line[mapping.end()..].starts_with(['{', '[', '|', '>', '!', '&', '*']) {
                        is_yaml = true;
                        return Ok(true);
                    }
                    yaml_indentation = Some(indent);
                }
            }
            if boundary {
                if yaml_indentation.is_some() {
                    is_yaml = true;
                    return Ok(true);
                }
                yaml_boundary = true;
            }
            if HTML.is_match(line) {
                list_failure.get_or_insert(Fault::new("SUBSCRIPTION_HTML", "subscription"));
            } else if AUTH.is_match(line) {
                list_failure.get_or_insert_with(format);
            }
            if let (Some(fault), None) = (list_failure, yaml_indentation) {
                return Err(fault);
            }
        }
        first = false;
        Ok(false)
    })?;
    if is_yaml || (yaml_indentation.is_some() && !has_uri) {
        return Ok(Some(Kind::Yaml));
    }
    if let Some(fault) = list_failure {
        return Err(fault);
    }
    if has_uri && yaml_boundary {
        return Err(format());
    }
    Ok(has_uri.then_some(Kind::Lines))
}

fn parse_kind(input: &str, kind: Kind, cancel: &Cancel) -> Api<Parsed> {
    match kind {
        Kind::Yaml => {
            let root = yaml::parse(input, cancel)?;
            project_yaml(&root, cancel)
        }
        Kind::Lines => parse_lines(input, cancel),
    }
}

fn parse_lines(input: &str, cancel: &Cancel) -> Api<Parsed> {
    let mut proxies = Vec::new();
    let mut candidates = 0;
    candidate_lines(input, cancel, |line, _| {
        candidates += 1;
        if candidates > MAX_NODES || units(line) > MAX_LINK {
            return Err(limit());
        }
        match link::parse(line) {
            Ok(proxy) => proxies.push(proxy),
            Err(fault) if fault.code == "SUBSCRIPTION_FORMAT" => {}
            Err(fault) => return Err(fault),
        }
        Ok(false)
    })?;
    cancel.check()?;
    if proxies.is_empty() {
        return Err(empty());
    }
    let skipped = candidates - proxies.len();
    Ok(Parsed {
        payload: Payload {
            proxies,
            skipped_count: (skipped != 0).then_some(skipped),
            ..Payload::default()
        },
        providers: Vec::new(),
    })
}

fn project_yaml(root: &yaml::Node, cancel: &Cancel) -> Api<Parsed> {
    let direct = root.field("proxies").filter(|node| !node.is_null());
    let definitions = root.field("proxy-providers");
    if direct.is_none() && definitions.is_none() {
        return Err(format());
    }
    let mut proxies = Vec::new();
    let mut candidates = 0;
    let mut collect = |items: &[yaml::Entry]| -> Api<()> {
        candidates += items.len();
        if candidates > MAX_NODES {
            return Err(limit());
        }
        for (index, item) in items.iter().enumerate() {
            if index % 64 == 0 {
                cancel.check()?;
            }
            if identity(item) {
                let value = item.to_json();
                if required_proxy_fields(&value) {
                    proxies.push(value);
                }
            }
        }
        Ok(())
    };
    if let Some(direct) = direct {
        collect(direct.sequence().ok_or_else(format)?)?;
    }
    let mut providers = Vec::new();
    let mut seen = HashSet::new();
    if let Some(definitions) = definitions {
        let mut ordered: Vec<_> = definitions
            .mapping()
            .ok_or_else(provider_fault)?
            .iter()
            .collect();
        // JavaScript enumerates canonical unsigned index keys before other keys.
        ordered.sort_by_key(|(name, _)| match name.parse::<u32>() {
            Ok(index) if index.to_string() == *name => index,
            _ => u32::MAX,
        });
        for (name, definition) in ordered {
            cancel.check()?;
            if trim(name).is_empty() || units(name) > 1_024 {
                return Err(provider_fault());
            }
            check_provider_metadata(definition)?;
            match definition.field("type").and_then(yaml::Node::text) {
                Some("http") => {
                    let url = remote_provider(definition)?;
                    if seen.insert(provider_url(url)?) {
                        if providers.len() == 8 {
                            return Err(limit());
                        }
                        providers.push(url.to_owned());
                    }
                }
                Some("inline") => {
                    allow_provider_keys(
                        definition,
                        &["type", "interval", "health-check", "payload"],
                    )?;
                    collect(
                        definition
                            .field("payload")
                            .and_then(yaml::Node::sequence)
                            .ok_or_else(provider_fault)?,
                    )?;
                }
                _ => return Err(provider_fault()),
            }
        }
    }
    let mut groups = Vec::new();
    if let Some(raw) = root.field("proxy-groups").filter(|node| !node.is_null()) {
        let raw = raw.sequence().ok_or_else(format)?;
        if raw.len() > MAX_NODES {
            return Err(limit());
        }
        for (index, group) in raw.iter().enumerate() {
            if index % 64 == 0 {
                cancel.check()?;
            }
            if !identity(group) {
                return Err(format());
            }
            groups.push(group.to_json());
        }
    }
    cancel.check()?;
    if proxies.is_empty() && providers.is_empty() {
        return Err(empty());
    }
    let skipped = candidates - proxies.len();
    Ok(Parsed {
        payload: Payload {
            proxies,
            groups,
            skipped_count: (skipped != 0).then_some(skipped),
            usage: None,
        },
        providers,
    })
}

fn nonblank(value: Option<&yaml::Node>, max: usize) -> bool {
    value
        .and_then(yaml::Node::text)
        .is_some_and(|text| !trim(text).is_empty() && units(text) <= max)
}

fn identity(value: &yaml::Node) -> bool {
    nonblank(value.field("name"), 1_024) && nonblank(value.field("type"), 128)
}

fn required_proxy_fields(proxy: &Value) -> bool {
    fn has_text(value: &Value) -> bool {
        value.as_str().is_some_and(|text| !trim(text).is_empty())
    }
    fn server(value: &Value) -> bool {
        value.as_str().is_some_and(|text| {
            !text.is_empty()
                && !text
                    .chars()
                    .any(|c| c.is_control() || js_whitespace(c) || matches!(c, '/' | '\\'))
        })
    }
    fn port(value: &Value) -> bool {
        value
            .as_u64()
            .is_some_and(|port| (1..=65_535).contains(&port))
    }
    fn endpoint(proxy: &Value) -> bool {
        server(&proxy["server"]) && port(&proxy["port"])
    }
    let valid_ports = |field: &str| proxy[field].as_str().and_then(first_hopping_port).is_some();
    let range_endpoint = |field: &str| {
        endpoint(proxy)
            || (proxy.get("port").is_none() && server(&proxy["server"]) && valid_ports(field))
    };
    let password = &proxy["password"];
    match proxy["type"].as_str() {
        Some("http" | "socks5") => endpoint(proxy),
        Some("ss" | "ssr") => {
            endpoint(proxy)
                && proxy["cipher"].as_str().is_some_and(|cipher| {
                    !trim(cipher).is_empty()
                        && (has_text(password)
                            || (password.as_str() == Some("")
                                && (cipher.eq_ignore_ascii_case("none")
                                    || cipher.eq_ignore_ascii_case("dummy"))))
                })
        }
        Some("vmess" | "vless") => endpoint(proxy) && has_text(&proxy["uuid"]),
        Some("trojan" | "anytls") => endpoint(proxy) && has_text(password),
        Some("snell") => endpoint(proxy) && has_text(&proxy["psk"]),
        Some("ssh") => {
            endpoint(proxy)
                && has_text(&proxy["username"])
                && (has_text(password) || has_text(&proxy["private-key"]))
        }
        Some("hysteria") => range_endpoint("ports"),
        Some("hysteria2") => {
            has_text(password)
                && if proxy.get("ports").is_none() {
                    endpoint(proxy)
                } else {
                    server(&proxy["server"])
                        && (proxy.get("port").is_none() || port(&proxy["port"]))
                        && valid_ports("ports")
                }
        }
        Some("tuic") => {
            endpoint(proxy)
                && (has_text(&proxy["token"]) || (has_text(&proxy["uuid"]) && has_text(password)))
        }
        Some("wireguard") => {
            has_text(&proxy["private-key"])
                && ((endpoint(proxy) && has_text(&proxy["public-key"]))
                    || proxy["peers"].as_array().is_some_and(|peers| {
                        peers
                            .iter()
                            .any(|peer| endpoint(peer) && has_text(&peer["public-key"]))
                    }))
        }
        Some("mieru") => {
            range_endpoint("port-range") && has_text(&proxy["username"]) && has_text(password)
        }
        _ => true,
    }
}

fn provider_fault() -> Fault {
    Fault::new("SUBSCRIPTION_PROVIDER", "subscription")
}

fn allow_provider_keys(node: &yaml::Node, allowed: &[&str]) -> Api<()> {
    let fields = node.mapping().ok_or_else(provider_fault)?;
    if fields
        .iter()
        .any(|(key, _)| !allowed.contains(&key.as_str()))
    {
        return Err(provider_fault());
    }
    Ok(())
}

fn check_provider_metadata(node: &yaml::Node) -> Api<()> {
    fn nonnegative_integer(value: Option<&yaml::Node>) -> bool {
        value.is_none_or(|node| {
            node.integer()
                .is_some_and(|value| value <= MAX_SAFE_INTEGER)
        })
    }
    if !nonnegative_integer(node.field("interval")) {
        return Err(provider_fault());
    }
    if let Some(health) = node.field("health-check") {
        allow_provider_keys(
            health,
            &[
                "enable",
                "interval",
                "timeout",
                "lazy",
                "url",
                "expected-status",
            ],
        )?;
        if ["enable", "lazy"]
            .iter()
            .any(|key| health.field(key).is_some_and(|value| !value.is_bool()))
            || !nonnegative_integer(health.field("interval"))
            || !nonnegative_integer(health.field("timeout"))
            || (health.field("url").is_some() && !nonblank(health.field("url"), 8_192))
            || (!nonnegative_integer(health.field("expected-status"))
                && !nonblank(health.field("expected-status"), 256))
        {
            return Err(provider_fault());
        }
    }
    Ok(())
}

fn remote_provider(node: &yaml::Node) -> Api<&str> {
    allow_provider_keys(node, &["type", "interval", "health-check", "url", "path"])?;
    if let Some(path) = node.field("path") {
        let path = path
            .text()
            .filter(|path| !trim(path).is_empty() && units(path) <= 1_024)
            .ok_or_else(provider_fault)?;
        let relative = path
            .strip_prefix("./")
            .or_else(|| path.strip_prefix(".\\"))
            .unwrap_or(path);
        if !relative.split(['/', '\\']).all(|part| {
            !part.is_empty()
                && part == trim(part)
                && !part.ends_with('.')
                && !CACHE_PATH_CHARS.is_match(part)
        }) {
            return Err(provider_fault());
        }
    }
    node.field("url")
        .and_then(yaml::Node::text)
        .ok_or_else(provider_fault)
}

fn provider_url(raw: &str) -> Api<Url> {
    if !valid_subscription_url(raw) || ENCODED_CONTROL.is_match(raw) {
        return Err(provider_fault());
    }
    let raw_host = PROVIDER_HOST
        .captures(raw)
        .and_then(|parts| parts.get(1))
        .ok_or_else(provider_fault)?
        .as_str();
    let url = Url::parse(raw).map_err(|_| provider_fault())?;
    if raw_host.contains('%') || url.port() == Some(0) {
        return Err(provider_fault());
    }
    match url.host() {
        Some(Host::Ipv4(ip)) if ip.to_string() == raw_host && public_v4(ip) => Ok(url),
        Some(Host::Ipv6(ip)) if public_v6(ip) => Ok(url),
        Some(Host::Domain(host)) => {
            let host = host.strip_suffix('.').unwrap_or(host);
            const PRIVATE_SUFFIXES: &[&str] = &[
                "localhost",
                "local",
                "localdomain",
                "internal",
                "onion",
                "test",
                "invalid",
                "example",
                "home.arpa",
            ];
            if host.len() > 253
                || !host.contains('.')
                || !host.split('.').all(dns_label)
                || PRIVATE_SUFFIXES.iter().any(|suffix| {
                    host == *suffix
                        || host
                            .strip_suffix(*suffix)
                            .is_some_and(|base| base.ends_with('.'))
                })
            {
                return Err(provider_fault());
            }
            Ok(url)
        }
        _ => Err(provider_fault()),
    }
}

pub(super) fn dns_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    bytes.len() <= 63
        && bytes.first().is_some_and(u8::is_ascii_alphanumeric)
        && bytes.last().is_some_and(u8::is_ascii_alphanumeric)
        && bytes
            .iter()
            .all(|byte| byte.is_ascii_alphanumeric() || *byte == b'-')
}

fn public_v4(ip: Ipv4Addr) -> bool {
    const BLOCKS: &[([u8; 4], u32)] = &[
        ([0, 0, 0, 0], 8),
        ([10, 0, 0, 0], 8),
        ([100, 64, 0, 0], 10),
        ([127, 0, 0, 0], 8),
        ([169, 254, 0, 0], 16),
        ([172, 16, 0, 0], 12),
        ([192, 0, 0, 0], 24),
        ([192, 0, 2, 0], 24),
        ([192, 31, 196, 0], 24),
        ([192, 52, 193, 0], 24),
        ([192, 88, 99, 0], 24),
        ([192, 168, 0, 0], 16),
        ([192, 175, 48, 0], 24),
        ([198, 18, 0, 0], 15),
        ([198, 51, 100, 0], 24),
        ([203, 0, 113, 0], 24),
        ([224, 0, 0, 0], 4),
        ([240, 0, 0, 0], 4),
    ];
    !BLOCKS.iter().any(|(network, bits)| {
        u32::from(ip) >> (32 - bits) == u32::from_be_bytes(*network) >> (32 - bits)
    })
}

fn public_v6(ip: Ipv6Addr) -> bool {
    let value = u128::from(ip);
    const BLOCKS: &[(u128, u32)] = &[
        (0x2001_u128 << 112, 23),
        (0x2001_0db8_u128 << 96, 32),
        (0x2002_u128 << 112, 16),
        (0x2620_004f_8000_u128 << 80, 48),
        (0x3fff_u128 << 112, 20),
    ];
    value >> 125 == 1
        && !BLOCKS
            .iter()
            .any(|(network, bits)| value >> (128 - bits) == network >> (128 - bits))
}
