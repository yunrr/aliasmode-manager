use super::options::{
    address_parts, decode_component, endpoint, integer, nonempty, single_credential, udp, uuid,
    Options, Security,
};
use super::transport::{packet_encoding, settings};
use super::{format, outbound, put, Converted};
use crate::model::Api;
use crate::parser::decode_base64;
use serde::de::{MapAccess, Visitor};
use serde::Deserializer as _;
use serde_json::Value;
use std::fmt;
use std::net::Ipv6Addr;

pub(super) fn stream_uri(body: &str, options: &mut Options, kind: &str) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    let credential = single_credential(user)?;
    let network = options.lower(&["type", "network", "transport"])?;
    let header = options.take(&["headertype", "header-type"])?;
    let (server, port) = endpoint(address, Some(443))?;
    let mut proxy = outbound(kind, server, port);
    let fallback = if kind == "trojan" {
        Security::Tls
    } else {
        Security::None
    };
    settings(
        options,
        kind,
        fallback,
        network.as_deref().unwrap_or("tcp"),
        header.as_deref(),
        &mut proxy,
    )?;
    udp(options, Some(true), &mut proxy)?;
    if kind == "trojan" {
        proxy.insert("password".into(), Value::from(credential));
    } else {
        let encryption = options.lower(&["encryption"])?;
        let flow = options.take(&["flow"])?;
        if encryption.as_deref().is_some_and(|value| value != "none")
            || flow.as_deref().is_some_and(|value| {
                value != "xtls-rprx-vision" || proxy["network"] != "tcp" || proxy["tls"] != true
            })
        {
            return Err(format());
        }
        proxy.insert("uuid".into(), Value::from(uuid(&credential)?));
        proxy.insert("encryption".into(), Value::from("none"));
        packet_encoding(options, &mut proxy)?;
        put(&mut proxy, "flow", flow);
    }
    Ok(proxy.into())
}

// A map visitor retains each top-level spelling, including duplicates JSON
// object projection would otherwise overwrite before option validation.
struct VmessFields;

impl<'de> Visitor<'de> for VmessFields {
    type Value = Vec<(String, Value)>;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("VMess options object")
    }

    fn visit_map<M: MapAccess<'de>>(self, mut map: M) -> Result<Self::Value, M::Error> {
        let mut fields = Vec::new();
        while let Some((key, value)) = map.next_entry::<String, Value>()? {
            let value = match value {
                Value::Array(list)
                    if key.eq_ignore_ascii_case("alpn") && list.iter().all(Value::is_string) =>
                {
                    let parts: Vec<_> = list.iter().filter_map(Value::as_str).collect();
                    Value::from(parts.join(","))
                }
                other => other,
            };
            fields.push((key, value));
        }
        Ok(fields)
    }
}

fn vmess_document(text: &str) -> Api<Options> {
    let mut decoder = serde_json::Deserializer::from_str(text);
    let fields = decoder.deserialize_map(VmessFields).map_err(|_| format())?;
    decoder.end().map_err(|_| format())?;
    Options::new(fields.into_iter().map(Ok))
}

pub(super) fn vmess(body: &str) -> Api<Converted> {
    let encoded = decode_component(body)?;
    let mut options = vmess_document(&decode_base64(&encoded)?)?;
    if options
        .take(&["v"])?
        .as_deref()
        .is_some_and(|version| version != "2")
    {
        return Err(format());
    }
    let host = nonempty(options.take(&["add", "server"])?)?;
    let address = if host.parse::<Ipv6Addr>().is_ok() {
        format!("[{host}]")
    } else {
        host
    };
    let address = match options.take(&["port"])? {
        Some(port) => format!("{address}:{port}"),
        None => address,
    };
    let credential = uuid(&nonempty(options.take(&["id", "uuid"])?)?)?;
    let alter_id = integer(
        options.take(&["aid", "alterid"])?.as_deref().unwrap_or("0"),
        0,
        65_535,
    )?;
    let cipher = options
        .lower(&["scy", "cipher"])?
        .unwrap_or_else(|| "auto".into());
    if !matches!(
        cipher.as_str(),
        "auto" | "aes-128-gcm" | "chacha20-poly1305" | "none" | "zero"
    ) {
        return Err(format());
    }
    let network = options.lower(&["net", "network", "transport"])?;
    let header = options.take(&["type", "headertype", "header-type"])?;
    let (server, port) = endpoint(&address, Some(443))?;
    let mut proxy = outbound("vmess", server, port);
    settings(
        &mut options,
        "vmess",
        Security::None,
        network.as_deref().unwrap_or("tcp"),
        header.as_deref(),
        &mut proxy,
    )?;
    let remark = options.take(&["ps", "name", "remarks"])?;
    let authenticated_length = options.boolean(
        &[
            "authenticated-length",
            "authenticatedlength",
            "authenticated_length",
        ],
        false,
    )?;
    let global_padding = options.boolean(
        &["global-padding", "globalpadding", "global_padding"],
        false,
    )?;
    proxy.insert("uuid".into(), Value::from(credential));
    proxy.insert("alterId".into(), Value::from(alter_id));
    proxy.insert("cipher".into(), Value::from(cipher));
    packet_encoding(&mut options, &mut proxy)?;
    udp(&mut options, Some(true), &mut proxy)?;
    put(&mut proxy, "authenticated-length", authenticated_length);
    put(&mut proxy, "global-padding", global_padding);
    options.finish(false)?;
    Ok(Converted {
        proxy,
        remark,
        encoded_credentials: vec![encoded.trim_end_matches('=').to_owned()],
    })
}
