//! Cross-origin media `Referer` fallback and short-lived per-host memory.
//!
//! Some upstream media CDNs require the active site's `Referer` for hotlink
//! protection, while third-party CDNs hosted outside the active site origin
//! reject foreign `Referer` headers with HTTP 403 (browsers normally suppress
//! `Referer` via `no-referrer`). Keep sending `Referer: <base>/` by default,
//! and when a cross-origin media request receives HTTP 403 with `Referer`,
//! retry once without `Referer` and remember `(base_origin, media_host)` for
//! the current transport scope.

use once_cell::sync::Lazy;
use serde_json::json;
use std::collections::HashMap;
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

const NO_REFERER_TTL: Duration = Duration::from_secs(600);
const MAX_NO_REFERER_ENTRIES: usize = 64;

static NO_REFERER_HOSTS: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));

fn lock_hosts() -> MutexGuard<'static, HashMap<String, Instant>> {
    NO_REFERER_HOSTS
        .lock()
        .unwrap_or_else(|err| err.into_inner())
}

fn cache_key(base_origin: &str, host: &str) -> String {
    format!(
        "{}\0{}",
        base_origin.trim_end_matches('/').to_ascii_lowercase(),
        host.to_ascii_lowercase()
    )
}

fn is_cross_origin(base_origin: &str, target: &url::Url) -> bool {
    if base_origin.is_empty() {
        return false;
    }
    url::Url::parse(base_origin)
        .ok()
        .is_some_and(|base_url| base_url.origin() != target.origin())
}

fn omits_referer(base_origin: &str, host: &str, now: Instant) -> bool {
    let key = cache_key(base_origin, host);
    lock_hosts().get(&key).is_some_and(|expires| now < *expires)
}

pub(crate) fn initial_referer(base_origin: &str, target: Option<&url::Url>) -> Option<String> {
    if base_origin.is_empty() {
        return None;
    }
    if let Some(target_url) = target {
        if is_cross_origin(base_origin, target_url)
            && target_url
                .host_str()
                .is_some_and(|host| omits_referer(base_origin, host, Instant::now()))
        {
            return None;
        }
    }
    Some(format!("{base_origin}/"))
}

pub(crate) fn can_retry_without_referer(
    base_origin: &str,
    target: Option<&url::Url>,
    sent_referer: bool,
    status: u16,
) -> bool {
    status == 403
        && sent_referer
        && target.is_some_and(|target_url| is_cross_origin(base_origin, target_url))
}

pub(crate) fn remember_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() {
        return;
    }
    let Some(target_url) = target else {
        return;
    };
    if !is_cross_origin(base_origin, target_url) {
        return;
    }
    let Some(host) = target_url.host_str() else {
        return;
    };
    let now = Instant::now();
    let mut hosts = lock_hosts();
    hosts.retain(|_, expires| now < *expires);
    if hosts.len() >= MAX_NO_REFERER_ENTRIES {
        hosts.clear();
    }
    hosts.insert(cache_key(base_origin, host), now + NO_REFERER_TTL);
}

pub(crate) fn forget_no_referer(base_origin: &str, target: Option<&url::Url>) {
    if base_origin.is_empty() {
        return;
    }
    let Some(host) = target.and_then(|target_url| target_url.host_str()) else {
        return;
    };
    lock_hosts().remove(&cache_key(base_origin, host));
}

pub(crate) fn clear() {
    lock_hosts().clear();
}

pub(crate) async fn get_with_fallback(
    url: &str,
    resource: &str,
    attempt: u32,
    timeout: Duration,
    deadline: Instant,
    public_dns: bool,
) -> Result<reqwest::Response, String> {
    let base_origin = crate::net::base();
    let initial_target = url::Url::parse(url).ok();
    let referer = initial_referer(&base_origin, initial_target.as_ref());
    let mut resp =
        crate::net::get_with_dns(url, timeout, None, referer.as_deref(), public_dns).await?;
    if can_retry_without_referer(
        &base_origin,
        Some(resp.url()),
        referer.is_some(),
        resp.status().as_u16(),
    ) {
        crate::playback_log::record(
            "network.referer_fallback",
            json!({"resource": resource, "attempt": attempt}),
        );
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(timeout);
            let retry_resp =
                crate::net::get_with_dns(url, retry_timeout, None, None, public_dns).await?;
            if retry_resp.status().is_success() {
                remember_no_referer(&base_origin, initial_target.as_ref());
                remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if referer.is_none() && resp.status().as_u16() == 403 {
        forget_no_referer(&base_origin, initial_target.as_ref());
        forget_no_referer(&base_origin, Some(resp.url()));
    }
    Ok(resp)
}
