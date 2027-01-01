//! Shared fixed-chain resolution, safe state projection and private core plans.

use crate::model::{State, MAX_BINDINGS, MAX_SAFE_INTEGER};
use serde_json::{json, Number, Value};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fmt::Write as _;

mod dto;
mod outbound;
mod resolver;

#[cfg(test)]
mod tests;

pub use dto::dto;
use resolver::Resolver;

/// The config contains credentials and is intended for the owned core's stdin.
pub struct Plan {
    pub config: String,
    pub ports: Vec<u16>,
    pub fingerprint: String,
}

pub fn supported(state: &State, id: &str) -> bool {
    Resolver::new(state).resolve(id).is_ok()
}

pub fn preserves_bound_chains(before: &State, after: &State, ids: &HashSet<String>) -> bool {
    let mut targets = before
        .nodes
        .iter()
        .filter(|node| ids.contains(&node.id))
        .peekable();
    if targets.peek().is_none() {
        return true;
    }
    let mut previous = Resolver::new(before);
    let mut next = Resolver::new(after);
    let mut compared = HashSet::new();
    targets.all(|node| {
        let (Ok(old), Ok(new)) = (previous.resolve(&node.id), next.resolve(&node.id)) else {
            return false;
        };
        let mut pair = (old.root, new.root);
        while compared.insert(pair) {
            let old = previous.proxy(pair.0);
            let new = next.proxy(pair.1);
            // Reconcile on original records, including changes that project to the same config.
            let a = old.node;
            let b = new.node;
            if a.id != b.id
                || a.source_id != b.source_id
                || a.name != b.name
                || a.source_status != b.source_status
                || (a.raw_mapping != b.raw_mapping
                    && canonical(&a.raw_mapping) != canonical(&b.raw_mapping))
            {
                return false;
            }
            match (old.dialer, new.dialer) {
                (Some(old), Some(new)) => pair = (old, new),
                (None, None) => return true,
                _ => return false,
            }
        }
        true
    })
}

pub fn compile(state: &State) -> Result<Plan, &'static str> {
    let mut bindings: Vec<_> = state
        .port_bindings
        .iter()
        .filter_map(|binding| binding.node_id.as_deref().map(|node| (binding, node)))
        .collect();
    if bindings.is_empty() {
        return Err("empty");
    }
    if bindings.len() > MAX_BINDINGS {
        return Err("invalid");
    }
    bindings.sort_unstable_by_key(|(binding, _)| binding.port);
    let ports: Vec<_> = bindings.iter().map(|(binding, _)| binding.port).collect();
    let mut ids = HashSet::with_capacity(bindings.len());
    if ports[0] == 0
        || ports.windows(2).any(|pair| pair[0] == pair[1])
        || !bindings
            .iter()
            .all(|(binding, _)| ids.insert(binding.id.as_str()))
    {
        return Err("invalid");
    }

    let mut resolver = Resolver::new(state);
    let mut emitted = HashSet::new();
    let mut pending = Vec::new();
    let mut proxies = Vec::new();
    let mut listeners = Vec::with_capacity(bindings.len());
    for (binding, id) in bindings {
        let fixed = resolver.resolve(id).map_err(|failure| failure.status)?;
        let mut next = Some(fixed.root);
        while let Some(vertex) = next {
            if !emitted.insert(vertex) {
                break;
            }
            pending.push(vertex);
            next = resolver.proxy(vertex).dialer;
        }
        while let Some(vertex) = pending.pop() {
            let proxy = resolver.proxy(vertex);
            let mut outbound = proxy.outbound.as_ref().clone();
            outbound.insert("name".into(), Value::String(proxy_name(&proxy.node.id)));
            if let Some(dialer) = proxy.dialer {
                let target = resolver.proxy(dialer);
                outbound.insert(
                    "dialer-proxy".into(),
                    Value::String(proxy_name(&target.node.id)),
                );
            }
            proxies.push(Value::Object(outbound));
        }
        listeners.push(json!({
            "name": format!("am_port_{}", binding.id), "type": "mixed", "listen": "127.0.0.1",
            "port": binding.port, "proxy": proxy_name(id), "udp": false,
        }));
    }

    // Named inbound targets select the outbound. Any unassigned inbound only reaches REJECT.
    let config = canonical(&json!({
        "mode": "rule", "log-level": "silent", "allow-lan": false, "geo-auto-update": false,
        "find-process-mode": "off", "profile": { "store-selected": false, "store-fake-ip": false },
        "dns": { "enable": false }, "sniffer": { "enable": false }, "tun": { "enable": false },
        "rules": ["MATCH,REJECT"], "proxies": proxies, "listeners": listeners,
    }));
    // Electron fingerprints the canonical JSON string of the config, including its quotes.
    let encoded = serde_json::to_string(&config).expect("serialize config string");
    let fingerprint = hex::encode(Sha256::digest(encoded.as_bytes()));
    Ok(Plan {
        config,
        ports,
        fingerprint,
    })
}

fn proxy_name(id: &str) -> String {
    format!("am_node_{id}")
}

fn canonical(value: &Value) -> String {
    let mut output = String::new();
    write_canonical(value, &mut output);
    output
}

fn write_canonical(value: &Value, output: &mut String) {
    match value {
        Value::Object(object) => {
            let mut fields: Vec<_> = object.iter().collect();
            fields.sort_unstable_by(|(left, _), (right, _)| {
                left.encode_utf16().cmp(right.encode_utf16())
            });
            output.push('{');
            for (index, (key, value)) in fields.into_iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                output.push_str(&serde_json::to_string(key).expect("serialize JSON key"));
                output.push(':');
                write_canonical(value, output);
            }
            output.push('}');
        }
        Value::Array(items) => {
            output.push('[');
            for (index, item) in items.iter().enumerate() {
                if index != 0 {
                    output.push(',');
                }
                write_canonical(item, output);
            }
            output.push(']');
        }
        Value::Number(number) => write_number(number, output),
        scalar => output.push_str(&scalar.to_string()),
    }
}

fn write_number(number: &Number, output: &mut String) {
    let number = number.as_f64().expect("finite JSON number");
    if number.fract() == 0.0 && number.abs() <= MAX_SAFE_INTEGER as f64 {
        write!(output, "{}", number as i64).expect("write to string");
        return;
    }
    // Use the shortest significand, then apply ECMAScript's notation thresholds.
    let scientific = format!("{number:e}");
    let (mantissa, exponent) = scientific.split_once('e').expect("scientific notation");
    let exponent: i32 = exponent.parse().expect("scientific exponent");
    if !(-6..21).contains(&exponent) {
        write!(output, "{mantissa}e{exponent:+}").expect("write to string");
        return;
    }
    let mantissa = if let Some(unsigned) = mantissa.strip_prefix('-') {
        output.push('-');
        unsigned
    } else {
        mantissa
    };
    let digits = mantissa.replace('.', "");
    let point = exponent + 1;
    if point <= 0 {
        output.push_str("0.");
        output.extend(std::iter::repeat_n('0', (-point) as usize));
        output.push_str(&digits);
    } else if point as usize >= digits.len() {
        output.push_str(&digits);
        output.extend(std::iter::repeat_n('0', point as usize - digits.len()));
    } else {
        let (whole, fractional) = digits.split_at(point as usize);
        output.push_str(whole);
        output.push('.');
        output.push_str(fractional);
    }
}
