//! HLS playlist fetch and rewrite.

use crate::net::fetch_bytes_with_url;
use once_cell::sync::Lazy;
use percent_encoding::{percent_decode_str, utf8_percent_encode, NON_ALPHANUMERIC};
use std::collections::HashMap;
use std::sync::{atomic::{AtomicU64, Ordering}, Arc, Mutex};

static PL_CACHE: Lazy<Mutex<crate::cache::LruCache<Arc<String>>>> =
    Lazy::new(|| Mutex::new(crate::cache::LruCache::new(PL_CACHE_MAX, PL_CACHE_MAX_BYTES)));
static PL_LOADING: Lazy<Mutex<super::segment::FlightMap<Arc<String>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static PL_CACHE_GENERATION: AtomicU64 = AtomicU64::new(0);
const PL_CACHE_MAX: usize = 60;
const PL_CACHE_MAX_BYTES: usize = 4 * 1024 * 1024;

/* ───────────────────────── HLS ───────────────────────── */

pub(super) fn enc(s: &str) -> String {
    utf8_percent_encode(s, NON_ALPHANUMERIC).to_string()
}

pub(super) fn dec(s: &str) -> String {
    percent_decode_str(s).decode_utf8_lossy().to_string()
}

fn absolutize(base: &str, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Ok(b) = url::Url::parse(base) {
        if let Ok(j) = b.join(target) {
            return j.to_string();
        }
    }
    target.to_string()
}

/// 属性列表中的引号内可含逗号，不能直接 split(',')。
fn hls_attributes(line: &str) -> Option<(&str, Vec<&str>)> {
    let (tag, rest) = line.split_once(':')?;
    let mut attributes = Vec::new();
    let mut quoted = false;
    let mut start = 0;
    for (i, ch) in rest.char_indices() {
        if ch == '"' {
            quoted = !quoted;
        }
        if ch == ',' && !quoted {
            attributes.push(&rest[start..i]);
            start = i + 1;
        }
    }
    attributes.push(&rest[start..]);
    Some((tag, attributes))
}

fn map_uri_attributes(line: &str, mut rewrite: impl FnMut(&str) -> String) -> String {
    let Some((tag, attributes)) = hls_attributes(line) else { return line.to_string(); };
    let mapped: Vec<String> = attributes.into_iter().map(|attribute| {
        if let Some((key, value)) = attribute.split_once('=') {
            if key.trim().to_ascii_uppercase().ends_with("URI") {
                if let Some(uri) = value.trim().strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
                    return format!("{}=\"{}\"", key.trim(), rewrite(uri));
                }
            }
        }
        attribute.to_string()
    }).collect();
    format!("{tag}:{}", mapped.join(","))
}

fn rewrite_uri_attr(line: &str, prefix: &str) -> String {
    map_uri_attributes(line, |uri| format!("{prefix}/seg?u={}", enc(uri)))
}

/// 取 m3u8 并把 key / 分片地址改写到本地协议。
pub async fn load_playlist(url: &str, prefix: &str, preheat: bool) -> Result<Arc<String>, String> {
    // 缓存 key 要带请求作用域与 prefix：同一份 m3u8 在不同 scheme 或配置代次下不混用
    let req_scope = crate::net::request_scope();
    let generation = PL_CACHE_GENERATION.load(Ordering::Acquire);
    let cache_key = format!("{}:{}:{generation}:{prefix}|{url}", u8::from(req_scope.strict), req_scope.generation);
    if let Some(hit) = super::lock(&PL_CACHE).get(&cache_key) { return Ok(hit); }
    let key = cache_key.clone();
    super::segment::coalesce(&PL_LOADING, cache_key, move || async move {
        if let Some(hit) = super::lock(&PL_CACHE).get(&key) { return Ok(hit); }
        let (final_url, _, bytes) = fetch_bytes_with_url(url).await?;
        let text = std::str::from_utf8(&bytes).map_err(|_| "播放列表不是 UTF-8 文本")?;
        if !text.trim_start_matches('\u{feff}').starts_with("#EXTM3U") { return Err("响应不是 HLS 播放列表".into()); }
        crate::media_prefetch::on_playlist(&final_url, text, preheat);
        let (body, skipped) = rewrite_playlist_report(&final_url, text, prefix);
        // 只在真正播放时提示；预热的播放列表不弹，避免播当前集时提示下一集。
        if !preheat {
            if let Some(info) = skipped {
                super::notify_ad_skipped(info);
            }
        }
        let arc = Arc::new(body);
        let mut cache = super::lock(&PL_CACHE);
        if PL_CACHE_GENERATION.load(Ordering::Acquire) == generation && crate::net::request_scope() == req_scope {
            cache.insert(key, arc.clone(), arc.len());
        }
        Ok(arc)
    }).await
}

pub(crate) fn rewrite_playlist(url: &str, text: &str, prefix: &str) -> String {
    rewrite_playlist_report(url, text, prefix).0
}

/// 改写的本体，顺带带回「摘掉了多少广告段」，供界面提示。
pub(crate) fn rewrite_playlist_report(url: &str, text: &str, prefix: &str) -> (String, Option<crate::adskip::AdSkip>) {
    // 广告跳过：短剧源站常把「别的域名 / 别的目录」的短分片插在正片里，先摘掉再改写地址。
    let trimmed = text.trim_start_matches('\u{feff}');
    let filtered = if crate::download_prefs::ad_skip() {
        crate::adskip::filter_media_playlist_with_report(url, trimmed)
    } else {
        None
    };
    let (text, skipped): (&str, Option<crate::adskip::AdSkip>) = match filtered.as_ref() {
        Some((body, info)) => (body.as_str(), Some(*info)),
        None => (trimmed, None),
    };
    let mut out = String::with_capacity(text.len() + 512);
    for raw in text.lines() {
        let line = raw.trim_end();
        if line.is_empty() {
            out.push('\n');
            continue;
        }
        if line.starts_with('#') {
            // 禁用可派生 URL 的内容引导；DATERANGE 保留时间线/SCTE-35 元数据。
            if line.starts_with("#EXT-X-CONTENT-STEERING:") {
                continue;
            }
            if line.starts_with("#EXT-X-DATERANGE:") {
                if let Some((tag, attributes)) = hls_attributes(line) {
                    let safe: Vec<&str> = attributes
                        .into_iter()
                        .filter(|attribute| {
                            let key = attribute
                                .split('=')
                                .next()
                                .unwrap_or("")
                                .trim()
                                .to_ascii_uppercase();
                            !key.contains("URI") && key != "X-ASSET-LIST"
                        })
                        .collect();
                    out.push_str(&format!("{tag}:{}\n", safe.join(",")));
                }
                continue;
            }
            if line.to_ascii_uppercase().contains("URI") && line.contains('"') {
                // KEY/MAP/MEDIA/SESSION-KEY/PART/PRELOAD-HINT 等 URI 都必须经过目标检查。
                let absolute = absolutize_uri_in_attr(url, line);
                out.push_str(&rewrite_uri_attr(&absolute, prefix));
            } else {
                out.push_str(line);
            }
        } else {
            let absolute = absolutize(url, line);
            out.push_str(&format!("{prefix}/seg?u={}", enc(&absolute)));
        }
        out.push('\n');
    }

    (out, skipped)
}

fn absolutize_uri_in_attr(base: &str, line: &str) -> String {
    map_uri_attributes(line, |uri| absolutize(base, uri))
}

pub(super) fn clear_cache() {
    PL_CACHE_GENERATION.fetch_add(1, Ordering::AcqRel);
    if let Ok(mut g) = PL_CACHE.lock() { g.clear(); }
}

pub(super) fn stats() -> (usize, usize, usize) {
    PL_CACHE.lock().map(|g| g.stats()).unwrap_or((0, 0, PL_CACHE_MAX_BYTES))
}

pub(super) fn set_limits(items: Option<usize>, bytes: Option<usize>) {
    if let Ok(mut g) = PL_CACHE.lock() { g.set_limits(items, bytes); }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::media::LOCAL_ORIGIN;

    #[test]
    fn dateranges_keep_timing_and_scte_metadata_but_drop_external_resources() {
        let line = "#EXTM3U\n#EXT-X-DATERANGE:ID=\"event\",START-DATE=\"2026-11-07T00:00:00Z\",DURATION=4,SCTE35-OUT=0xFC,X-TEXT=\"a,b\",X-ASSET-URI=\"https://evil.example/ad\",X-ASSET-LIST=\"https://evil.example/list.json\"\n";
        let out = rewrite_playlist("https://cdn.example/master.m3u8", line, LOCAL_ORIGIN);
        assert!(out.contains("DURATION=4,SCTE35-OUT=0xFC,X-TEXT=\"a,b\""));
        assert!(out.contains("START-DATE="));
        assert!(!out.contains("evil.example") && !out.contains("X-ASSET"));
    }

    #[test]
    fn every_uri_attribute_is_rewritten_without_splitting_quoted_commas() {
        let line = "#EXT-X-MEDIA:NAME=\"audio,main\",URI=\"first.m3u8\",URI=\"second.m3u8\"";
        let absolute = absolutize_uri_in_attr("https://cdn.example/master.m3u8", line);
        let rewritten = rewrite_uri_attr(&absolute, LOCAL_ORIGIN);
        assert_eq!(
            rewritten.matches(&format!("{LOCAL_ORIGIN}/seg?u=")).count(),
            2
        );
        assert!(rewritten.contains("NAME=\"audio,main\""));
        assert!(!rewritten.contains("URI=\"https://"));
    }

    /// 离线回归：不再依赖带 auth_key 时效的真实上游地址（旧地址已过期，会 403）。
    /// 与真实播放列表同构：带签名的分片地址 + 加密 KEY + 相对路径分片。
    #[test]
    fn playlist_rewrite_works() {
        let base = "https://cdn.example/videos5/abc/abc.m3u8?auth_key=9999999999-0-0-deadbeef&v=3&via=test";
        let text = "#EXTM3U\n#EXT-X-KEY:METHOD=AES-128,URI=\"key.bin?auth_key=9999999999-0-0-deadbeef\"\n#EXTINF:4,\nseg-1.ts?auth_key=9999999999-0-0-deadbeef\n";
        let body = rewrite_playlist(base, text, LOCAL_ORIGIN);

        assert!(body.contains("#EXTM3U"), "not a playlist: {body}");
        assert!(
            body.contains(&format!("{LOCAL_ORIGIN}/seg?u=")),
            "segments not rewritten: {body}"
        );
        // 分片必须绝对化到源站，并保留签名查询串。
        assert!(
            body.contains("https%3A%2F%2Fcdn%2Eexample%2Fvideos5%2Fabc%2Fseg%2D1%2Ets%3Fauth%5Fkey%3D"),
            "segment not absolutized with query: {body}"
        );
        // 加密 KEY 也要走本地代理，否则 hls.js 会直接打源站被 CORS 拦住。
        assert!(
            body.contains("URI=\"") && body.contains("%2Fkey%2Ebin%3Fauth%5Fkey%3D"),
            "key uri not rewritten: {body}"
        );
        assert!(!body.contains("URI=\"key.bin"), "key uri left relative");
    }
}
