use super::options::{host_header, integer, path, security, tls_options, Options, Security};
use super::{format, put, trim, Proxy};
use crate::model::Api;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use serde_json::{json, Value};

pub(super) fn settings(
    options: &mut Options,
    kind: &str,
    fallback: Security,
    network: &str,
    header: Option<&str>,
    proxy: &mut Proxy,
) -> Api<()> {
    let mode = security(options, fallback)?;
    let network = transport(options, network, header, proxy)?;
    if (kind == "trojan" && (mode == Security::None || network == "h2"))
        || (mode == Security::Reality && !matches!(network, "tcp" | "grpc"))
    {
        return Err(format());
    }
    tls_options(
        options,
        mode,
        if kind == "trojan" {
            "sni"
        } else {
            "servername"
        },
        true,
        proxy,
    )?;
    proxy.insert("tls".into(), Value::from(mode != Security::None));
    proxy.insert("network".into(), Value::from(network));
    if mode == Security::Reality {
        proxy.insert("reality-opts".into(), reality(options)?);
    }
    Ok(())
}

fn transport(
    options: &mut Options,
    network: &str,
    header: Option<&str>,
    proxy: &mut Proxy,
) -> Api<&'static str> {
    if let Some(header) = header.map(str::to_ascii_lowercase) {
        if header != "none" && (network != "grpc" || header != "gun") {
            return Err(format());
        }
    }
    match network {
        "raw" | "tcp" => Ok("tcp"),
        "ws" | "websocket" | "httpupgrade" => {
            proxy.insert(
                "ws-opts".into(),
                websocket(options, network == "httpupgrade")?,
            );
            Ok("ws")
        }
        "grpc" => {
            let mode = options.lower(&["mode"])?;
            let service =
                options.take(&["servicename", "service-name", "grpc-service-name", "path"])?;
            let service = service
                .as_deref()
                .map(|text| text.strip_prefix('/').unwrap_or(text));
            if mode.as_deref().is_some_and(|mode| mode != "gun")
                || service.is_some_and(|text| {
                    !text
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
                })
            {
                return Err(format());
            }
            let mut grpc = Proxy::new();
            put(
                &mut grpc,
                "grpc-service-name",
                service.filter(|text| !text.is_empty()),
            );
            proxy.insert("grpc-opts".into(), Value::Object(grpc));
            Ok("grpc")
        }
        "h2" => {
            let mut h2 = Proxy::new();
            if let Some(host) = options.take(&["host"])? {
                let hosts = host
                    .split(',')
                    .map(|item| host_header(trim(item)))
                    .collect::<Api<Vec<_>>>()?;
                h2.insert("host".into(), Value::from(hosts));
            }
            let raw_path = options.take(&["path"])?;
            put(&mut h2, "path", raw_path.as_deref().map(path).transpose()?);
            proxy.insert("h2-opts".into(), Value::Object(h2));
            Ok("h2")
        }
        _ => Err(format()),
    }
}

fn websocket(options: &mut Options, upgrade: bool) -> Api<Value> {
    let host = options.take(&["host"])?;
    let raw_path = options.take(&["path"])?;
    let explicit = options.take(&["ed", "earlydata", "max-early-data", "maxearlydata"])?;
    let (path, embedded) = match raw_path.as_deref() {
        Some(raw) => websocket_path(path(raw)?)?,
        None => (None, None),
    };
    if embedded
        .zip(explicit.as_deref())
        .is_some_and(|(embedded, explicit)| embedded != explicit)
    {
        return Err(format());
    }
    let size = explicit
        .as_deref()
        .or(embedded)
        .map(|early| integer(early, 0, 65_535))
        .transpose()?;
    let header = options.take(&["eh", "early-data-header-name", "earlydataheadername"])?;
    if header.as_ref().is_some_and(|text| {
        size.unwrap_or(0) == 0
            || !text
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || b"!#$%&'*+.^_`|~-".contains(&byte))
    }) || (upgrade && size.unwrap_or(0) > 0)
    {
        return Err(format());
    }
    let mut ws = Proxy::new();
    if let Some(host) = host {
        ws.insert("headers".into(), json!({"Host": host_header(&host)?}));
    }
    put(&mut ws, "path", path);
    put(&mut ws, "max-early-data", size);
    put(&mut ws, "early-data-header-name", header);
    put(&mut ws, "v2ray-http-upgrade", upgrade.then_some(true));
    Ok(Value::Object(ws))
}

fn websocket_path(raw: &str) -> Api<(Option<String>, Option<&str>)> {
    let Some((prefix, query)) = raw.split_once('?') else {
        return Ok((Some(raw.to_owned()), None));
    };
    let mut early_data = None;
    let mut remaining = Vec::new();
    for part in query.split('&') {
        if let Some(early) = part.strip_prefix("ed=") {
            if early_data.replace(early).is_some() {
                return Err(format());
            }
        } else {
            remaining.push(part);
        }
    }
    let path = if early_data.is_none() {
        raw.to_owned()
    } else if remaining.is_empty() {
        prefix.to_owned()
    } else {
        format!("{prefix}?{}", remaining.join("&"))
    };
    Ok((Some(path), early_data))
}

fn reality(options: &mut Options) -> Api<Value> {
    let key = options
        .take(&["pbk", "publickey", "public-key"])?
        .ok_or_else(format)?;
    let key = key.strip_suffix('=').unwrap_or(&key);
    let id = options
        .take(&["sid", "shortid", "short-id"])?
        .unwrap_or_default();
    let spider = options.take(&["spx", "spiderx", "spider-x"])?;
    if key.len() != 43
        || URL_SAFE_NO_PAD.decode(key).is_err()
        || id.len() > 16
        || id.len() % 2 != 0
        || !id.bytes().all(|byte| byte.is_ascii_hexdigit())
        || spider.as_deref().is_some_and(|spider| spider != "/")
    {
        return Err(format());
    }
    Ok(json!({"public-key": key, "short-id": id}))
}

pub(super) fn packet_encoding(options: &mut Options, proxy: &mut Proxy) -> Api<()> {
    match options
        .lower(&["packetencoding", "packet-encoding", "packet_encoding"])?
        .as_deref()
    {
        None | Some("none") => Ok(()),
        Some(encoding @ ("packetaddr" | "xudp")) => {
            proxy.insert("packet-encoding".into(), Value::from(encoding));
            Ok(())
        }
        _ => Err(format()),
    }
}
