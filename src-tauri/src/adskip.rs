//! 广告分片识别。
//!
//! 短剧源站经常在正片里插一段广告，两种形态都见过：
//! 1. 分片来自**另一个域名**，而且**单段时长很短**（0.5–2 秒）；
//! 2. 域名不变，但分片换到了**另一个目录**（例如正片在 `/videos/…/`，插播在
//!    `/stream/…/`），整块只有十几秒。
//!
//! 判据是「分片所属的 主机+目录 与主链不同」，再用**时长占比**确认：插播块加起来
//! 必须远短于正片（不超过整条流的 1/3），才当广告摘掉——正片比广告长得多，这个
//! 对比比数分片个数可靠得多，也不怕广告被切成很多小段。
//!
//! 同一份判定同时用于：
//! * 播放：`media::hls::rewrite_playlist` 里把广告分片从播放列表里摘掉；
//! * 下载：`local_download` 解析分片时跳过这些段。
//!
//! 宁可漏判也不能误杀：主链必须占多数、被标记的比例不超过 40%、且剩余至少 3 段时才生效。

use std::collections::HashMap;

/// 单段时长不超过这个值才算「短」。
pub const MAX_AD_SECS: f64 = 3.0;
/// 分片太少时不做判断，避免把整条流判成广告。
pub const MIN_SEGMENTS: usize = 4;
/// 被标为广告的比例上限，超过就认为判断不可靠，整条照旧。
pub const MAX_AD_RATIO: f64 = 0.4;
/// 广告块时长占整条流的上限：广告远比正片短才成立（0.3 已等价于「不到正片一半」）。
pub const MAX_AD_SHARE: f64 = 0.3;
/// 广告块时长的绝对上限（秒），只作兜底，防止把一整条短片全判成广告。
pub const MAX_AD_RUN_SECS: f64 = 600.0;
/// 分片时长信息全缺失时，退回按段数估计广告块的上限。
pub const MAX_AD_RUN_SEGS: usize = 12;

/// 一次跳过命中的量，给界面提示用。
#[derive(Debug, Clone, Copy, Default)]
pub struct AdSkip {
    pub segments: usize,
    pub seconds: f64,
}

/// 分片的「系列」：主机 + 前两级目录，用来识别整块换目录的插播。
fn series_of(url: &str) -> String {
    let Ok(parsed) = url::Url::parse(url) else {
        return String::new();
    };
    let host = parsed.host_str().map(|value| value.to_ascii_lowercase()).unwrap_or_default();
    if host.is_empty() {
        return String::new();
    }
    let mut parts: Vec<&str> = parsed
        .path_segments()
        .map(|segments| segments.filter(|segment| !segment.is_empty()).collect())
        .unwrap_or_default();
    // 最后一段是文件名，不算目录。
    if !parts.is_empty() {
        parts.pop();
    }
    parts.truncate(3);
    format!("{host}/{}", parts.join("/"))
}

/// 给每个分片打「是不是广告」的标记；`entries` 是 (时长秒, 绝对地址)。
pub fn ad_flags(entries: &[(f64, String)]) -> Vec<bool> {
    let total = entries.len();
    let mut flags = vec![false; total];
    if total < MIN_SEGMENTS {
        return flags;
    }
    let series: Vec<String> = entries.iter().map(|(_, url)| series_of(url)).collect();
    let mut counts: HashMap<&str, usize> = HashMap::new();
    for key in &series {
        if !key.is_empty() {
            *counts.entry(key.as_str()).or_default() += 1;
        }
    }
    let Some((dominant, dominant_count)) = counts
        .iter()
        .max_by_key(|(_, count)| **count)
        .map(|(key, count)| ((*key).to_string(), *count))
    else {
        return flags;
    };
    // 主链只占少数（多 CDN 混排）时不做判断。
    if dominant_count * 2 < total {
        return flags;
    }
    let differs: Vec<bool> = (0..total)
        .map(|index| !series[index].is_empty() && series[index] != dominant)
        .collect();
    // 时长信息缺失（没有 EXTINF）时用已知时长的均值估一段，全都缺失则整条按段数判断。
    let known: Vec<f64> = entries.iter().map(|(seconds, _)| *seconds).filter(|seconds| *seconds > 0.0).collect();
    let average = if known.is_empty() { 0.0 } else { known.iter().sum::<f64>() / known.len() as f64 };
    let duration_at = |index: usize| -> f64 {
        let seconds = entries[index].0;
        if seconds > 0.0 { seconds } else { average }
    };
    let total_secs: f64 = (0..total).map(duration_at).sum();
    // 逐个「换系列」的连续块判断：只有这块加起来远短于正片才当广告。
    let mut start = 0usize;
    while start < total {
        if !differs[start] {
            start += 1;
            continue;
        }
        let mut end = start;
        let mut seconds = 0.0;
        while end < total && differs[end] {
            seconds += duration_at(end);
            end += 1;
        }
        let length = end - start;
        let accepted = if total_secs <= 0.0 {
            // 完全拿不到时长，退回段数判断。
            length <= MAX_AD_RUN_SEGS
        } else if length == 1 {
            // 单独一段换域名：本来就要短，而且不能占太多时长（长片里的单段 CDN 漂移不算广告）。
            let duration = entries[start].0;
            let short = duration <= 0.0 || duration <= MAX_AD_SECS;
            short && seconds <= total_secs * MAX_AD_SHARE
        } else {
            seconds <= total_secs * MAX_AD_SHARE && seconds <= MAX_AD_RUN_SECS
        };
        if accepted {
            for flag in flags.iter_mut().take(end).skip(start) {
                *flag = true;
            }
        }
        start = end;
    }
    let marked = flags.iter().filter(|flag| **flag).count();
    let marked_secs: f64 = (0..total).filter(|index| flags[*index]).map(duration_at).sum();
    let too_much = if total_secs > 0.0 {
        marked_secs > total_secs * MAX_AD_RATIO
    } else {
        marked > (total as f64 * MAX_AD_RATIO) as usize
    };
    if marked == 0 || too_much || total - marked < 3 {
        return vec![false; total];
    }
    flags
}

/// 被标记的分片数与总时长，用于「已为您智能跳过广告」提示。
pub fn skip_report(entries: &[(f64, String)], flags: &[bool]) -> AdSkip {
    let known: Vec<f64> = entries.iter().map(|(seconds, _)| *seconds).filter(|seconds| *seconds > 0.0).collect();
    let average = if known.is_empty() { 0.0 } else { known.iter().sum::<f64>() / known.len() as f64 };
    let mut segments = 0usize;
    let mut seconds = 0.0;
    for (index, flag) in flags.iter().enumerate() {
        if !*flag {
            continue;
        }
        segments += 1;
        let value = entries.get(index).map(|(seconds, _)| *seconds).unwrap_or(0.0);
        seconds += if value > 0.0 { value } else { average };
    }
    AdSkip { segments, seconds }
}

fn absolutize(base: &str, target: &str) -> String {
    if target.starts_with("http://") || target.starts_with("https://") {
        return target.to_string();
    }
    if let Ok(base_url) = url::Url::parse(base) {
        if let Ok(joined) = base_url.join(target) {
            return joined.to_string();
        }
    }
    target.to_string()
}

fn duration_of(line: &str) -> f64 {
    line.trim_start_matches("#EXTINF:")
        .split(',')
        .next()
        .and_then(|value| value.trim().parse::<f64>().ok())
        .unwrap_or(0.0)
}

/// 把媒体列表里的广告分片摘掉；没有广告（或不是媒体列表）返回 None。
#[cfg(test)]
pub fn filter_media_playlist(base: &str, text: &str) -> Option<String> {
    filter_media_playlist_with_report(base, text).map(|(filtered, _)| filtered)
}

/// 同 [`filter_media_playlist`]，额外返回摘掉了多少段 / 多少秒，供播放器提示。
pub fn filter_media_playlist_with_report(base: &str, text: &str) -> Option<(String, AdSkip)> {
    struct Entry {
        duration: f64,
        url: String,
        tag_index: Option<usize>,
        uri_index: usize,
    }
    let lines: Vec<&str> = text.lines().collect();
    let mut entries: Vec<Entry> = Vec::new();
    let mut pending_duration: Option<(usize, f64)> = None;
    let mut pending_range: Option<usize> = None;
    for (index, raw) in lines.iter().enumerate() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            pending_duration = Some((index, duration_of(&format!("#EXTINF:{rest}"))));
            continue;
        }
        if line.starts_with("#EXT-X-BYTERANGE:") {
            pending_range = Some(index);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        entries.push(Entry {
            duration: pending_duration.map(|(_, value)| value).unwrap_or(0.0),
            url: absolutize(base, line),
            tag_index: pending_duration.map(|(tag, _)| tag).or(pending_range),
            uri_index: index,
        });
        pending_duration = None;
        pending_range = None;
    }
    if entries.len() < MIN_SEGMENTS {
        return None;
    }
    let keyed: Vec<(f64, String)> = entries.iter().map(|entry| (entry.duration, entry.url.clone())).collect();
    let flags = ad_flags(&keyed);
    if !flags.iter().any(|flag| *flag) {
        return None;
    }
    let mut drop_lines: Vec<bool> = vec![false; lines.len()];
    for (index, entry) in entries.iter().enumerate() {
        if !flags[index] {
            continue;
        }
        drop_lines[entry.uri_index] = true;
        if let Some(tag) = entry.tag_index {
            drop_lines[tag] = true;
        }
    }
    let mut out = String::with_capacity(text.len());
    for (index, raw) in lines.iter().enumerate() {
        if drop_lines[index] {
            continue;
        }
        out.push_str(raw);
        out.push('\n');
    }
    Some((out, skip_report(&keyed, &flags)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn short_segments_from_another_host_are_dropped() {
        let text = "#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nhttps://cdn.main/a1.ts\n#EXTINF:6.0,\nhttps://cdn.main/a2.ts\n#EXTINF:6.0,\nhttps://cdn.main/a3.ts\n#EXTINF:1.0,\nhttps://ads.other/a4.ts\n#EXTINF:1.0,\nhttps://ads.other/a5.ts\n#EXTINF:6.0,\nhttps://cdn.main/a6.ts\n";
        let out = filter_media_playlist("https://cdn.main/list.m3u8", text).expect("should drop ads");
        assert!(!out.contains("ads.other"));
        assert_eq!(out.matches("cdn.main/a").count(), 4);
        assert!(out.starts_with("#EXTM3U"));
    }

    #[test]
    fn same_host_short_segments_are_kept() {
        let text = "#EXTM3U\n#EXTINF:6,\nhttps://cdn.main/a1.ts\n#EXTINF:1,\nhttps://cdn.main/a2.ts\n#EXTINF:6,\nhttps://cdn.main/a3.ts\n#EXTINF:6,\nhttps://cdn.main/a4.ts\n";
        assert!(filter_media_playlist("https://cdn.main/list.m3u8", text).is_none());
    }

    #[test]
    fn master_playlist_is_untouched() {
        let text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlow.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nhigh.m3u8\n";
        assert!(filter_media_playlist("https://cdn.main/master.m3u8", text).is_none());
    }

    #[test]
    fn same_host_other_directory_block_is_dropped() {
        // 真实源站形态：正片在 /videos/…/，插播在 /stream/…/，同域名、每段 4 秒。
        let mut text = String::from("#EXTM3U\n#EXT-X-TARGETDURATION:5\n");
        for index in 0..14 {
            text.push_str(&format!("#EXTINF:5.000000,\n/videos/20260630/abc/ep1/index{index}.jpeg\n"));
        }
        for index in 0..5 {
            text.push_str(&format!("#EXTINF:4.000000,\n/stream/20261119/xyz/ad/index{index}.jpeg\n"));
        }
        for index in 14..28 {
            text.push_str(&format!("#EXTINF:5.000000,\n/videos/20260630/abc/ep1/index{index}.jpeg\n"));
        }
        let out = filter_media_playlist("https://play.example.com:65/videos/20260630/abc/ep1/index.m3u8", &text)
            .expect("should drop the inserted block");
        assert!(!out.contains("/stream/"), "ad block should be gone:\n{out}");
        assert_eq!(out.matches("/videos/20260630/abc/ep1/").count(), 28);
    }

    #[test]
    fn long_block_on_other_directory_is_kept() {
        // 换目录但整块很长：更可能是另一条 CDN，不当广告。
        let mut text = String::from("#EXTM3U\n");
        for index in 0..10 {
            text.push_str(&format!("#EXTINF:6,\n/videos/a/ep1/s{index}.ts\n"));
        }
        for index in 0..20 {
            text.push_str(&format!("#EXTINF:6,\n/backup/b/ep1/s{index}.ts\n"));
        }
        assert!(
            filter_media_playlist("https://cdn.main/videos/a/ep1/list.m3u8", &text).is_none(),
            "long block should be kept"
        );
    }

    #[test]
    fn most_segments_being_flagged_is_rejected() {
        let text = "#EXTM3U\n#EXTINF:1,\nhttps://ads.one/a.ts\n#EXTINF:1,\nhttps://ads.two/b.ts\n#EXTINF:1,\nhttps://ads.three/c.ts\n#EXTINF:6,\nhttps://cdn.main/d.ts\n";
        assert!(filter_media_playlist("https://cdn.main/list.m3u8", text).is_none());
    }

    #[test]
    fn ad_block_split_into_many_short_segments_is_dropped() {
        // 广告被切成 20 个 2 秒的小段（共 40 秒），正片 40 段 × 5 秒；按段数会超限，按时长对比明显够短。
        let mut text = String::from("#EXTM3U\n");
        for index in 0..20 {
            text.push_str(&format!("#EXTINF:5.000000,\n/videos/a/ep1/m{index}.ts\n"));
        }
        for index in 0..20 {
            text.push_str(&format!("#EXTINF:2.000000,\n/stream/ad/x{index}.ts\n"));
        }
        for index in 20..40 {
            text.push_str(&format!("#EXTINF:5.000000,\n/videos/a/ep1/m{index}.ts\n"));
        }
        let (out, info) = filter_media_playlist_with_report("https://cdn.main/videos/a/ep1/list.m3u8", &text)
            .expect("ad run should be dropped by duration share");
        assert!(!out.contains("/stream/ad/"));
        assert_eq!(info.segments, 20);
        assert!((info.seconds - 40.0).abs() < 0.01);
    }

    #[test]
    fn block_taking_a_third_of_the_clip_is_kept() {
        // 正片 60 秒、插播 30 秒：占比 1/3，时长对比不够，宁可不摘。
        let mut text = String::from("#EXTM3U\n");
        for index in 0..10 {
            text.push_str(&format!("#EXTINF:6.000000,\n/videos/a/ep1/s{index}.ts\n"));
        }
        for index in 0..10 {
            text.push_str(&format!("#EXTINF:3.000000,\n/stream/ad/s{index}.ts\n"));
        }
        assert!(
            filter_media_playlist("https://cdn.main/videos/a/ep1/list.m3u8", &text).is_none(),
            "a third of the clip is too much to call an ad"
        );
    }
}