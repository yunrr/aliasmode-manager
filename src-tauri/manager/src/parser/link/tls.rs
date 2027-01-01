use super::options::{
    address_parts, boolean, credential_pair, endpoint, integer, nonempty, security,
    single_credential, split_endpoint, tls_options, udp, uuid, Options, Security,
};
use super::{format, outbound, put, trim, Converted, Proxy};
use crate::model::Api;
use crate::parser::first_hopping_port;
use regex::Regex;
use serde_json::Value;
use std::sync::LazyLock;

static BANDWIDTH: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)\A([0-9]{1,9}(?:\.[0-9]{1,3})?)(?: ?([kmgt]?bps))?\z")
        .expect("bandwidth pattern")
});

fn fixed_tls(options: &mut Options, client_fingerprint: bool, proxy: &mut Proxy) -> Api<()> {
    if security(options, Security::Tls)? != Security::Tls {
        return Err(format());
    }
    tls_options(options, Security::Tls, "sni", client_fingerprint, proxy)
}

fn fixed_transport(options: &mut Options, allowed: &[&str]) -> Api<()> {
    if options
        .lower(&["type", "network", "transport", "protocol"])?
        .as_deref()
        .is_some_and(|value| !allowed.contains(&value))
    {
        return Err(format());
    }
    Ok(())
}

fn bandwidth(value: Option<String>) -> Api<Option<String>> {
    let Some(value) = value else { return Ok(None) };
    let parts = BANDWIDTH.captures(&value).ok_or_else(format)?;
    let speed = parts.get(1).ok_or_else(format)?.as_str();
    if speed.parse::<f64>().map_err(|_| format())? <= 0.0 {
        return Err(format());
    }
    let unit = parts.get(2).map_or("Mbps", |item| item.as_str());
    Ok(Some(format!("{speed} {unit}")))
}

fn bandwidth_options(options: &mut Options, proxy: &mut Proxy, required: bool) -> Api<()> {
    let up = bandwidth(options.take(&["up", "upmbps", "up-mbps", "up_mbps"])?)?;
    let down = bandwidth(options.take(&["down", "downmbps", "down-mbps", "down_mbps"])?)?;
    if required && (up.is_none() || down.is_none()) {
        return Err(format());
    }
    put(proxy, "up", up);
    put(proxy, "down", down);
    Ok(())
}

fn auth_option(user: Option<&str>, options: &mut Options, aliases: &[&str]) -> Api<Option<String>> {
    let authority = user.map(|user| single_credential(Some(user))).transpose()?;
    let query = options.take(aliases)?;
    if authority
        .as_deref()
        .zip(query.as_deref())
        .is_some_and(|(authority, query)| authority != query)
    {
        return Err(format());
    }
    Ok(authority.or(query))
}

pub(super) fn hysteria2(body: &str, options: &mut Options) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    let (server, port_text) = split_endpoint(address)?;
    let authority = port_text.filter(|port| port.contains(['-', ',']));
    let explicit = options.take(&["mport", "ports"])?;
    if authority
        .zip(explicit.as_deref())
        .is_some_and(|(authority, explicit)| authority != explicit)
    {
        return Err(format());
    }
    let ports = authority.or(explicit.as_deref());
    let first_port = ports
        .map(|ports| first_hopping_port(ports).ok_or_else(format))
        .transpose()?;
    let port = match (authority, port_text) {
        (Some(_), _) => first_port.ok_or_else(format)?,
        (_, Some(port)) => integer(port, 1, 65_535)? as u16,
        _ => 443,
    };
    let password = nonempty(auth_option(user, options, &["auth", "password"])?)?;
    let obfs = options.lower(&["obfs"])?;
    let obfs_password = options.take(&["obfs-password", "obfs_password", "obfspassword"])?;
    let mut proxy = outbound("hysteria2", server, port);
    proxy.insert("password".into(), Value::from(password));
    put(&mut proxy, "ports", ports);
    match obfs.as_deref() {
        Some("salamander")
            if obfs_password
                .as_deref()
                .is_some_and(|value| !trim(value).is_empty()) =>
        {
            put(&mut proxy, "obfs", obfs);
            put(&mut proxy, "obfs-password", obfs_password);
        }
        None | Some("none") if obfs_password.is_none() => {}
        _ => return Err(format()),
    }
    fixed_transport(options, &["udp", "quic"])?;
    bandwidth_options(options, &mut proxy, false)?;
    fixed_tls(options, false, &mut proxy)?;
    udp(options, None, &mut proxy)?;
    Ok(proxy.into())
}

pub(super) fn hysteria(body: &str, options: &mut Options) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    let auth = auth_option(user, options, &["auth", "auth-str"])?;
    let protocol = options
        .lower(&["protocol"])?
        .unwrap_or_else(|| "udp".to_owned());
    if !matches!(protocol.as_str(), "udp" | "wechat-video" | "faketcp") {
        return Err(format());
    }
    let (server, port) = endpoint(address, Some(443))?;
    let mut proxy = outbound("hysteria", server, port);
    proxy.insert("protocol".into(), Value::from(protocol));
    bandwidth_options(options, &mut proxy, true)?;
    put(&mut proxy, "auth-str", auth);
    put(&mut proxy, "obfs", options.take(&["obfs"])?);
    fixed_tls(options, false, &mut proxy)?;
    udp(options, None, &mut proxy)?;
    Ok(proxy.into())
}

pub(super) fn tuic(body: &str, options: &mut Options) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    let (username, password) = credential_pair(user.ok_or_else(format)?)?;
    if options
        .take(&["version"])?
        .as_deref()
        .is_some_and(|version| version != "5")
    {
        return Err(format());
    }
    fixed_transport(options, &["udp", "quic"])?;
    let congestion = options.lower(&[
        "congestion-control",
        "congestion_control",
        "congestion-controller",
        "congestion_controller",
        "congestioncontroller",
    ])?;
    let relay = options.lower(&["udp-relay-mode", "udp_relay_mode", "udprelaymode"])?;
    if congestion
        .as_deref()
        .is_some_and(|mode| !matches!(mode, "cubic" | "new_reno" | "bbr"))
        || relay
            .as_deref()
            .is_some_and(|mode| !matches!(mode, "native" | "quic"))
    {
        return Err(format());
    }
    let disable_sni = boolean(
        options
            .take(&["disable-sni", "disable_sni", "disablesni"])?
            .as_deref(),
    )?;
    let reduce_rtt = boolean(
        options
            .take(&[
                "reduce-rtt",
                "reduce_rtt",
                "reducertt",
                "zero-rtt-handshake",
                "zero_rtt_handshake",
            ])?
            .as_deref(),
    )?;
    let heartbeat = options.take(&[
        "heartbeat-interval",
        "heartbeat_interval",
        "heartbeatinterval",
        "heartbeat",
    ])?;
    let (server, port) = endpoint(address, Some(443))?;
    let mut proxy = outbound("tuic", server, port);
    proxy.insert("uuid".into(), Value::from(uuid(&username)?));
    proxy.insert("password".into(), Value::from(password));
    fixed_tls(options, false, &mut proxy)?;
    udp(options, None, &mut proxy)?;
    put(&mut proxy, "congestion-controller", congestion);
    put(&mut proxy, "udp-relay-mode", relay);
    put(&mut proxy, "disable-sni", disable_sni);
    put(&mut proxy, "reduce-rtt", reduce_rtt);
    put(
        &mut proxy,
        "heartbeat-interval",
        heartbeat
            .as_deref()
            .map(|value| integer(value, 1, 2_147_483_647))
            .transpose()?,
    );
    Ok(proxy.into())
}

pub(super) fn anytls(body: &str, options: &mut Options) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    fixed_transport(options, &["tcp", "raw"])?;
    let check = options.take(&[
        "idle-session-check-interval",
        "idlesessioncheckinterval",
        "idle_session_check_interval",
    ])?;
    let timeout = options.take(&[
        "idle-session-timeout",
        "idlesessiontimeout",
        "idle_session_timeout",
    ])?;
    let idle = options.take(&["min-idle-session", "minidlesession", "min_idle_session"])?;
    let (server, port) = endpoint(address, Some(443))?;
    let mut proxy = outbound("anytls", server, port);
    proxy.insert("password".into(), Value::from(single_credential(user)?));
    fixed_tls(options, true, &mut proxy)?;
    udp(options, None, &mut proxy)?;
    put(
        &mut proxy,
        "idle-session-check-interval",
        check
            .as_deref()
            .map(|value| integer(value, 1, 2_147_483_647))
            .transpose()?,
    );
    put(
        &mut proxy,
        "idle-session-timeout",
        timeout
            .as_deref()
            .map(|value| integer(value, 1, 2_147_483_647))
            .transpose()?,
    );
    put(
        &mut proxy,
        "min-idle-session",
        idle.as_deref()
            .map(|value| integer(value, 0, 65_535))
            .transpose()?,
    );
    Ok(proxy.into())
}

pub(super) fn conventional(body: &str, options: &mut Options, scheme: &str) -> Api<Converted> {
    let (address, user) = address_parts(body)?;
    let socks = matches!(scheme, "socks5" | "socks5h");
    let https = matches!(scheme, "https" | "https-proxy");
    let ordinary = matches!(scheme, "http" | "https");
    if ordinary && user.is_none() {
        return Err(format());
    }
    let default_port = (!ordinary).then_some(if socks {
        1080
    } else if https {
        443
    } else {
        80
    });
    let (server, port) = endpoint(address, default_port)?;
    let fallback = if https { Security::Tls } else { Security::None };
    let mode = security(options, fallback)?;
    if mode == Security::Reality || (!socks && mode != fallback) {
        return Err(format());
    }
    fixed_transport(options, &["tcp", "raw"])?;
    let mut proxy = outbound(if socks { "socks5" } else { "http" }, server, port);
    if let Some(user) = user {
        let (username, password) = credential_pair(user)?;
        proxy.insert("username".into(), Value::from(username));
        proxy.insert("password".into(), Value::from(password));
    }
    put(&mut proxy, "tls", (mode == Security::Tls).then_some(true));
    tls_options(options, mode, "sni", false, &mut proxy)?;
    if socks {
        udp(options, None, &mut proxy)?;
    }
    Ok(proxy.into())
}
