//! Direct-media byte-range passthrough for `/seg` requests.
//!
//! HLS segments and small assets stay in `KEY_CACHE` / `SEG_CACHE`. When an
//! uncached non-playlist resource is requested with a single HTTP `Range`
//! header (such as direct MP4 playback), this module forwards a bounded byte
//! window upstream using the same strict target checks, DNS pinning, manual
//! redirects and DoH fallback as `net::edge`, returning `206 Partial Content`
//! without buffering the entire media file into memory.

use crate::media::{
    apply_byte_range, is_cached_segment, load_segment, load_segment_raw, proxy_err_status, respond,
    rewrite_playlist, segment_response, PROXIED_MEDIA_CACHE_CONTROL,
};
use crate::net::{
    base, client_for_dns, err_text, heal_client, mark_public_dns, prefers_public_dns,
};
use crate::network_policy;
use serde_json::json;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::http::{HeaderValue, Response, StatusCode};

/// Zero-copy response body wrapper so loopback HTTP servers (`linux_http`,
/// `ios_media_http`) can stream directly from cached `Arc<Vec<u8>>` / `Arc<String>`
/// without cloning 1–4 MiB buffers, while custom URI protocols slice only the
/// requested byte range when converting to `Vec<u8>`.
pub(crate) enum MediaBody {
    Owned(Vec<u8>),
    Shared {
        data: Arc<Vec<u8>>,
        start: usize,
        end: usize,
    },
    SharedStr(Arc<String>),
}

impl MediaBody {
    pub(crate) fn shared(data: Arc<Vec<u8>>) -> Self {
        let end = data.len();
        Self::Shared { data, start: 0, end }
    }

    pub(crate) fn shared_slice(data: Arc<Vec<u8>>, start: usize, end: usize) -> Self {
        let end = end.min(data.len());
        let start = start.min(end);
        Self::Shared { data, start, end }
    }

    pub(crate) fn as_slice(&self) -> &[u8] {
        match self {
            Self::Owned(v) => v.as_slice(),
            Self::Shared { data, start, end } => &data[*start..*end],
            Self::SharedStr(s) => s.as_bytes(),
        }
    }

    pub(crate) fn len(&self) -> usize {
        self.as_slice().len()
    }

    pub(crate) fn into_vec(self) -> Vec<u8> {
        match self {
            Self::Owned(v) => v,
            Self::Shared { data, start, end } => {
                if start == 0 && end == data.len() {
                    Arc::try_unwrap(data).unwrap_or_else(|arc| arc.as_ref().clone())
                } else {
                    data[start..end].to_vec()
                }
            }
            Self::SharedStr(s) => s.as_bytes().to_vec(),
        }
    }
}

pub(crate) fn respond_body(
    status: u16,
    ctype: &str,
    body: MediaBody,
    cache: &str,
) -> Response<MediaBody> {
    let len = body.len().to_string();
    let mut builder = Response::builder()
        .status(StatusCode::from_u16(status).unwrap_or(StatusCode::OK))
        .header("Content-Type", ctype)
        .header(
            "Access-Control-Expose-Headers",
            "Content-Length, Content-Type, Accept-Ranges, Content-Range",
        )
        .header("X-Content-Type-Options", "nosniff")
        .header("Cache-Control", cache);
    if status != 204 {
        builder = builder.header("Content-Length", len);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(MediaBody::Owned(Vec::new())))
}

enum CachedRange {
    Full,
    Partial(usize, usize),
    Unsatisfiable,
}

fn parse_cached_byte_range(range: Option<&str>, len: usize) -> CachedRange {
    let Some((first, last)) = range
        .and_then(|v| v.trim().strip_prefix("bytes="))
        .and_then(|v| v.split_once('-'))
    else {
        return CachedRange::Full;
    };
    let number = |s: &str| -> Option<usize> {
        if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
            None
        } else {
            s.parse().ok()
        }
    };
    let bounds = if first.is_empty() {
        let Some(suffix) = number(last) else {
            return CachedRange::Full;
        };
        (suffix > 0 && len > 0).then(|| (len.saturating_sub(suffix), len - 1))
    } else {
        let Some(start) = number(first) else {
            return CachedRange::Full;
        };
        let end = if last.is_empty() {
            len.saturating_sub(1)
        } else {
            let Some(end) = number(last) else {
                return CachedRange::Full;
            };
            if end < start {
                return CachedRange::Full;
            }
            end
        };
        (start < len).then(|| (start, end.min(len - 1)))
    };
    match bounds {
        Some((start, end)) => CachedRange::Partial(start, end),
        None => CachedRange::Unsatisfiable,
    }
}

/// Serve a cached `Arc<Vec<u8>>` with zero-copy Range slicing.
pub(crate) fn serve_cached_body(
    ctype: &str,
    bytes: Arc<Vec<u8>>,
    range: Option<&str>,
    cache: &str,
) -> Response<MediaBody> {
    let len = bytes.len();
    match parse_cached_byte_range(range, len) {
        CachedRange::Full => {
            let mut resp = respond_body(200, ctype, MediaBody::shared(bytes), cache);
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            resp
        }
        CachedRange::Partial(start, end) => {
            let mut resp = respond_body(
                206,
                ctype,
                MediaBody::shared_slice(bytes, start, end + 1),
                cache,
            );
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            if let Ok(value) = HeaderValue::from_str(&format!("bytes {start}-{end}/{len}")) {
                resp.headers_mut().insert("Content-Range", value);
            }
            resp
        }
        CachedRange::Unsatisfiable => {
            let mut resp = respond_body(416, ctype, MediaBody::Owned(Vec::new()), "no-store");
            resp.headers_mut()
                .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
            if let Ok(value) = HeaderValue::from_str(&format!("bytes */{len}")) {
                resp.headers_mut().insert("Content-Range", value);
            }
            resp
        }
    }
}

/// Maximum byte window requested per upstream `Range` call (2 MiB).
const MAX_RANGE_CHUNK_BYTES: usize = 2 * 1024 * 1024;
/// Extra safety margin above `MAX_RANGE_CHUNK_BYTES` when reading a 206 body.
const MAX_RANGE_RESPONSE_BYTES: usize = MAX_RANGE_CHUNK_BYTES + 64 * 1024;
/// Ceiling when an upstream ignores `Range` and replies with a full `200 OK`.
const MAX_FULL_FALLBACK_BYTES: usize = 64 * 1024 * 1024;
/// 连接 + 首字节的上限：5 秒内连不上就换线路重试。
const CONNECT_TIMEOUT_SECS: u64 = 5;
/// 正文逐块空闲上限：连续 30 秒没有新字节才判超时。
const IDLE_BODY_TIMEOUT_SECS: u64 = 30;
/// 总预算：给「首字节 5s + 正文两次 30s 空闲」留出重试空间。
const WALL_DEADLINE_SECS: u64 = 60;

#[derive(Clone, Debug, Eq, PartialEq)]
struct UpstreamRange {
    header: String,
    starts_at_zero: bool,
}

enum RangeOutcome {
    Partial {
        ctype: Option<String>,
        content_range: String,
        bytes: Vec<u8>,
    },
    Unsatisfiable {
        content_range: String,
    },
    FullBody {
        ctype: Option<String>,
        bytes: Vec<u8>,
    },
    FallbackToSegment,
}

enum RangeError {
    Retryable(String),
    Fatal(String),
}

impl RangeError {
    fn text(&self) -> &str {
        match self {
            Self::Retryable(msg) | Self::Fatal(msg) => msg,
        }
    }
}

fn looks_like_playlist_url(url: &str) -> bool {
    let path = url::Url::parse(url)
        .map(|u| u.path().to_ascii_lowercase())
        .unwrap_or_else(|_| url.split('?').next().unwrap_or(url).to_ascii_lowercase());
    path.ends_with(".m3u8") || path.ends_with(".m3u")
}

fn looks_like_playlist_prefix(bytes: &[u8]) -> bool {
    const PLAIN: &[u8] = b"#EXTM3U";
    const BOM: &[u8] = b"\xef\xbb\xbf#EXTM3U";
    if bytes.is_empty() {
        return false;
    }
    if bytes.starts_with(PLAIN) || bytes.starts_with(BOM) {
        return true;
    }
    bytes.len() < BOM.len() && (PLAIN.starts_with(bytes) || BOM.starts_with(bytes))
}

fn is_playlist_mime(ctype: Option<&str>) -> bool {
    ctype.is_some_and(|v| v.to_ascii_lowercase().contains("mpegurl"))
}

fn infer_mime(url: &str, ctype: Option<&str>) -> String {
    if let Some(value) = ctype.map(str::trim).filter(|s| !s.is_empty()) {
        return value.to_string();
    }
    let path = url.split('?').next().unwrap_or(url).to_ascii_lowercase();
    if path.ends_with(".ts") {
        "video/mp2t".into()
    } else if path.ends_with(".m4s") || path.ends_with(".mp4") || path.ends_with(".m4v") {
        "video/mp4".into()
    } else if path.ends_with(".webm") {
        "video/webm".into()
    } else if path.ends_with(".mov") {
        "video/quicktime".into()
    } else if path.ends_with(".ogv") {
        "video/ogg".into()
    } else {
        "application/octet-stream".into()
    }
}

fn parse_u64_digits(s: &str) -> Option<u64> {
    if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
        None
    } else {
        s.parse().ok()
    }
}

fn parse_and_clamp_range(raw: &str) -> Option<UpstreamRange> {
    let spec = raw.trim().strip_prefix("bytes=")?;
    if spec.contains(',') {
        return None;
    }
    let (first, last) = spec.split_once('-')?;
    let max_window = MAX_RANGE_CHUNK_BYTES as u64;
    if first.is_empty() {
        let suffix = parse_u64_digits(last)?;
        if suffix == 0 || suffix > max_window {
            return None;
        }
        return Some(UpstreamRange {
            header: format!("bytes=-{suffix}"),
            starts_at_zero: false,
        });
    }
    let start = parse_u64_digits(first)?;
    let max_end = start.saturating_add(max_window - 1);
    let end = if last.is_empty() {
        max_end
    } else {
        let requested = parse_u64_digits(last)?;
        if requested < start {
            return None;
        }
        requested.min(max_end)
    };
    Some(UpstreamRange {
        header: format!("bytes={start}-{end}"),
        starts_at_zero: start == 0,
    })
}

fn parse_content_range_len(header: &str) -> Option<u64> {
    let trimmed = header.trim();
    if !trimmed.is_ascii() || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f) {
        return None;
    }
    trimmed.get(..6).filter(|p| p.eq_ignore_ascii_case("bytes "))?;
    let body = trimmed[6..].trim();
    let (span, total) = body.split_once('/')?;
    let (first_s, last_s) = span.split_once('-')?;
    let first = parse_u64_digits(first_s)?;
    let last = parse_u64_digits(last_s)?;
    if last < first {
        return None;
    }
    if total != "*" {
        let complete = parse_u64_digits(total)?;
        if last >= complete {
            return None;
        }
    }
    last.checked_sub(first)?.checked_add(1)
}

fn sanitize_unsatisfiable_range(header: Option<&str>) -> String {
    if let Some(raw) = header {
        let trimmed = raw.trim();
        if trimmed.get(..6).is_some_and(|p| p.eq_ignore_ascii_case("bytes ")) {
            let rest = trimmed[6..].trim();
            if let Some(total) = rest.strip_prefix("*/").and_then(parse_u64_digits) {
                return format!("bytes */{total}");
            }
        }
    }
    "bytes */0".into()
}

fn is_retryable_status(status: u16) -> bool {
    matches!(status, 408 | 425 | 429 | 500..=599)
}

fn is_retryable_error(error: &str) -> bool {
    !matches!(
        crate::playback_log::error_kind(error),
        "https_downgrade_denied"
            | "private_address_denied"
            | "target_policy_denied"
            | "redirect_error"
    )
}

async fn send_range_attempt(
    raw: &str,
    range_header: &str,
    referer: Option<&str>,
    public_dns: bool,
    timeout: Duration,
) -> Result<reqwest::Response, RangeError> {
    let inner = tokio::time::timeout(timeout, async {
        let mut next = network_policy::parse_target(raw).map_err(RangeError::Fatal)?;
        for hop in 0..=5 {
            let (target, http) = client_for_dns(next.as_str(), public_dns)
                .await
                .map_err(|e| {
                    if is_retryable_error(&e) {
                        RangeError::Retryable(e)
                    } else {
                        RangeError::Fatal(e)
                    }
                })?;
            let mut request = http
                .get(target.clone())
                .timeout(Duration::from_secs(WALL_DEADLINE_SECS))
                .header(reqwest::header::RANGE, range_header)
                .header(reqwest::header::ACCEPT_ENCODING, "identity");
            if let Some(value) = referer {
                request = request.header(reqwest::header::REFERER, value);
            }
            let response = request.send().await.map_err(|e| {
                let text = err_text(&e);
                if is_retryable_error(&text) {
                    RangeError::Retryable(text)
                } else {
                    RangeError::Fatal(text)
                }
            })?;
            if !matches!(response.status().as_u16(), 301 | 302 | 303 | 307 | 308) {
                return Ok(response);
            }
            if hop == 5 {
                return Err(RangeError::Fatal("重定向次数超过限制".into()));
            }
            let location = response
                .headers()
                .get(reqwest::header::LOCATION)
                .and_then(|h| h.to_str().ok())
                .ok_or_else(|| RangeError::Fatal("重定向缺少有效 Location".into()))?;
            next = network_policy::redirect_target(&target, location).map_err(RangeError::Fatal)?;
        }
        Err(RangeError::Fatal("重定向次数超过限制".into()))
    })
    .await;
    match inner {
        Ok(result) => result,
        Err(_) => Err(RangeError::Retryable("请求超时".into())),
    }
}

async fn fetch_range_once(
    url: &str,
    req_range: &UpstreamRange,
    attempt: u32,
    public_dns: bool,
    deadline: Instant,
) -> Result<RangeOutcome, RangeError> {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining < Duration::from_secs(2) {
        return Err(RangeError::Retryable("请求超时".into()));
    }
    let attempt_timeout = remaining.min(Duration::from_secs(CONNECT_TIMEOUT_SECS));
    let base_origin = base();
    let initial_target = url::Url::parse(url).ok();
    let referer = crate::media_referer::initial_referer(&base_origin, initial_target.as_ref());
    let mut resp = send_range_attempt(
        url,
        &req_range.header,
        referer.as_deref(),
        public_dns,
        attempt_timeout,
    )
    .await?;
    if crate::media_referer::can_retry_without_referer(
        &base_origin,
        Some(resp.url()),
        referer.is_some(),
        resp.status().as_u16(),
    ) {
        if crate::playback_log::enabled() {
            crate::playback_log::record(
                "network.referer_fallback",
                json!({"resource": crate::playback_log::resource_id(url), "attempt": attempt}),
            );
        }
        let retry_remaining = deadline.saturating_duration_since(Instant::now());
        if retry_remaining >= Duration::from_secs(2) {
            let retry_timeout = retry_remaining.min(Duration::from_secs(CONNECT_TIMEOUT_SECS));
            let retry_resp =
                send_range_attempt(url, &req_range.header, None, public_dns, retry_timeout).await?;
            if retry_resp.status().is_success() {
                crate::media_referer::remember_no_referer(&base_origin, initial_target.as_ref());
                crate::media_referer::remember_no_referer(&base_origin, Some(retry_resp.url()));
            }
            resp = retry_resp;
        }
    } else if referer.is_none() && resp.status().as_u16() == 403 {
        crate::media_referer::forget_no_referer(&base_origin, initial_target.as_ref());
        crate::media_referer::forget_no_referer(&base_origin, Some(resp.url()));
    }
    let status = resp.status().as_u16();
    let ctype = resp
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);

    if status == 416 {
        let cr = sanitize_unsatisfiable_range(
            resp.headers()
                .get(reqwest::header::CONTENT_RANGE)
                .and_then(|v| v.to_str().ok()),
        );
        return Ok(RangeOutcome::Unsatisfiable { content_range: cr });
    }

    if status == 206 {
        if is_playlist_mime(ctype.as_deref()) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        let Some(content_range) = resp
            .headers()
            .get(reqwest::header::CONTENT_RANGE)
            .and_then(|v| v.to_str().ok())
            .map(|s| s.trim().to_string())
        else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        let Some(expected_len) = parse_content_range_len(&content_range) else {
            return Ok(RangeOutcome::FallbackToSegment);
        };
        if expected_len > MAX_RANGE_RESPONSE_BYTES as u64 {
            return Err(RangeError::Fatal("上游分片响应超出安全上限".into()));
        }
        let mut bytes = Vec::with_capacity((expected_len as usize).min(MAX_RANGE_CHUNK_BYTES));
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = tokio::time::timeout(
                Duration::from_secs(IDLE_BODY_TIMEOUT_SECS),
                resp.chunk(),
            )
            .await
            .map_err(|_| RangeError::Retryable("请求超时".into()))?
            .map_err(|e| RangeError::Retryable(err_text(&e)))?
            {
                if bytes.len() + chunk.len() > MAX_RANGE_RESPONSE_BYTES {
                    return Err(RangeError::Fatal("上游分片响应超出安全上限".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("请求超时".into()))??;

        if bytes.len() as u64 != expected_len {
            return Err(RangeError::Retryable("分片响应不完整".into()));
        }
        if req_range.starts_at_zero && looks_like_playlist_prefix(&bytes) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        return Ok(RangeOutcome::Partial {
            ctype,
            content_range,
            bytes,
        });
    }

    if status == 200 {
        if is_playlist_mime(ctype.as_deref()) {
            return Ok(RangeOutcome::FallbackToSegment);
        }
        if resp
            .content_length()
            .is_some_and(|n| n > MAX_FULL_FALLBACK_BYTES as u64)
        {
            return Err(RangeError::Fatal("媒体文件过大且上游不支持 Range 分段读取".into()));
        }
        let cap = resp
            .content_length()
            .and_then(|n| usize::try_from(n).ok())
            .map_or(0, |n| n.min(4 * 1024 * 1024));
        let mut bytes = Vec::with_capacity(cap);
        let body_budget = deadline
            .saturating_duration_since(Instant::now())
            .max(Duration::from_secs(2));
        tokio::time::timeout(body_budget, async {
            while let Some(chunk) = tokio::time::timeout(
                Duration::from_secs(IDLE_BODY_TIMEOUT_SECS),
                resp.chunk(),
            )
            .await
            .map_err(|_| RangeError::Retryable("请求超时".into()))?
            .map_err(|e| RangeError::Retryable(err_text(&e)))?
            {
                if bytes.len() + chunk.len() > MAX_FULL_FALLBACK_BYTES {
                    return Err(RangeError::Fatal("媒体文件过大且上游不支持 Range 分段读取".into()));
                }
                crate::media_stats::record_rx(chunk.len() as u64);
                bytes.extend_from_slice(&chunk);
            }
            Ok::<(), RangeError>(())
        })
        .await
        .map_err(|_| RangeError::Retryable("请求超时".into()))??;
        return Ok(RangeOutcome::FullBody { ctype, bytes });
    }

    let msg = format!("HTTP {}", resp.status());
    if is_retryable_status(status) {
        Err(RangeError::Retryable(msg))
    } else {
        Err(RangeError::Fatal(msg))
    }
}

fn build_partial_response(mime: &str, content_range: &str, bytes: Vec<u8>) -> Response<Vec<u8>> {
    let mut resp = respond(206, mime, bytes, PROXIED_MEDIA_CACHE_CONTROL);
    resp.headers_mut()
        .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert("Content-Range", value);
    }
    resp
}

fn build_unsatisfiable_response(content_range: &str) -> Response<Vec<u8>> {
    let mut resp = respond(416, "text/plain", Vec::new(), "no-store");
    resp.headers_mut()
        .insert("Accept-Ranges", HeaderValue::from_static("bytes"));
    if let Ok(value) = HeaderValue::from_str(content_range) {
        resp.headers_mut().insert("Content-Range", value);
    }
    resp
}

async fn try_range(url: &str, range: Option<&str>, origin: &str) -> Option<Response<Vec<u8>>> {
    let raw_range = range?;
    if is_cached_segment(url) || looks_like_playlist_url(url) {
        return None;
    }
    let req_range = parse_and_clamp_range(raw_range)?;
    crate::media_prefetch::on_segment_access(url);

    let parsed = url::Url::parse(url).ok();
    let host = parsed
        .as_ref()
        .and_then(|u| u.host_str())
        .unwrap_or("")
        .to_string();
    let public_dns = AtomicBool::new(prefers_public_dns(&host));
    let deadline = Instant::now() + Duration::from_secs(WALL_DEADLINE_SECS);

    let mut last_err = String::from("network error");
    for attempt in 0u32..3 {
        let using_public_dns = public_dns.load(Ordering::Relaxed);
        match fetch_range_once(
            url,
            &req_range,
            attempt + 1,
            using_public_dns,
            deadline,
        )
        .await
        {
            Ok(outcome) => {
                if using_public_dns {
                    mark_public_dns(&host, true);
                }
                return match outcome {
                    RangeOutcome::Partial {
                        ctype,
                        content_range,
                        bytes,
                    } => {
                        let mime = infer_mime(url, ctype.as_deref());
                        Some(build_partial_response(&mime, &content_range, bytes))
                    }
                    RangeOutcome::Unsatisfiable { content_range } => {
                        Some(build_unsatisfiable_response(&content_range))
                    }
                    RangeOutcome::FullBody { ctype, bytes } => {
                        let mime = infer_mime(url, ctype.as_deref());
                        Some(apply_byte_range(
                            segment_response(url, Some(&mime), bytes, origin),
                            range,
                        ))
                    }
                    RangeOutcome::FallbackToSegment => None,
                };
            }
            Err(err) => {
                let text = err.text().to_string();
                if using_public_dns {
                    mark_public_dns(&host, false);
                } else if parsed
                    .as_ref()
                    .is_some_and(|t| crate::media_dns::eligible(t, &text))
                {
                    public_dns.store(true, Ordering::Relaxed);
                }
                if crate::playback_log::enabled() {
                    crate::playback_log::record(
                        "media_range.attempt_failed",
                        json!({
                            "resource": crate::playback_log::resource_id(url),
                            "attempt": attempt + 1,
                            "error_kind": crate::playback_log::error_kind(&text),
                        }),
                    );
                }
                last_err = text;
                if matches!(err, RangeError::Fatal(_)) {
                    break;
                }
                heal_client(&last_err);
                if attempt + 1 < 3 {
                    tokio::time::sleep(Duration::from_millis(350 * (attempt as u64 + 1))).await;
                }
            }
        }
    }

    Some(respond(
        proxy_err_status(&last_err),
        "text/plain",
        last_err.into_bytes(),
        "no-store",
    ))
}

/// Unified `/seg` dispatcher: serves bounded upstream byte ranges for uncached
/// direct media, or falls back to the cached HLS segment/sub-playlist pipeline.
/// When `preheat` is true, warms the Rust cache without bumping `media_prefetch::EPOCH`,
/// returning `204 No Content` for binary segments to avoid copying 1–4 MiB over IPC,
/// while still returning rewritten `200 OK` text for nested variant playlists.
pub(crate) async fn serve_segment(
    url: &str,
    range: Option<&str>,
    origin: &str,
    preheat: bool,
) -> Response<MediaBody> {
    if !preheat {
        if let Some(resp) = try_range(url, range, origin).await {
            return resp.map(MediaBody::Owned);
        }
    }
    let loaded = if preheat {
        load_segment_raw(url).await
    } else {
        load_segment(url).await
    };
    match loaded {
        Ok((ctype, bytes)) => {
            let is_playlist = is_playlist_mime(ctype.as_deref())
                || bytes.starts_with(b"#EXTM3U")
                || bytes.starts_with(b"\xef\xbb\xbf#EXTM3U");
            if is_playlist {
                return match std::str::from_utf8(&bytes) {
                    Ok(text) => {
                        crate::media_prefetch::on_playlist(url, text, preheat);
                        respond_body(
                            200,
                            "application/vnd.apple.mpegurl",
                            MediaBody::Owned(rewrite_playlist(url, text, origin).into_bytes()),
                            PROXIED_MEDIA_CACHE_CONTROL,
                        )
                    }
                    Err(_) => respond_body(
                        502,
                        "text/plain",
                        MediaBody::Owned(b"invalid playlist encoding".to_vec()),
                        "no-store",
                    ),
                };
            }
            if preheat {
                return respond_body(
                    204,
                    "application/octet-stream",
                    MediaBody::Owned(Vec::new()),
                    "no-store",
                );
            }
            serve_cached_body(
                ctype.as_deref().unwrap_or("application/octet-stream"),
                bytes,
                range,
                PROXIED_MEDIA_CACHE_CONTROL,
            )
        }
        Err(e) => respond_body(
            proxy_err_status(&e),
            "text/plain",
            MediaBody::Owned(e.into_bytes()),
            "no-store",
        ),
    }
}
