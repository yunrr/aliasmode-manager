use super::deadline::Deadline;
use super::{fetch, subscription_fault};
use crate::model::{valid_ping_url, valid_subscription_url, Api};
use regex::Regex;
use std::net::{IpAddr, SocketAddr};
use std::sync::LazyLock;
use url::{Host, Position, Url};

static AUTHORITY: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"\A(?i-u:https://)(\[[^\]]+\]|[^:/?#]+)(?::[0-9]+)?(?:[/?]|\z)")
        .expect("fixed HTTPS authority pattern")
});
static ENCODED_CONTROL: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i-u)%(?:[01][0-9a-f]|7f)").expect("fixed encoded control pattern")
});

pub(super) struct Target {
    url: Url,
    pub(super) hostname: String,
    literal: Option<IpAddr>,
}

#[derive(Clone)]
pub(super) struct Origin {
    pub(super) host: String,
    pub(super) hostname: String,
    pub(super) path: String,
    pub(super) literal: Option<IpAddr>,
}

pub(super) struct PinnedOrigin {
    pub(super) address: SocketAddr,
    pub(super) origin: Origin,
}

impl Target {
    pub(super) fn parse(input: &str) -> Api<Self> {
        if !valid_subscription_url(input) || ENCODED_CONTROL.is_match(input) {
            return Err(invalid());
        }
        let raw_host = AUTHORITY.captures(input).ok_or_else(invalid)?;
        let raw_host = &raw_host[1];
        if raw_host.contains('%') {
            return Err(invalid());
        }
        let url = Url::parse(input).map_err(|_| invalid())?;
        if url.port() == Some(0) {
            return Err(invalid());
        }
        let (hostname, literal) = match url.host().ok_or_else(invalid)? {
            Host::Ipv4(ip) if raw_host == ip.to_string() => (ip.to_string(), Some(ip.into())),
            Host::Ipv4(_) => return Err(invalid()),
            Host::Ipv6(ip) => (ip.to_string(), Some(ip.into())),
            Host::Domain(host) => (host.strip_suffix('.').unwrap_or(host).to_owned(), None),
        };
        // Model validation owns the public host and IP ranges shared with Ping.
        // Applying it to the normalized host alone leaves subscription ports and queries intact.
        let normalized_host = url.host_str().ok_or_else(invalid)?;
        if !valid_ping_url(&format!("https://{normalized_host}/")) {
            return Err(invalid());
        }
        Ok(Self {
            url,
            hostname,
            literal,
        })
    }

    pub(super) fn pin(
        &self,
        deadline: &Deadline,
        resolve: &impl Fn(&str, &Deadline) -> Api<Vec<IpAddr>>,
    ) -> Api<PinnedOrigin> {
        deadline.check().map_err(|_| fetch())?;
        let address = match self.literal {
            Some(address) => address,
            None => select_public(&resolve(&self.hostname, deadline)?)?,
        };
        deadline.check().map_err(|_| fetch())?;
        Ok(PinnedOrigin {
            address: SocketAddr::new(address, self.url.port().unwrap_or(443)),
            origin: self.origin(),
        })
    }

    pub(super) fn origin(&self) -> Origin {
        Origin {
            host: self.url[Position::BeforeHost..Position::AfterPort].to_owned(),
            hostname: self.hostname.clone(),
            path: self.request_path(),
            literal: self.literal,
        }
    }

    pub(super) fn preset_authority(&self) -> Option<&'static str> {
        match self.url.as_str() {
            super::DEFAULT_PING_URL => Some("www.gstatic.com:443"),
            "https://cp.cloudflare.com/generate_204" => Some("cp.cloudflare.com:443"),
            _ => None,
        }
    }

    pub(super) fn identity(&self) -> (&str, Option<u16>, &str, Option<&str>) {
        (
            &self.hostname,
            self.url.port(),
            self.url.path(),
            self.query(),
        )
    }

    fn query(&self) -> Option<&str> {
        self.url.query().filter(|query| !query.is_empty())
    }

    fn request_path(&self) -> String {
        match self.query() {
            Some(query) => format!("{}?{query}", self.url.path()),
            None => self.url.path().to_owned(),
        }
    }
}

pub(super) fn select_public(addresses: &[IpAddr]) -> Api<IpAddr> {
    let first = *addresses.first().ok_or_else(fetch)?;
    for address in addresses {
        let host = match address {
            IpAddr::V4(ip) => ip.to_string(),
            IpAddr::V6(ip) => format!("[{ip}]"),
        };
        if !valid_ping_url(&format!("https://{host}/")) {
            return Err(invalid());
        }
    }
    Ok(first)
}

fn invalid() -> crate::model::Fault {
    subscription_fault("SUBSCRIPTION_URL")
}
