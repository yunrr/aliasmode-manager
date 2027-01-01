//! Pinned HTTPS for subscriptions and isolated node probes.

use crate::model::{Api, Cancel, Fault, Payload, MAX_NODES_PER_SOURCE};
use crate::parser::{self, Parsed};
use serde_json::Value;
use std::collections::HashSet;
use std::io::{self, BufReader, Read, Write};
use std::net::IpAddr;
use std::time::{Duration, Instant};

mod body;
mod deadline;
mod dns;
mod http;
mod target;
mod transport;

#[cfg(test)]
mod tests;

use body::Budget;
use deadline::Deadline;
use target::{Origin, PinnedOrigin, Target};
use transport::Proxy;

pub const DEFAULT_PING_URL: &str = "https://www.gstatic.com/generate_204";
const LOAD_TIMEOUT: Duration = Duration::from_secs(20);
const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const MAX_PROVIDERS: usize = 8;

#[derive(Clone)]
pub struct PingTarget {
    origin: Origin,
    authority: String,
    preset: bool,
}

/// Apply the subscription URL and literal-address policy without resolving a hostname.
pub(crate) fn public_subscription_target(url: &str) -> bool {
    Target::parse(url).is_ok()
}

pub fn load(url: &str, proxy: Option<(&str, u16)>, cancel: &Cancel) -> Api<Payload> {
    load_source(url, proxy, cancel, Deadline::new(LOAD_TIMEOUT, cancel))
}

pub(crate) fn load_on_node(url: &str, port: u16, lease: &Cancel) -> Api<Payload> {
    load_source(
        url,
        Some(("http", port)),
        lease,
        Deadline::for_temporary_port(LOAD_TIMEOUT, lease),
    )
}

fn load_source(
    url: &str,
    proxy: Option<(&str, u16)>,
    cancel: &Cancel,
    deadline: Deadline,
) -> Api<Payload> {
    if cancel.cancelled() {
        return Err(subscription_fault("CANCELLED"));
    }
    let proxy = Proxy::parse(proxy)?;
    let source = Target::parse(url)?;
    load_on_worker(
        source,
        cancel,
        deadline,
        dns::resolve,
        move |origin, budget, deadline| download(origin, proxy, budget, deadline),
    )
}

fn load_on_worker(
    source: Target,
    cancel: &Cancel,
    deadline: Deadline,
    resolve: impl Fn(&str, &Deadline) -> Api<Vec<IpAddr>> + Send + 'static,
    download: impl FnMut(&PinnedOrigin, &mut Budget, &Deadline) -> Api<(String, Option<Value>)>
        + Send
        + 'static,
) -> Api<Payload> {
    let result = deadline
        .run(move |deadline, active| load_with(&source, active, deadline, resolve, download));
    if cancel.cancelled() {
        return Err(subscription_fault("CANCELLED"));
    }
    result.map_err(|_| fetch())?
}

fn load_with(
    source: &Target,
    cancel: &Cancel,
    deadline: &Deadline,
    resolve: impl Fn(&str, &Deadline) -> Api<Vec<IpAddr>>,
    mut download: impl FnMut(&PinnedOrigin, &mut Budget, &Deadline) -> Api<(String, Option<Value>)>,
) -> Api<Payload> {
    let mut budget = Budget::default();
    let mut read = |target: &Target| -> Api<(Parsed, Option<Value>)> {
        let origin = target.pin(deadline, &resolve)?;
        let (text, usage) = deadline
            .with_port_io(|| download(&origin, &mut budget, deadline))
            .map_err(|_| fetch())??;
        deadline.check().map_err(|_| fetch())?;
        let parsed = parser::parse(&text, cancel)?;
        deadline.check().map_err(|_| fetch())?;
        Ok((parsed, usage))
    };
    let (parsed, usage) = read(source)?;
    let mut result = Payload::default();
    append(&mut result, parsed.payload)?;
    if parsed.providers.len() > MAX_PROVIDERS {
        return Err(limit());
    }
    let targets: Vec<_> = parsed
        .providers
        .iter()
        .map(|url| {
            deadline.check().map_err(|_| fetch())?;
            Target::parse(url).map_err(provider_error)
        })
        .collect::<Api<_>>()?;
    let mut seen = HashSet::from([source.identity()]);
    for target in &targets {
        if !seen.insert(target.identity()) {
            return Err(subscription_fault("SUBSCRIPTION_PROVIDER"));
        }
    }
    for target in &targets {
        let (provider, _) = read(target).map_err(provider_error)?;
        if !provider.providers.is_empty() {
            return Err(subscription_fault("SUBSCRIPTION_PROVIDER"));
        }
        if provider.payload.proxies.is_empty() {
            return Err(subscription_fault("SUBSCRIPTION_EMPTY"));
        }
        append(&mut result, provider.payload)?;
    }
    if result.proxies.is_empty() {
        return Err(subscription_fault("SUBSCRIPTION_EMPTY"));
    }
    result.usage = usage;
    deadline.check().map_err(|_| fetch())?;
    Ok(result)
}

fn append(result: &mut Payload, value: Payload) -> Api<()> {
    let skipped = result.skipped_count.unwrap_or(0) + value.skipped_count.unwrap_or(0);
    if result.proxies.len() + value.proxies.len() + skipped > MAX_NODES_PER_SOURCE
        || result.groups.len() + value.groups.len() > MAX_NODES_PER_SOURCE
    {
        return Err(limit());
    }
    result.proxies.extend(value.proxies);
    result.groups.extend(value.groups);
    result.skipped_count = (skipped > 0).then_some(skipped);
    Ok(())
}

fn download(
    origin: &PinnedOrigin,
    proxy: Option<Proxy>,
    budget: &mut Budget,
    deadline: &Deadline,
) -> Api<(String, Option<Value>)> {
    let connect_fault = || {
        if proxy.is_some() {
            subscription_fault("SUBSCRIPTION_PROXY")
        } else {
            fetch()
        }
    };
    let mut socket = transport::open(origin, proxy, deadline).map_err(|_| connect_fault())?;
    transport::request(&mut socket, &origin.origin, false).map_err(|_| fetch())?;
    body::download_body(&mut BufReader::new(socket), budget, deadline)
}

pub fn validate_ping(url: &str, cancel: &Cancel) -> Api<()> {
    let result = resolve_ping(url, cancel);
    cancel.check()?;
    result
        .map(|_| ())
        .map_err(|_| Fault::new("VALIDATION_FAILED", "validation"))
}

pub fn resolve_ping(url: &str, cancel: &Cancel) -> Api<PingTarget> {
    let deadline = Deadline::new(LOAD_TIMEOUT, cancel);
    let failure = || Fault::retry("PING_FAILED", "ping");
    if cancel.cancelled() {
        return Err(Fault::retry("CANCELLED", "ping"));
    }
    let target = ping_url(url).map_err(|_| failure())?;
    let result = deadline.run(move |deadline, _| pin_ping(&target, deadline, dns::resolve));
    if cancel.cancelled() {
        return Err(Fault::retry("CANCELLED", "ping"));
    }
    result.map_err(|_| failure())?.map_err(|_| failure())
}

fn ping_url(url: &str) -> Api<Target> {
    if !crate::model::valid_ping_url(url) {
        return Err(Fault::retry("PING_FAILED", "ping"));
    }
    Target::parse(url)
}

fn pin_ping(
    target: &Target,
    deadline: &Deadline,
    resolve: impl Fn(&str, &Deadline) -> Api<Vec<IpAddr>>,
) -> Api<PingTarget> {
    deadline.check().map_err(|_| fetch())?;
    if let Some(authority) = target.preset_authority() {
        return Ok(PingTarget {
            origin: target.origin(),
            authority: authority.to_owned(),
            preset: true,
        });
    }
    let pinned = target.pin(deadline, &resolve)?;
    Ok(PingTarget {
        origin: pinned.origin,
        authority: pinned.address.to_string(),
        preset: false,
    })
}

pub fn probe(target: &PingTarget, port: u16, cancel: &Cancel) -> Result<(u16, u16), &'static str> {
    if port == 0 || cancel.cancelled() {
        return Err("failed");
    }
    let deadline = Deadline::for_temporary_port(PROBE_TIMEOUT, cancel);
    let target = target.clone();
    let outcome = deadline.run(move |deadline, _| {
        probe_with(&target, deadline, || {
            transport::open_ping(&target, port, deadline)
        })
    });
    if cancel.cancelled() {
        return Err("failed");
    }
    outcome.and_then(|result| result).map_err(|error| {
        if error.kind() == io::ErrorKind::TimedOut {
            "timeout"
        } else {
            "failed"
        }
    })
}

fn probe_with<S: Read + Write>(
    target: &PingTarget,
    deadline: &Deadline,
    open: impl FnOnce() -> io::Result<S>,
) -> io::Result<(u16, u16)> {
    let (sent, received, head) = deadline.with_port_io(|| {
        let mut socket = open()?;
        deadline.check()?;
        let sent = Instant::now();
        transport::request(&mut socket, &target.origin, true)?;
        let head = http::read_head(&mut BufReader::new(socket), http::ORIGIN_HEADER_LIMIT)?;
        Ok::<_, io::Error>((sent, Instant::now(), head))
    })??;
    deadline.check()?;
    if (target.preset && head.status != 204) || !(200..300).contains(&head.status) {
        return Err(http::invalid());
    }
    let ms = |elapsed: Duration| {
        ((elapsed.as_micros() + 500) / 1000).clamp(1, u128::from(u16::MAX)) as u16
    };
    Ok((ms(received - sent), ms(received - deadline.started)))
}

fn subscription_fault(code: &'static str) -> Fault {
    Fault::new(code, "subscription")
}

fn fetch() -> Fault {
    Fault::retry("SUBSCRIPTION_FETCH", "subscription")
}

fn limit() -> Fault {
    subscription_fault("SUBSCRIPTION_LIMIT")
}

fn provider_error(error: Fault) -> Fault {
    if error.code == "SUBSCRIPTION_URL" {
        subscription_fault("SUBSCRIPTION_PROVIDER")
    } else {
        error
    }
}
