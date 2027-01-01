use super::options::{
    address_parts, boolean, decode_component, endpoint, host_header, integer, nonempty, path,
    safe_text, udp, Options,
};
use super::{format, outbound, put, Converted, Proxy};
use crate::model::Api;
use crate::parser::decode_base64;
use serde_json::Value;
use std::net::Ipv6Addr;

fn token(value: &str, punctuation: &[u8]) -> bool {
    value.len() <= 64
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || punctuation.contains(&byte))
}

fn plugin(value: &str, proxy: &mut Proxy) -> Api<()> {
    let mut parts = value.split(';');
    let name = parts.next().ok_or_else(format)?;
    let mut options = Options::new(parts.filter(|pair| !pair.is_empty()).map(|pair| {
        let (key, value) = pair.split_once('=').unwrap_or((pair, "true"));
        Ok((key.to_owned(), Value::from(value)))
    }))?;
    let mut settings = Proxy::new();
    let name = match name {
        "obfs-local" | "simple-obfs" | "obfs" => {
            let mode = options.take(&["obfs", "mode"])?;
            if !matches!(mode.as_deref(), Some("http" | "tls")) {
                return Err(format());
            }
            let host = options.take(&["obfs-host", "host"])?;
            put(
                &mut settings,
                "host",
                host.as_deref().map(host_header).transpose()?,
            );
            put(&mut settings, "mode", mode);
            "obfs"
        }
        "v2ray-plugin" => {
            let mode = options.take(&["mode"])?;
            if mode.as_deref().is_some_and(|mode| mode != "websocket") {
                return Err(format());
            }
            settings.insert("mode".into(), Value::from("websocket"));
            let host = options.take(&["host"])?;
            let raw_path = options.take(&["path"])?;
            put(
                &mut settings,
                "host",
                host.as_deref().map(host_header).transpose()?,
            );
            put(
                &mut settings,
                "path",
                raw_path.as_deref().map(path).transpose()?,
            );
            put(
                &mut settings,
                "tls",
                boolean(options.take(&["tls"])?.as_deref())?,
            );
            put(
                &mut settings,
                "mux",
                boolean(options.take(&["mux"])?.as_deref())?,
            );
            "v2ray-plugin"
        }
        _ => return Err(format()),
    };
    options.finish(true)?;
    proxy.insert("plugin".into(), Value::from(name));
    proxy.insert("plugin-opts".into(), Value::Object(settings));
    Ok(())
}

pub(super) fn ss(body: &str, options: &mut Options) -> Api<Converted> {
    let decoded;
    let mut encoded_credentials = Vec::new();
    let (address, auth) = if body.contains('@') {
        let (address, user) = address_parts(body)?;
        let user = decode_component(user.ok_or_else(format)?)?;
        decoded = if user.contains(':') {
            user
        } else {
            let credentials = decode_base64(&user)?;
            encoded_credentials.push(user.trim_end_matches('=').to_owned());
            credentials
        };
        (address, decoded.as_str())
    } else {
        let user = decode_component(body)?;
        decoded = decode_base64(&user)?;
        safe_text(&decoded)?;
        encoded_credentials.push(user.trim_end_matches('=').to_owned());
        let (auth, address) = decoded.rsplit_once('@').ok_or_else(format)?;
        (address, auth)
    };
    let (cipher, password) = auth.split_once(':').ok_or_else(format)?;
    let cipher = cipher.to_ascii_lowercase();
    if !token(&cipher, b"_-") {
        return Err(format());
    }
    let password = nonempty(Some(password.to_owned()))?;
    let uot = boolean(
        options
            .take(&["udp-over-tcp", "udp_over_tcp", "udpovertcp", "uot"])?
            .as_deref(),
    )?;
    let version = options.take(&[
        "udp-over-tcp-version",
        "udp_over_tcp_version",
        "udpovertcpversion",
    ])?;
    if version.is_some() && uot != Some(true) {
        return Err(format());
    }
    let (server, port) = endpoint(address, None)?;
    let mut proxy = outbound("ss", server, port);
    proxy.insert("cipher".into(), Value::from(cipher));
    proxy.insert("password".into(), Value::from(password));
    udp(options, None, &mut proxy)?;
    if let Some(value) = options.take(&["plugin"])? {
        plugin(&value, &mut proxy)?;
    }
    put(&mut proxy, "udp-over-tcp", uot);
    put(
        &mut proxy,
        "udp-over-tcp-version",
        version
            .as_deref()
            .map(|value| integer(value, 1, 2))
            .transpose()?,
    );
    Ok(Converted {
        proxy,
        remark: None,
        encoded_credentials,
    })
}

pub(super) fn ssr(body: &str, outer: &mut Options) -> Api<Converted> {
    let encoded = decode_component(body)?;
    let text = decode_base64(&encoded)?;
    safe_text(&text)?;
    let (address, query) = text.split_once("/?").unwrap_or((&text, ""));
    let mut options = Options::query(query)?;
    let parts: Vec<_> = address.rsplitn(6, ':').collect();
    let &[password, obfs, cipher, protocol, port, server] = parts.as_slice() else {
        return Err(format());
    };
    if ![protocol, cipher, obfs]
        .iter()
        .all(|value| token(value, b"_.-"))
    {
        return Err(format());
    }
    let decode = |value: &str| -> Api<String> {
        let decoded = decode_base64(value)?;
        safe_text(&decoded)?;
        Ok(decoded)
    };
    let remark = options
        .take(&["remarks"])?
        .as_deref()
        .map(decode)
        .transpose()?;
    let obfs_param = options
        .take(&["obfsparam", "obfs-param"])?
        .as_deref()
        .map(decode)
        .transpose()?;
    let protocol_param = options
        .take(&["protoparam", "protocol-param"])?
        .as_deref()
        .map(decode)
        .transpose()?;
    let udp = boolean(options.take(&["udp"])?.as_deref())?;
    let outer_udp = boolean(outer.take(&["udp"])?.as_deref())?;
    let udp_port = options.take(&["udpport", "udp-port"])?;
    if udp
        .zip(outer_udp)
        .is_some_and(|(inside, outside)| inside != outside)
        || udp_port.as_deref().is_some_and(|value| value != "0")
        || boolean(options.take(&["uot"])?.as_deref())? == Some(true)
    {
        return Err(format());
    }
    options.finish(false)?;
    let address = if server.parse::<Ipv6Addr>().is_ok() {
        format!("[{server}]:{port}")
    } else {
        format!("{server}:{port}")
    };
    let (server, port) = endpoint(&address, None)?;
    let mut proxy = outbound("ssr", server, port);
    proxy.insert("protocol".into(), Value::from(protocol));
    proxy.insert("cipher".into(), Value::from(cipher));
    proxy.insert("obfs".into(), Value::from(obfs));
    proxy.insert(
        "password".into(),
        Value::from(nonempty(Some(decode(password)?))?),
    );
    put(&mut proxy, "udp", udp.or(outer_udp));
    put(&mut proxy, "obfs-param", obfs_param);
    put(&mut proxy, "protocol-param", protocol_param);
    Ok(Converted {
        proxy,
        remark,
        encoded_credentials: vec![
            encoded.trim_end_matches('=').to_owned(),
            password.trim_end_matches('=').to_owned(),
        ],
    })
}
