use super::{Manager, Snapshot, INTERNAL};
use crate::catalog::{self, Change};
use crate::model::{Api, Cancel, Fault, Payload, State};
use crate::network::public_subscription_target;
use crate::{compiler, network, ping};
use serde_json::Value;

#[cfg(all(test, windows))]
pub(super) type TestFeed = dyn Fn(&str, Option<(&str, u16)>, &Cancel) -> Api<Payload> + Send + Sync;

const NODE_UNAVAILABLE: Fault = Fault::retry("SUBSCRIPTION_NODE", "subscription");
const APPROVAL_UNAVAILABLE: Fault = Fault::retry("APPROVAL_UNAVAILABLE", "subscription");
const BAD_URL: Fault = Fault::new("SUBSCRIPTION_URL", "subscription");
const BAD_PROXY: Fault = Fault::new("SUBSCRIPTION_PROXY", "subscription");

enum DownloadRoute<'a> {
    DirectOrLocal(Option<(&'a str, u16)>),
    Node(u16),
}

pub(super) fn node_route(state: &State) -> Option<&str> {
    let route = state.subscription_route.as_ref()?;
    if route["mode"] != "node" {
        return None;
    }
    route["nodeId"].as_str()
}

pub(super) fn check_cancel(method: &str, cancel: &Cancel) -> Api<()> {
    if cancel.cancelled()
        && matches!(
            method,
            "saveSubscription"
                | "deleteSubscription"
                | "updateSubscriptions"
                | "setSubscriptionRoute"
        )
    {
        return Err(Fault::new("CANCELLED", "subscription"));
    }
    cancel.check()
}

impl Manager {
    pub(super) fn prepare_change(
        &self,
        current: &Snapshot,
        method: &str,
        request: &Value,
        cancel: &Cancel,
    ) -> Api<Change> {
        let state = &current.state;
        check_cancel(method, cancel)?;
        if !matches!(method, "saveSubscription" | "updateSubscriptions") {
            return catalog::mutate(state, method, request, &|_| Err(INTERNAL), cancel);
        }
        let route = state.subscription_route.as_ref();
        let proxy = match route {
            None => None,
            Some(route) => match route["mode"].as_str() {
                Some("direct") => None,
                Some("local") => {
                    let protocol = route["protocol"]
                        .as_str()
                        .filter(|value| matches!(*value, "http" | "socks5"))
                        .ok_or(BAD_PROXY)?;
                    let port = route["port"]
                        .as_u64()
                        .and_then(|port| u16::try_from(port).ok())
                        .filter(|port| *port > 0)
                        .ok_or(BAD_PROXY)?;
                    Some((protocol, port))
                }
                Some("node") => {
                    return self.node_download(
                        current,
                        method,
                        request,
                        cancel,
                        node_route(state).ok_or(BAD_PROXY)?,
                    );
                }
                _ => return Err(BAD_PROXY),
            },
        };
        catalog::mutate(
            state,
            method,
            request,
            &|url| self.load_subscription(url, DownloadRoute::DirectOrLocal(proxy), cancel),
            cancel,
        )
    }

    fn load_subscription(
        &self,
        url: &str,
        route: DownloadRoute<'_>,
        cancel: &Cancel,
    ) -> Api<Payload> {
        #[cfg(all(test, windows))]
        if let Some(feed) = &self.subscription_feed {
            let proxy = match route {
                DownloadRoute::DirectOrLocal(proxy) => proxy,
                DownloadRoute::Node(port) => Some(("http", port)),
            };
            return feed(url, proxy, cancel);
        }
        match route {
            DownloadRoute::DirectOrLocal(proxy) => network::load(url, proxy, cancel),
            DownloadRoute::Node(port) => network::load_on_node(url, port, cancel),
        }
    }

    fn node_download(
        &self,
        current: &Snapshot,
        method: &str,
        request: &Value,
        cancel: &Cancel,
        node_id: &str,
    ) -> Api<Change> {
        let state = &current.state;
        if method == "saveSubscription" {
            // Let the catalog decide whether this save actually needs a download.
            // Renames, invalid edits and same-URL saves must never prompt or launch.
            let candidate = catalog::mutate(
                state,
                method,
                request,
                &|url| {
                    Err(if public_subscription_target(url) {
                        NODE_UNAVAILABLE
                    } else {
                        BAD_URL
                    })
                },
                cancel,
            );
            if !matches!(candidate, Err(error) if error == NODE_UNAVAILABLE) {
                return candidate;
            }
        } else {
            let requested = request["id"].as_str();
            let eligible = state.sources.iter().any(|source| {
                requested.is_none_or(|id| id == source.id)
                    && public_subscription_target(&source.url)
            });
            if !eligible {
                // Preserve ordered source-local URL failures and normal empty/not-found replies.
                return catalog::mutate(state, method, request, &|_| Err(BAD_URL), cancel);
            }
        }

        let core = current.preferences.core.as_ref().ok_or(NODE_UNAVAILABLE)?;
        if self.cleanup_pending() || !compiler::supported(state, node_id) {
            return Err(NODE_UNAVAILABLE);
        }
        check_cancel(method, cancel)?;
        let approval = self.platform.confirm_subscription_node(cancel);
        check_cancel(method, cancel)?;
        if !approval.map_err(|_| APPROVAL_UNAVAILABLE)? {
            return Err(Fault::retry("CANCELLED", "subscription"));
        }
        // One temporary listener covers the whole catalog operation. Its callback
        // has no persistence authority, so cleanup must settle before publication.
        ping::Runtime::new(core, &self.temporary_home, &self.temporary).with_node(
            state,
            node_id,
            cancel,
            |port, lease| {
                catalog::mutate(
                    state,
                    method,
                    request,
                    &|url| {
                        if !public_subscription_target(url) {
                            return Err(BAD_URL);
                        }
                        check_cancel(method, lease)?;
                        self.load_subscription(url, DownloadRoute::Node(port), lease)
                    },
                    lease,
                )
            },
        )
    }
}
