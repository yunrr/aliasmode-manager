use super::{format, js_whitespace, limit, trim, units, MAX_LINK};
use crate::model::Api;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};

mod options;
mod shadowsocks;
mod stream;
mod tls;
mod transport;

use options::{decode_component, safe_text, Options};

type Proxy = Map<String, Value>;

struct Converted {
    proxy: Proxy,
    remark: Option<String>,
    encoded_credentials: Vec<String>,
}

impl From<Proxy> for Converted {
    fn from(proxy: Proxy) -> Self {
        Self {
            proxy,
            remark: None,
            encoded_credentials: Vec::new(),
        }
    }
}

pub(super) fn parse(line: &str) -> Api<Value> {
    if units(line) > MAX_LINK {
        return Err(limit());
    }
    let uri = line.trim_matches([' ', '\t']);
    safe_text(uri)?;
    let (scheme, uri) = uri.split_once("://").ok_or_else(format)?;
    let (body, fragment) = uri
        .split_once('#')
        .map_or((uri, None), |(body, fragment)| (body, Some(fragment)));
    if body.chars().any(|c| js_whitespace(c) || c == '\\') {
        return Err(format());
    }
    let (address, query) = body.split_once('?').unwrap_or((body, ""));
    let mut options = Options::query(query)?;
    let scheme = scheme.to_ascii_lowercase();
    let mut converted = match scheme.as_str() {
        "ss" => shadowsocks::ss(address, &mut options),
        "ssr" => shadowsocks::ssr(address, &mut options),
        "vmess" => stream::vmess(address),
        "vless" => stream::stream_uri(address, &mut options, "vless"),
        "trojan" => stream::stream_uri(address, &mut options, "trojan"),
        "hy2" | "hysteria2" => tls::hysteria2(address, &mut options),
        "hysteria" => tls::hysteria(address, &mut options),
        "tuic" => tls::tuic(address, &mut options),
        "anytls" => tls::anytls(address, &mut options),
        "http" | "https" | "http-proxy" | "https-proxy" | "socks5" | "socks5h" => {
            tls::conventional(address, &mut options, &scheme)
        }
        _ => return Err(format()),
    }?;
    options.finish(false)?;
    let fragment = fragment.map(decode_component).transpose()?;
    let name = display_name(&converted, fragment.as_deref())?;
    converted.proxy.insert("name".into(), Value::String(name));
    Ok(Value::Object(converted.proxy))
}

fn display_name(converted: &Converted, fragment: Option<&str>) -> Api<String> {
    let proxy = &converted.proxy;
    let kind = proxy["type"].as_str().expect("converted proxy type");
    let name = fragment
        .filter(|part| !trim(part).is_empty())
        .or(converted.remark.as_deref());
    let Some(name) = name.filter(|name| !trim(name).is_empty()) else {
        let server = proxy["server"]
            .as_str()
            .expect("converted proxy server")
            .to_ascii_lowercase();
        let endpoint = json!([kind, server, proxy["port"], proxy.get("network")]);
        let hash = hex::encode(Sha256::digest(endpoint.to_string().as_bytes()));
        return Ok(format!("{kind}-{}", &hash[..16]));
    };
    if units(name) > 1_024 {
        return Err(limit());
    }
    let mut secrets: Vec<&str> = ["username", "password", "auth-str", "obfs-password"]
        .iter()
        .filter_map(|key| proxy.get(*key)?.as_str())
        .collect();
    if kind == "hysteria" {
        secrets.extend(proxy.get("obfs").and_then(Value::as_str));
    }
    let compound = if kind == "hysteria2" {
        "password"
    } else {
        "protocol-param"
    };
    if let Some((_, password)) = proxy
        .get(compound)
        .and_then(Value::as_str)
        .and_then(|value| value.split_once(':'))
    {
        secrets.push(password);
    }
    if secrets
        .iter()
        .any(|secret| contains_credential(name, secret, false))
        || proxy
            .get("uuid")
            .and_then(Value::as_str)
            .is_some_and(|uuid| contains_credential(name, uuid, true))
        || converted.encoded_credentials.iter().any(|encoded| {
            contains_credential(name, encoded, false)
                || contains_credential(name, &encoded.replace('-', "+").replace('_', "/"), false)
                || contains_credential(name, &encoded.replace('+', "-").replace('/', "_"), false)
        })
    {
        return Err(format());
    }
    safe_text(name)?;
    Ok(name.to_owned())
}

fn contains_credential(label: &str, credential: &str, caseless: bool) -> bool {
    if credential.is_empty() {
        return false;
    }
    if caseless {
        return contains_bytes(
            label.to_lowercase().as_bytes(),
            credential.to_ascii_lowercase().as_bytes(),
            true,
        );
    }
    contains_bytes(label.as_bytes(), credential.as_bytes(), false)
}

fn contains_bytes(label: &[u8], target: &[u8], caseless: bool) -> bool {
    if target.len() > label.len() {
        return false;
    }
    if label.windows(target.len()).any(|literal| literal == target) {
        return true;
    }
    if !label.contains(&b'%') {
        return false;
    }
    // Match the suffix at every offset. A byte may be literal or a single %HH
    // escape, including next to a literal percent. Decoded bytes are never reinterpreted.
    let mut escaped = vec![None; label.len()];
    for (offset, window) in label.windows(3).enumerate() {
        if window[0] == b'%' {
            escaped[offset] = options::hex_pair(window[1], window[2]).map(|byte| {
                if caseless {
                    byte.to_ascii_lowercase()
                } else {
                    byte
                }
            });
        }
    }
    let mut matched = vec![0; label.len() + 1];
    let mut first: usize = 0;
    let mut end = label.len();
    for (length, byte) in target.iter().rev().copied().enumerate() {
        let mut next = None;
        let mut next_end = 0;
        for offset in first.saturating_sub(3)..end {
            if (label[offset] == byte && matched[offset + 1] == length)
                || (escaped[offset] == Some(byte) && matched[offset + 3] == length)
            {
                matched[offset] = length + 1;
                next.get_or_insert(offset);
                next_end = offset + 1;
            }
        }
        let Some(next_first) = next else {
            return false;
        };
        first = next_first;
        end = next_end;
    }
    true
}

fn put(proxy: &mut Proxy, key: &str, value: Option<impl Into<Value>>) {
    if let Some(value) = value {
        proxy.insert(key.to_owned(), value.into());
    }
}

fn outbound(kind: &str, server: String, port: u16) -> Proxy {
    Proxy::from_iter([
        ("type".into(), Value::from(kind)),
        ("server".into(), Value::from(server)),
        ("port".into(), Value::from(port)),
    ])
}
