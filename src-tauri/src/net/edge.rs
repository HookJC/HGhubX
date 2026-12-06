//! Generic media byte download with retry and DNS fallback (no site-specific API envelope).

use super::redact::{err_text, heal_client};
use super::{MEDIA_DNS_ROUTES, NEXT_REQUEST};
#[cfg(test)]
use crate::network_policy;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

/// 正文逐块读取的空闲上限：超过这么久没有新字节就判死（只用于封面这类小图）。
const IDLE_CHUNK_TIMEOUT: Duration = Duration::from_secs(6);

pub(super) fn retryable_error(error: &str) -> bool {
    if error == "401" {
        return false;
    }
    if let Some(status) = error
        .strip_prefix("HTTP ")
        .and_then(|s| s.split_whitespace().next())
        .and_then(|s| s.parse::<u16>().ok())
    {
        return matches!(status, 408 | 425 | 429 | 500..=599);
    }
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

pub(super) async fn with_retry<F, Fut, T>(retry: bool, mut f: F) -> Result<T, String>
where
    F: FnMut() -> Fut,
    Fut: std::future::Future<Output = Result<T, String>>,
{
    let mut last = String::from("network error");
    let attempts = if retry { 3 } else { 1 };
    for attempt in 0..attempts {
        match f().await {
            Ok(v) => return Ok(v),
            Err(e) => {
                last = e;
                if !retryable_error(&last) {
                    return Err(last);
                }
                heal_client(&last);
                if attempt + 1 < attempts {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }
    Err(last)
}

#[cfg(test)]
pub(crate) fn edge_redirect_target(
    current: &url::Url,
    status: u16,
    location: &str,
    guest_get: bool,
) -> Result<url::Url, String> {
    if !guest_get || !matches!(status, 301..=303) {
        return Err("重定向已拒绝".into());
    }
    network_policy::redirect_target(current, location)
}

/// 拉原始字节（图片 / m3u8 / 分片），保留重定向后的最终 URL。
pub async fn fetch_bytes(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    fetch_bytes_with_url(url)
        .await
        .map(|(_, ctype, bytes)| (ctype, bytes))
}

/// 封面这类几十 KB 的小图：单次尝试给 12s（源站首字节常常要 1.5s 以上，卡得太紧会把
/// 正在下载的连接掐掉再重来，反而更慢），总预算 26s，失败就换 DNS 线路重试；
/// 正文另有 6s 逐块空闲超时，卡死的连接能早点腾出并发槽。
pub async fn fetch_image_bytes(url: &str) -> Result<(Option<String>, Vec<u8>), String> {
    fetch_bytes_budgeted(url, Duration::from_secs(26), Duration::from_secs(12), Some(IDLE_CHUNK_TIMEOUT))
        .await
        .map(|(_, ctype, bytes)| (ctype, bytes))
}

pub async fn fetch_bytes_with_url(url: &str) -> Result<(String, Option<String>, Vec<u8>), String> {
    // 分片 / 直链：连接与首字节按「设置 → 超时配置 → 连接超时」判死（默认 5s），
    // 正文只在「连续下载超时（默认 30s）没有新字节」时才判超时，慢但一直在出数据的连接可以读完。
    let connect = crate::download_prefs::connect_timeout();
    let idle = crate::download_prefs::idle_timeout();
    fetch_bytes_budgeted(url, crate::download_prefs::wall_deadline(), connect, Some(idle)).await
}

async fn fetch_bytes_budgeted(
    url: &str,
    total: Duration,
    per_attempt: Duration,
    idle: Option<Duration>,
) -> Result<(String, Option<String>, Vec<u8>), String> {
    let request = NEXT_REQUEST.fetch_add(1, Ordering::Relaxed);
    let resource = crate::playback_log::resource_id(url);
    let mut attempt = 0;
    let url = url.to_string();
    let target = url::Url::parse(&url).ok();
    let host = target
        .as_ref()
        .and_then(|target| target.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(
        MEDIA_DNS_ROUTES
            .lock()
            .ok()
            .is_some_and(|routes| routes.prefers_public(&host, Instant::now())),
    );
    // Keep total fetch+retry wall-clock strictly below Android wry's 30s custom-protocol channel timeout.
    let deadline = Instant::now() + total;
    with_retry(true, || {
        attempt += 1;
        let attempt = attempt;
        let resource = resource.clone();
        let url = url.clone();
        let host = &host;
        let target = &target;
        let public_dns = &public_dns;
        async move {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining < Duration::from_secs(2) {
                return Err("请求超时".to_string());
            }
            let attempt_timeout = remaining.min(per_attempt);
            let using_public_dns = public_dns.load(Ordering::Relaxed);
            let started = Instant::now();
            crate::playback_log::record(
                "network.begin",
                json!({"request": request, "resource": resource, "attempt": attempt}),
            );
            let mut status = None;
            let mut headers_ms = None;
            let result = async {
                let mut resp = crate::media_referer::get_with_fallback(
                    &url,
                    &resource,
                    attempt,
                    attempt_timeout,
                    deadline,
                    using_public_dns,
                )
                .await?;
                status = Some(resp.status().as_u16());
                headers_ms = Some(started.elapsed().as_millis() as u64);
                if !resp.status().is_success() {
                    return Err(format!("HTTP {}", resp.status()));
                }
                let final_url = resp.url().to_string();
                let ctype = resp
                    .headers()
                    .get(reqwest::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .map(|s| s.to_string());
                let cap = resp.content_length().and_then(|n| usize::try_from(n).ok()).map_or(0, |n| n.min(8 * 1024 * 1024));
                let mut bytes = Vec::with_capacity(cap);
                let body_budget = deadline.saturating_duration_since(Instant::now()).max(Duration::from_secs(2));
                tokio::time::timeout(body_budget, async {
                    // 逐块读超时：源站常见“给了响应头却把正文卡死”，一次等满整个预算会白占
                    // 一个并发槽十几秒。正文只要 6s 没有新字节就判死，立刻换线路重试。
                    loop {
                        let chunk = match idle {
                            Some(idle) => match tokio::time::timeout(idle, resp.chunk()).await {
                                Ok(Ok(Some(chunk))) => chunk,
                                Ok(Ok(None)) => break,
                                Ok(Err(e)) => return Err(err_text(&e)),
                                Err(_) => return Err("请求超时".to_string()),
                            },
                            None => match resp.chunk().await {
                                Ok(Some(chunk)) => chunk,
                                Ok(None) => break,
                                Err(e) => return Err(err_text(&e)),
                            },
                        };
                        crate::media_stats::record_rx(chunk.len() as u64);
                        bytes.extend_from_slice(&chunk);
                    }
                    Ok::<(), String>(())
                })
                .await
                .map_err(|_| "请求超时".to_string())??;
                Ok((final_url, ctype, bytes))
            }
            .await;
            if using_public_dns {
                if let Ok(mut routes) = MEDIA_DNS_ROUTES.lock() {
                    // 只有“响应够快”的公共 DNS 成功才值得设为优先线路。备用 DNS 解析出来的
                    // 边缘 IP 可能给得出响应头却把正文拖到十几秒，把这种慢成功也记住，后面每张
                    // 封面都会先在这条坏线路上白等一次超时——缩略图一屏就要几十秒。
                    if result.is_ok() && started.elapsed() < Duration::from_secs(3) {
                        routes.remember(host, Instant::now());
                    } else {
                        routes.forget(host);
                    }
                }
            }
            if let Err(error) = &result {
                if target.as_ref().is_some_and(|target| {
                    !super::client::proxy_active(target) && crate::media_dns::eligible(target, error)
                }) {
                    public_dns.store(!using_public_dns, Ordering::Relaxed);
                    crate::playback_log::record(
                        "network.dns_fallback",
                        json!({"resource": resource, "attempt": attempt, "public_dns": !using_public_dns, "error_kind": crate::playback_log::error_kind(error)}),
                    );
                }
            }
            crate::playback_log::record(
                "network.end",
                json!({"request": request, "resource": resource, "attempt": attempt, "public_dns": using_public_dns, "status": status, "headers_ms": headers_ms, "elapsed_ms": started.elapsed().as_millis() as u64, "bytes": result.as_ref().ok().map(|(_, _, bytes)| bytes.len()), "error_kind": result.as_ref().err().map(|e: &String| crate::playback_log::error_kind(e))}),
            );
            result
        }
    })
    .await
}
