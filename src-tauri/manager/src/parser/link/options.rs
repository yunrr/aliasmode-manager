use super::{format, js_whitespace, limit, trim, Proxy};
use crate::model::Api;
use percent_encoding::percent_decode_str;
use regex::Regex;
use serde_json::Value;
use std::collections::HashMap;
use std::sync::LazyLock;
use url::Url;

const MAX_OPTIONS: usize = 64;
const CONNECTION_KEYS: &str = "
    sni servername peer disablesni insecure allowinsecure allowinsecureciphers skipcertverify skipverify verifycert verifycertificate namecertverify
    security securitymode securitysettings tls tlsmode tlsversion tlsminversion tlsmaxversion tlsservername tlssettings alpn fp fingerprint clientfingerprint pin pinsha256 pinsha256sum
    pinnedpeercertificatechainsha256 pinnedpeercertificatepublickeysha256 verifypeercertinnames
    publickey privatekey cert certificate certfile cafile capath ca clientcert clientkey ech echconfig echforcequery
    reality realityopts realitysettings pbk sid shortid spx spiderx pqv mldsa65verify supportx25519mlkem768
    type net network transport transportmode transportsettings protocol encryption cipher flow host path authority servicename grpcservicename grpcmode headertype mode extra
    quicsecurity key quickey seed plugin pluginopts
    wsopts grpcopts httpopts h2opts headers wsheaders httpheaders method httpmethod grpcuseragent mux smux ed eh earlydata maxearlydata earlydataheadername
    v2rayhttpupgrade v2rayhttpupgradefastopen packetencoding packetaddr xudp
    auth authstr username password authpassword token uuid alterid mport ports porthop portrange hopinterval
    obfs obfsparam obfspassword protoparam protocolparam up down upmbps downmbps bandwidth congestioncontrol congestioncontroller
    detour dialerproxy proxy proxygroup outbound route routing rules interface interfacename routingmark
    ipversion udp udpport uot udprelaymode udpovertcp udpovertcpversion tfo tcpfastopen mptcp
    reducertt fastopen zerortthandshake heartbeat heartbeatinterval requesttimeout
    idlesessioncheckinterval idlesessiontimeout minidlesession paddingscheme maxudprelaypacketsize
";
const CONNECTION_NAMESPACES: &[&str] = &[
    "tls",
    "reality",
    "security",
    "transport",
    "grpc",
    "quic",
    "ws",
    "ech",
    "cert",
    "certificate",
    "auth",
];

static UNSAFE_TEXT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]").expect("link text character classes")
});
static ENDPOINT: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?u)(?::([^:/?#]+))?\z")
        .expect("endpoint pattern")
});
static UUID: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\z").expect("UUID spelling")
});
static PIN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A(?:[0-9a-f]{64}|[0-9a-f]{2}(?::[0-9a-f]{2}){31})\z")
        .expect("TLS pin spelling")
});

pub(super) fn safe_text(text: &str) -> Api<()> {
    if UNSAFE_TEXT.is_match(text) {
        return Err(format());
    }
    Ok(())
}

pub(super) fn hex_pair(high: u8, low: u8) -> Option<u8> {
    let high = (high as char).to_digit(16)?;
    let low = (low as char).to_digit(16)?;
    Some(((high << 4) | low) as u8)
}

fn valid_escapes(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.iter().enumerate().all(|(index, byte)| {
        *byte != b'%'
            || bytes
                .get(index + 1..index + 3)
                .is_some_and(|pair| hex_pair(pair[0], pair[1]).is_some())
    })
}

pub(super) fn decode_component(raw: &str) -> Api<String> {
    if !valid_escapes(raw) {
        return Err(format());
    }
    let text = percent_decode_str(raw)
        .decode_utf8()
        .map_err(|_| format())?;
    safe_text(&text)?;
    Ok(text.into_owned())
}

pub(super) struct Options {
    fields: HashMap<String, Value>,
}

impl Options {
    pub(super) fn new(entries: impl IntoIterator<Item = Api<(String, Value)>>) -> Api<Self> {
        let mut fields = HashMap::new();
        for entry in entries {
            if fields.len() == MAX_OPTIONS {
                return Err(limit());
            }
            let (spelling, value) = entry?;
            let key = spelling.to_ascii_lowercase();
            if key.is_empty()
                || key.len() > 64
                || !key
                    .bytes()
                    .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                || key
                    .split('.')
                    .any(|part| matches!(part, "__proto__" | "constructor" | "prototype"))
                || fields.insert(key, value).is_some()
            {
                return Err(format());
            }
        }
        Ok(Self { fields })
    }

    pub(super) fn query(query: &str) -> Api<Self> {
        if query.split('&').take(MAX_OPTIONS + 1).count() > MAX_OPTIONS {
            return Err(limit());
        }
        Self::new(
            query
                .split('&')
                .filter(|pair| !pair.is_empty())
                .map(|pair| {
                    let (key, value) = pair.split_once('=').unwrap_or((pair, "true"));
                    Ok((
                        decode_component(key)?,
                        Value::from(decode_component(value)?),
                    ))
                }),
        )
    }

    pub(super) fn take(&mut self, aliases: &[&str]) -> Api<Option<String>> {
        let mut chosen = None;
        for alias in aliases {
            let Some(raw) = self.fields.remove(*alias) else {
                continue;
            };
            let text = match raw {
                Value::String(text) if text.is_empty() => continue,
                Value::String(text) => text,
                Value::Bool(boolean) => boolean.to_string(),
                Value::Number(number) => {
                    let value = number.as_f64().ok_or_else(format)?;
                    if value == 0.0 {
                        "0".to_owned()
                    } else {
                        value.to_string()
                    }
                }
                _ => return Err(format()),
            };
            safe_text(&text)?;
            if chosen.as_ref().is_some_and(|previous| previous != &text) {
                return Err(format());
            }
            chosen = Some(text);
        }
        Ok(chosen)
    }

    pub(super) fn lower(&mut self, aliases: &[&str]) -> Api<Option<String>> {
        Ok(self.take(aliases)?.map(|value| value.to_ascii_lowercase()))
    }

    pub(super) fn boolean(&mut self, aliases: &[&str], allow_empty: bool) -> Api<Option<bool>> {
        let mut chosen = None;
        for alias in aliases {
            if !allow_empty && self.fields.get(*alias).and_then(Value::as_str) == Some("") {
                return Err(format());
            }
            if let Some(next) = boolean(self.take(&[alias])?.as_deref())? {
                if chosen.is_some_and(|previous| previous != next) {
                    return Err(format());
                }
                chosen = Some(next);
            }
        }
        Ok(chosen)
    }

    pub(super) fn finish(&self, strict: bool) -> Api<()> {
        for (key, value) in &self.fields {
            let normalized = key.replace(['.', '_', '-'], "");
            if strict || matches!(normalized.as_str(), "authenticatedlength" | "globalpadding") {
                return Err(format());
            }
            let text = value.as_str();
            if text == Some("")
                || (text == Some("none") && matches!(key.as_str(), "headertype" | "quicsecurity"))
            {
                continue;
            }
            if CONNECTION_KEYS
                .split_ascii_whitespace()
                .any(|connection| connection == normalized)
                || CONNECTION_NAMESPACES.iter().any(|prefix| {
                    key.strip_prefix(*prefix)
                        .is_some_and(|suffix| suffix.starts_with(['.', '_', '-']))
                })
            {
                return Err(format());
            }
        }
        Ok(())
    }
}

pub(super) fn boolean(input: Option<&str>) -> Api<Option<bool>> {
    match input.map(str::to_ascii_lowercase).as_deref() {
        Some("true" | "1") => Ok(Some(true)),
        Some("false" | "0") => Ok(Some(false)),
        None => Ok(None),
        _ => Err(format()),
    }
}

pub(super) fn integer(text: &str, min: u32, max: u32) -> Api<u32> {
    if (text.len() > 1 && text.starts_with('0')) || !text.bytes().all(|byte| byte.is_ascii_digit())
    {
        return Err(format());
    }
    text.parse::<u32>()
        .ok()
        .filter(|number| (min..=max).contains(number))
        .ok_or_else(format)
}

pub(super) fn nonempty(value: Option<String>) -> Api<String> {
    let value = value
        .filter(|text| !trim(text).is_empty())
        .ok_or_else(format)?;
    safe_text(&value)?;
    Ok(value)
}

pub(super) fn uuid(value: &str) -> Api<String> {
    if !UUID.is_match(value) {
        return Err(format());
    }
    Ok(value.to_ascii_lowercase())
}

pub(super) fn address_parts(body: &str) -> Api<(&str, Option<&str>)> {
    let authority = body.strip_suffix('/').unwrap_or(body);
    match authority.split_once('@') {
        Some(("", _)) => Err(format()),
        Some((_, address)) if address.contains('@') => Err(format()),
        Some((user, address)) => Ok((address, Some(user))),
        None => Ok((authority, None)),
    }
}

pub(super) fn single_credential(user: Option<&str>) -> Api<String> {
    let user = user.filter(|user| !user.contains('/')).ok_or_else(format)?;
    nonempty(Some(decode_component(user)?))
}

pub(super) fn credential_pair(user: &str) -> Api<(String, String)> {
    if user.contains('/') {
        return Err(format());
    }
    let (username, password) = user.split_once(':').ok_or_else(format)?;
    Ok((
        nonempty(Some(decode_component(username)?))?,
        nonempty(Some(decode_component(password)?))?,
    ))
}

pub(super) fn split_endpoint(value: &str) -> Api<(String, Option<&str>)> {
    let parts = ENDPOINT.captures(value).ok_or_else(format)?;
    let host = parts.get(1).ok_or_else(format)?.as_str();
    let port = parts.get(2).map(|part| part.as_str());
    if port.is_some_and(|part| part.chars().any(js_whitespace)) {
        return Err(format());
    }
    let literal = host.starts_with('[');
    let bare = host.strip_suffix('.').unwrap_or(host);
    if !literal && (bare.len() > 253 || !bare.split('.').all(crate::parser::document::dns_label)) {
        return Err(format());
    }
    let url = Url::parse(&format!("http://{host}")).map_err(|_| format())?;
    let normalized = url.host_str().ok_or_else(format)?;
    if literal {
        return Ok((normalized.trim_matches(['[', ']']).to_owned(), port));
    }
    if normalized != host.to_ascii_lowercase() {
        return Err(format());
    }
    Ok((host.to_owned(), port))
}

pub(super) fn endpoint(value: &str, default: Option<u16>) -> Api<(String, u16)> {
    let (server, port) = split_endpoint(value)?;
    let port = match port {
        Some(port) => integer(port, 1, 65_535)? as u16,
        None => default.ok_or_else(format)?,
    };
    Ok((server, port))
}

pub(super) fn host_header(value: &str) -> Api<&str> {
    if let Some(port) = split_endpoint(value)?.1 {
        integer(port, 1, 65_535)?;
    }
    Ok(value)
}

pub(super) fn path(value: &str) -> Api<&str> {
    if !value.starts_with('/')
        || value.starts_with("//")
        || value
            .chars()
            .any(|c| js_whitespace(c) || matches!(c, '\\' | '#'))
        || !valid_escapes(value)
    {
        return Err(format());
    }
    Ok(value)
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Security {
    None,
    Tls,
    Reality,
}

impl Security {
    fn from_str(value: &str) -> Option<Self> {
        match value {
            "none" => Some(Self::None),
            "tls" => Some(Self::Tls),
            "reality" => Some(Self::Reality),
            _ => None,
        }
    }
}

pub(super) fn security(options: &mut Options, fallback: Security) -> Api<Security> {
    let security = options.lower(&["security"])?;
    let tls = options.lower(&["tls"])?;
    let security = security
        .as_deref()
        .map(|value| Security::from_str(value).ok_or_else(format))
        .transpose()?;
    let tls = match tls.as_deref() {
        None => None,
        Some(value) => match Security::from_str(value) {
            Some(security) => Some(security),
            None => boolean(Some(value))?.map(|enabled| {
                if enabled {
                    Security::Tls
                } else {
                    Security::None
                }
            }),
        },
    };
    if security.zip(tls).is_some_and(|(mode, tls)| mode != tls) {
        return Err(format());
    }
    Ok(security.or(tls).unwrap_or(fallback))
}

pub(super) fn tls_options(
    options: &mut Options,
    mode: Security,
    name_key: &str,
    client_fingerprint: bool,
    proxy: &mut Proxy,
) -> Api<()> {
    let name = options.take(&["sni", "servername", "server-name", "server_name", "peer"])?;
    let pin = options.take(&["pinsha256", "pin-sha256", "pin_sha256", "fingerprint"])?;
    let alpn = options.take(&["alpn"])?;
    let fingerprint = if client_fingerprint {
        options.lower(&[
            "fp",
            "client-fingerprint",
            "client_fingerprint",
            "clientfingerprint",
        ])?
    } else {
        None
    };
    let insecure = options
        .boolean(
            &[
                "insecure",
                "allowinsecure",
                "allow-insecure",
                "allow_insecure",
                "skipcertverify",
                "skip-cert-verify",
                "skip_cert_verify",
            ],
            true,
        )?
        .unwrap_or(false);
    if mode == Security::None {
        if name.is_some() || pin.is_some() || fingerprint.is_some() || alpn.is_some() || insecure {
            return Err(format());
        }
        return Ok(());
    }
    if let Some(name) = name {
        let (host, port) = split_endpoint(&name)?;
        if port.is_some() {
            return Err(format());
        }
        proxy.insert(name_key.into(), Value::from(host));
    }
    if let Some(pin) = pin {
        if mode == Security::Reality || !PIN.is_match(&pin) {
            return Err(format());
        }
        proxy.insert(
            "fingerprint".into(),
            Value::from(pin.replace(':', "").to_ascii_lowercase()),
        );
    }
    if let Some(fingerprint) = fingerprint {
        if !matches!(
            fingerprint.as_str(),
            "chrome"
                | "firefox"
                | "safari"
                | "ios"
                | "android"
                | "edge"
                | "360"
                | "qq"
                | "random"
                | "randomized"
        ) {
            return Err(format());
        }
        proxy.insert("client-fingerprint".into(), Value::from(fingerprint));
    }
    if let Some(alpn) = alpn {
        let parts: Vec<_> = alpn.split(',').map(trim).collect();
        if !parts.iter().all(|part| {
            !part.is_empty()
                && part.len() <= 255
                && part
                    .bytes()
                    .all(|byte| matches!(byte, b'!'..=b'+' | b'-'..=b'~'))
        }) {
            return Err(format());
        }
        proxy.insert("alpn".into(), Value::from(parts));
    }
    proxy.insert("skip-cert-verify".into(), Value::from(insecure));
    Ok(())
}

pub(super) fn udp(options: &mut Options, fallback: Option<bool>, proxy: &mut Proxy) -> Api<()> {
    super::put(
        proxy,
        "udp",
        boolean(options.take(&["udp"])?.as_deref())?.or(fallback),
    );
    Ok(())
}
