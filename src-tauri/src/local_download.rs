//! 本地下载：把播放地址（HLS m3u8 或直链视频）落到用户配置的本机目录。
//!
//! 网络请求一律走 [`crate::net`] 的同一套客户端，所以系统代理、Host 级代理、
//! `Referer` 兜底、DNS 回退、超时与重试都与播放完全一致——浏览器下载走的是外部
//! 下载服务，本地下载走的就是播放器当前能播通的那条链路。
//!
//! 多任务版：每个任务以**播放地址**为唯一键登记在全局注册表里，接口立刻返回，
//! 真正的传输在后台协程里跑（`MAX_PARALLEL` 个名额，多出来的排队）。前端「下载」页
//! 轮询任务列表展示进度，播放页只管发起。已完成的记录写进 `<app_data_dir>/downloads.json`，
//! 重启后同一个地址再点下载直接提示「已下载」，不会重复落一份文件。
//!
//! 支持范围：
//! * 多码率 master playlist（取带宽最高的一路）
//! * 普通 TS 分片，下载完用 ffmpeg 无损转封装成 mp4（没有 ffmpeg 就保留 .ts）
//! * fMP4（`EXT-X-MAP`）直接输出 mp4，不需要转封装
//! * `EXT-X-KEY: METHOD=AES-128` 分片解密（IV 缺省用媒体序列号）
//! * 直链 mp4 / flv 等单文件，边下边写盘

use aes::cipher::{generic_array::GenericArray, BlockDecrypt, KeyInit};
use once_cell::sync::Lazy;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::ipc::Channel;
use tokio::sync::Notify;

/// 每个 HLS 任务内部同时拉的分片数。
const CONCURRENCY: usize = 4;
const PART_SUFFIX: &str = ".hghubx-part";
const CANCELED: &str = "已取消";
/// 已完成记录的保留条数，超出按时间淘汰最旧的。
const DONE_LIMIT: usize = 2000;

/* ───────────────────────── 并发闸门 ───────────────────────── */

static ACTIVE: AtomicUsize = AtomicUsize::new(0);
static GATE: Lazy<Notify> = Lazy::new(Notify::new);

/// 同时跑的任务数由设置决定（默认 5）；名额满了就在这里等，别人结束时唤醒。
async fn acquire_slot() {
    loop {
        let notified = GATE.notified();
        tokio::pin!(notified);
        notified.as_mut().enable();
        if ACTIVE.fetch_add(1, Ordering::AcqRel) < crate::download_prefs::limit() {
            return;
        }
        ACTIVE.fetch_sub(1, Ordering::AcqRel);
        notified.await;
    }
}

fn release_slot() {
    ACTIVE.fetch_sub(1, Ordering::AcqRel);
    GATE.notify_waiters();
}

/// 调大同时下载数之后，把还在排队的任务叫醒重新抢名额。
pub fn wake_queue() {
    GATE.notify_waiters();
}

/* ───────────────────────── 注册表 ───────────────────────── */

struct Task {
    id: String,
    url: String,
    title: String,
    dir: String,
    started_at: Instant,
    started_ms: u64,
    /// 从 downloads.json 恢复出来的历史记录没有真实耗时，用这个字段盖掉（`Some(0)`）。
    fixed_elapsed: Option<u64>,
    cancel: Arc<AtomicBool>,
    /// 暂停：传输循环在这里原地等，已写好的分片不丢。
    paused: AtomicBool,
    /// 任务被用户「删除」：列表里已经看不到，结束后连文件一起清掉。
    deleted: AtomicBool,
    state: Mutex<TaskState>,
}

#[derive(Default)]
struct TaskState {
    phase: String,
    percent: Option<u8>,
    downloaded: u64,
    segments: usize,
    total_segments: usize,
    path: Option<String>,
    error: Option<String>,
    finished: bool,
    /// 上一次取快照时的字节数与时刻：列表每 800ms 拉一次，用两次之间的增量算速度。
    probe: Option<(u64, Instant)>,
    /// 平滑后的下载速度（B/s），暂停/结束会清零。
    speed_bps: f64,
    /// 结束那一刻的耗时，之后不再增长（已完成列表不必每 800ms 变一次数字）。
    elapsed_ms: u64,
}

impl Task {
    fn is_canceled(&self) -> bool {
        self.cancel.load(Ordering::Relaxed)
    }

    fn is_paused(&self) -> bool {
        self.paused.load(Ordering::Relaxed)
    }

    fn is_deleted(&self) -> bool {
        self.deleted.load(Ordering::Relaxed)
    }

    fn view(&self) -> Value {
        let mut state = self.state.lock().unwrap_or_else(|err| err.into_inner());
        let phase = if state.phase.is_empty() { "queued".to_string() } else { state.phase.clone() };
        let paused = self.is_paused() && !state.finished;
        // 只有真正在跑（下载中）才给速度，排队/解析/转封装/暂停/结束一律 0。
        let flowing = !state.finished
            && !paused
            && phase.as_str() != "queued"
            && phase.as_str() != "preparing"
            && phase.as_str() != "paused"
            && phase.as_str() != "remuxing"
            && phase.as_str() != "error"
            && phase.as_str() != "canceled";
        if flowing {
            let now = Instant::now();
            match state.probe {
                Some((bytes, at)) => {
                    let dt = now.saturating_duration_since(at).as_secs_f64();
                    if dt >= 0.2 {
                        let instant = state.downloaded.saturating_sub(bytes) as f64 / dt;
                        state.speed_bps = if state.speed_bps <= 0.0 { instant } else { state.speed_bps * 0.55 + instant * 0.45 };
                        state.probe = Some((state.downloaded, now));
                    }
                }
                None => state.probe = Some((state.downloaded, now)),
            }
        } else {
            state.speed_bps = 0.0;
            state.probe = Some((state.downloaded, Instant::now()));
        }
        let speed = if flowing { state.speed_bps.max(0.0).round() as u64 } else { 0 };
        let elapsed = self.fixed_elapsed.unwrap_or_else(|| {
            if state.finished { state.elapsed_ms } else { self.started_at.elapsed().as_millis() as u64 }
        });
        json!({
            "id": self.id,
            "url": self.url,
            "title": self.title,
            "dir": self.dir,
            "phase": phase,
            "paused": paused,
            "percent": state.percent,
            "downloaded": state.downloaded,
            "segments": state.segments,
            "totalSegments": state.total_segments,
            "path": state.path,
            "error": state.error,
            "finished": state.finished,
            "startedMs": self.started_ms,
            "elapsedMs": elapsed,
            "bytesPerSec": speed,
        })
    }
}

/// 暂停中的任务在原地等；顺手把阶段标成「已暂停」。
async fn wait_while_paused(task: &Task, reporter: &Reporter) -> Result<(), String> {
    if !task.is_paused() {
        return Ok(());
    }
    let mut announced = false;
    while task.is_paused() {
        if task.is_canceled() || task.is_deleted() {
            return Err(CANCELED.into());
        }
        if !announced {
            reporter.mark_paused();
            announced = true;
        }
        tokio::time::sleep(Duration::from_millis(160)).await;
    }
    Ok(())
}

/// 已完成的一条记录；`url` 就是去重用的唯一键。
#[derive(Clone, Serialize, Deserialize)]
struct DoneRecord {
    url: String,
    title: String,
    path: String,
    dir: String,
    bytes: u64,
    at: u64,
    /// 开始下载的时刻；老记录没有这个字段，退化成 `at`。
    #[serde(default)]
    started: u64,
    /// 实际耗时（ms）；老记录写 0，列表里就不显示耗时。
    #[serde(default)]
    ms: u64,
}

static TASKS: Lazy<Mutex<HashMap<String, Arc<Task>>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static DONE: Lazy<Mutex<HashMap<String, DoneRecord>>> = Lazy::new(|| Mutex::new(HashMap::new()));
static DONE_PATH: Lazy<Mutex<Option<PathBuf>>> = Lazy::new(|| Mutex::new(None));

fn lock_tasks() -> std::sync::MutexGuard<'static, HashMap<String, Arc<Task>>> {
    TASKS.lock().unwrap_or_else(|err| err.into_inner())
}

fn lock_done() -> std::sync::MutexGuard<'static, HashMap<String, DoneRecord>> {
    DONE.lock().unwrap_or_else(|err| err.into_inner())
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// 启动时绑定 `<app_data_dir>/downloads.json`，把上次的完成记录载入内存。
pub fn bind(app_data_dir: &Path) {
    let path = app_data_dir.join("downloads.json");
    *DONE_PATH.lock().unwrap_or_else(|err| err.into_inner()) = Some(path.clone());
    let Ok(bytes) = std::fs::read(&path) else { return };
    #[derive(Deserialize)]
    struct FileShape {
        #[serde(default)]
        items: Vec<DoneRecord>,
    }
    let Ok(parsed) = serde_json::from_slice::<FileShape>(&bytes) else { return };
    {
        let mut guard = lock_done();
        for record in parsed.items.into_iter().take(DONE_LIMIT) {
            if !record.url.is_empty() {
                guard.insert(record.url.clone(), record);
            }
        }
    }
    hydrate_done_tasks();
}

/// 上次的完成记录也放回任务列表（`finished = true`），这样「已完成」分页在重启后还在，
/// 删除记录 / 删除记录并清除文件都还能对各条历史生效。
fn hydrate_done_tasks() {
    let records: Vec<DoneRecord> = lock_done().values().cloned().collect();
    let mut tasks = lock_tasks();
    for record in records {
        if record.url.is_empty() || tasks.contains_key(&record.url) {
            continue;
        }
        let task = Task {
            id: done_task_id(&record.url),
            url: record.url.clone(),
            title: record.title.clone(),
            dir: record.dir.clone(),
            started_at: Instant::now(),
            // 老记录没有 started，只能拿完成时间顶上（总比空着强），耗时则照实显示 0 = 不显示。
            started_ms: if record.started > 0 { record.started } else { record.at },
            fixed_elapsed: Some(record.ms),
            cancel: Arc::new(AtomicBool::new(false)),
            paused: AtomicBool::new(false),
            deleted: AtomicBool::new(false),
            state: Mutex::new(TaskState {
                phase: "done".into(),
                percent: Some(100),
                downloaded: record.bytes,
                segments: 0,
                total_segments: 0,
                path: Some(record.path.clone()),
                error: None,
                finished: true,
                probe: None,
                speed_bps: 0.0,
                elapsed_ms: 0,
            }),
        };
        tasks.insert(record.url.clone(), Arc::new(task));
    }
}

/// 历史记录用地址哈希做稳定 id（重启后不变，删除时能对得上）。
fn done_task_id(url: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in url.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("done-{hash:016x}")
}

fn save_done() {
    let path = DONE_PATH.lock().unwrap_or_else(|err| err.into_inner()).clone();
    let Some(path) = path else { return };
    let items: Vec<DoneRecord> = lock_done().values().cloned().collect();
    let payload = json!({ "version": 1, "items": items });
    if let Ok(text) = serde_json::to_vec_pretty(&payload) {
        if let Some(parent) = path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&path, text);
    }
}

fn remember_done(task: &Task, file: &Path) {
    let bytes = std::fs::metadata(file).map(|meta| meta.len()).unwrap_or(0);
    // 结束那一刻的耗时；重启后「已完成」列表要能显示出来，只能落盘。
    let elapsed = {
        let state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.elapsed_ms > 0 { state.elapsed_ms } else { task.started_at.elapsed().as_millis() as u64 }
    };
    {
        let mut guard = lock_done();
        guard.insert(
            task.url.clone(),
            DoneRecord {
                url: task.url.clone(),
                title: task.title.clone(),
                path: file.to_string_lossy().to_string(),
                dir: task.dir.clone(),
                bytes,
                at: now_ms(),
                started: task.started_ms,
                ms: elapsed,
            },
        );
        if guard.len() > DONE_LIMIT {
            let mut by_age: Vec<(String, u64)> = guard.iter().map(|(key, value)| (key.clone(), value.at)).collect();
            by_age.sort_by_key(|(_, at)| *at);
            for (key, _) in by_age.into_iter().take(guard.len().saturating_sub(DONE_LIMIT)) {
                guard.remove(&key);
            }
        }
    }
    save_done();
}

/* ───────────────────────── 目录 / 文件名 ───────────────────────── */

/// 去掉路径分隔符与 Windows 不允许出现在文件名里的字符，顺带收拾尾部空格和点。
pub fn sanitize_file_name(raw: &str, fallback: &str) -> String {
    let mut cleaned = String::with_capacity(raw.len());
    for ch in raw.chars() {
        let illegal = matches!(ch, '\\' | '/' | ':' | '*' | '?' | '"' | '<' | '>' | '|')
            || ch.is_control();
        if illegal {
            cleaned.push(' ');
        } else {
            cleaned.push(ch);
        }
    }
    let cleaned: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");
    let cleaned = cleaned.trim_matches(|c: char| c == '.' || c.is_whitespace());
    // Windows 上 CON / PRN / AUX / NUL / COM1 / LPT1 这类保留名不能当文件名。
    let reserved = ["con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5", "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5", "lpt6", "lpt7", "lpt8", "lpt9"];
    let clipped: String = cleaned.chars().take(80).collect();
    let clipped = clipped.trim();
    if clipped.is_empty() || reserved.contains(&clipped.to_ascii_lowercase().as_str()) {
        return fallback.to_string();
    }
    clipped.to_string()
}

fn unique_path(dir: &Path, stem: &str, ext: &str) -> PathBuf {
    let mut candidate = dir.join(format!("{stem}.{ext}"));
    let mut index = 2;
    while candidate.exists() {
        candidate = dir.join(format!("{stem} ({index}).{ext}"));
        index += 1;
    }
    candidate
}

/* ───────────────────────── 播放列表解析 ───────────────────────── */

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

fn is_playlist(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(128)];
    String::from_utf8_lossy(head)
        .trim_start_matches('\u{feff}')
        .trim_start()
        .starts_with("#EXTM3U")
}

fn playlist_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim_start_matches('\u{feff}')
        .to_string()
}

/// 从 `#EXT-X-STREAM-INF:...` 里挑带宽最高的一路。返回 None 表示这已经是媒体列表。
fn pick_variant(text: &str, base: &str) -> Option<String> {
    let mut best: Option<(u64, String)> = None;
    let mut pending: Option<u64> = None;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-STREAM-INF:") {
            let bandwidth = rest
                .split(',')
                .find_map(|part| part.trim().strip_prefix("BANDWIDTH="))
                .and_then(|value| value.trim().parse::<u64>().ok())
                .unwrap_or(0);
            pending = Some(bandwidth);
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        if let Some(bandwidth) = pending.take() {
            let url = absolutize(base, line);
            if best.as_ref().is_none_or(|(current, _)| bandwidth > *current) {
                best = Some((bandwidth, url));
            }
        }
    }
    best.map(|(_, url)| url)
}

#[derive(Clone)]
struct KeySpec {
    uri: String,
    iv: Option<[u8; 16]>,
}

struct Segment {
    url: String,
    seq: u64,
    /// #EXTINF 的时长，用于广告判定。
    dur: f64,
    key: Option<KeySpec>,
    map: Option<String>,
}

fn parse_iv(raw: &str) -> Option<[u8; 16]> {
    let hex = raw.trim().trim_start_matches("0x").trim_start_matches("0X");
    if hex.len() < 32 {
        return None;
    }
    let mut iv = [0u8; 16];
    for (index, slot) in iv.iter_mut().enumerate() {
        *slot = u8::from_str_radix(&hex[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(iv)
}

fn parse_media(text: &str, base: &str) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut key: Option<KeySpec> = None;
    let mut map: Option<String> = None;
    let mut seq: u64 = 0;
    let mut dur: f64 = 0.0;
    for raw in text.lines() {
        let line = raw.trim();
        if line.is_empty() {
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MEDIA-SEQUENCE:") {
            seq = rest.trim().parse::<u64>().unwrap_or(0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXTINF:") {
            dur = rest
                .split(',')
                .next()
                .and_then(|value| value.trim().parse::<f64>().ok())
                .unwrap_or(0.0);
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-KEY:") {
            let mut method = "";
            let mut uri = String::new();
            let mut iv = None;
            for part in rest.split(',') {
                if let Some((name, value)) = part.split_once('=') {
                    let value = value.trim().trim_matches('"');
                    match name.trim().to_ascii_uppercase().as_str() {
                        "METHOD" => method = value,
                        "URI" => uri = value.to_string(),
                        "IV" => iv = parse_iv(value),
                        _ => {}
                    }
                }
            }
            key = if method.eq_ignore_ascii_case("AES-128") && !uri.is_empty() {
                Some(KeySpec { uri: absolutize(base, &uri), iv })
            } else {
                None
            };
            continue;
        }
        if let Some(rest) = line.strip_prefix("#EXT-X-MAP:") {
            for part in rest.split(',') {
                if let Some((name, value)) = part.split_once('=') {
                    if name.trim().eq_ignore_ascii_case("URI") {
                        let uri = value.trim().trim_matches('"');
                        if !uri.is_empty() {
                            map = Some(absolutize(base, uri));
                        }
                    }
                }
            }
            continue;
        }
        if line.starts_with('#') {
            continue;
        }
        segments.push(Segment {
            url: absolutize(base, line),
            seq,
            dur,
            key: key.clone(),
            map: map.clone(),
        });
        seq += 1;
        dur = 0.0;
    }
    segments
}

/// 广告跳过开启时，把「换域名 / 换目录、时长远短于正片」的分片从下载队列里剔掉。
fn drop_ad_segments(segments: Vec<Segment>) -> (Vec<Segment>, usize) {
    if !crate::download_prefs::ad_skip() {
        return (segments, 0);
    }
    let keyed: Vec<(f64, String)> = segments.iter().map(|segment| (segment.dur, segment.url.clone())).collect();
    let flags = crate::adskip::ad_flags(&keyed);
    if !flags.iter().any(|flag| *flag) {
        return (segments, 0);
    }
    let dropped = flags.iter().filter(|flag| **flag).count();
    let kept: Vec<Segment> = segments
        .into_iter()
        .zip(flags)
        .filter_map(|(segment, is_ad)| if is_ad { None } else { Some(segment) })
        .collect();
    (kept, dropped)
}

/// 有些站把 TS 分片套一层 JPEG 头（`indexxxx.jpeg`，内容是 jpeg 头 + 纯 TS）。
/// 网页播放器会自己跳过头部，下载这边得对齐到第一个 TS 同步字节，否则拼出来的是坏流。
fn strip_image_wrapper(bytes: Vec<u8>) -> Vec<u8> {
    if bytes.len() < 188 * 4 || bytes[0] != 0xFF || bytes[1] != 0xD8 {
        return bytes;
    }
    let limit = bytes.len().saturating_sub(188 * 3).min(8192);
    for offset in 1..limit {
        if bytes[offset] == 0x47
            && bytes[offset + 188] == 0x47
            && bytes[offset + 376] == 0x47
            && bytes[offset + 564] == 0x47
        {
            let body = &bytes[offset..];
            let aligned = body.len() - body.len() % 188;
            return body[..aligned].to_vec();
        }
    }
    bytes
}

/* ───────────────────────── 解密 ───────────────────────── */

fn aes128_cbc_decrypt(key: &[u8], iv: &[u8; 16], data: &[u8]) -> Result<Vec<u8>, String> {
    if data.len() % 16 != 0 {
        return Err("加密分片长度不是 16 的整数倍".into());
    }
    let cipher = aes::Aes128::new_from_slice(key).map_err(|_| "密钥长度不是 128 位".to_string())?;
    let mut out = Vec::with_capacity(data.len());
    let mut previous = *iv;
    for chunk in data.chunks(16) {
        let mut block = GenericArray::clone_from_slice(chunk);
        cipher.decrypt_block(&mut block);
        for index in 0..16 {
            out.push(block[index] ^ previous[index]);
        }
        previous.copy_from_slice(chunk);
    }
    if let Some(&pad) = out.last() {
        let pad = pad as usize;
        if (1..=16).contains(&pad) && out.len() >= pad {
            out.truncate(out.len() - pad);
        }
    }
    Ok(out)
}

fn iv_for(spec: &KeySpec, seq: u64) -> [u8; 16] {
    if let Some(iv) = spec.iv {
        return iv;
    }
    let mut iv = [0u8; 16];
    iv[8..].copy_from_slice(&seq.to_be_bytes());
    iv
}

/* ───────────────────────── ffmpeg ───────────────────────── */

fn ffmpeg_bin() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("HGHUBX_FFMPEG") {
        let candidate = PathBuf::from(custom.trim());
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    let names: &[&str] = if cfg!(windows) { &["ffmpeg.exe", "ffmpeg"] } else { &["ffmpeg"] };
    if let Ok(path) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for name in names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    None
}

/// 把 TS 无损转封装成 mp4（`aac_adtstoasc` 由 ffmpeg 自动插入）；失败就保留 TS。
fn remux_to_mp4(ts: &Path, mp4: &Path) -> Result<(), String> {
    let bin = ffmpeg_bin().ok_or("未找到 ffmpeg")?;
    let mut command = std::process::Command::new(bin);
    command
        .arg("-y")
        .arg("-loglevel")
        .arg("error")
        .arg("-i")
        .arg(ts)
        .arg("-c")
        .arg("copy")
        .arg("-movflags")
        .arg("+faststart")
        .arg(mp4);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 别在桌面下载时闪一个黑框控制台窗口。
        command.creation_flags(0x0800_0000);
    }
    let output = command.output().map_err(|err| format!("调用 ffmpeg 失败：{err}"))?;
    if !output.status.success() || !mp4.is_file() {
        let detail = String::from_utf8_lossy(&output.stderr);
        return Err(format!("ffmpeg 转封装失败：{}", detail.trim()));
    }
    Ok(())
}

/* ───────────────────────── 进度 ───────────────────────── */

/// 进度同时写进任务状态（给「下载」页轮询）和 `on_progress` 通道（给发起方即时反馈）。
struct Reporter {
    task: Arc<Task>,
    channel: Channel<Value>,
}

impl Reporter {
    fn emit(&self, phase: &str, percent: Option<u8>, segments: usize, total: usize, bytes: u64) {
        {
            let mut state = self.task.state.lock().unwrap_or_else(|err| err.into_inner());
            state.phase = phase.to_string();
            state.percent = percent;
            state.segments = segments;
            state.total_segments = total;
            if bytes > state.downloaded {
                state.downloaded = bytes;
            }
        }
        let _ = self.channel.send(json!({
            "taskId": self.task.id,
            "phase": phase,
            "percent": percent,
            "segments": segments,
            "totalSegments": total,
            "downloaded": bytes,
            "elapsedMs": self.task.started_at.elapsed().as_millis() as u64,
        }));
    }

    fn mark_paused(&self) {
        let (percent, segments, total, bytes) = {
            let state = self.task.state.lock().unwrap_or_else(|err| err.into_inner());
            (state.percent, state.segments, state.total_segments, state.downloaded)
        };
        self.emit("paused", percent, segments, total, bytes);
    }

    fn mark_done(&self, file: &Path) {
        let bytes = std::fs::metadata(file).map(|meta| meta.len()).unwrap_or(0);
        {
            let mut state = self.task.state.lock().unwrap_or_else(|err| err.into_inner());
            state.phase = "done".into();
            state.percent = Some(100);
            state.downloaded = state.downloaded.max(bytes);
            state.path = Some(file.to_string_lossy().to_string());
            state.error = None;
            state.finished = true;
            state.elapsed_ms = self.task.started_at.elapsed().as_millis() as u64;
        }
        let _ = self.channel.send(json!({
            "taskId": self.task.id,
            "phase": "done",
            "percent": 100,
            "segments": 0,
            "totalSegments": 0,
            "downloaded": bytes,
            "file": file.to_string_lossy(),
            "elapsedMs": self.task.started_at.elapsed().as_millis() as u64,
        }));
    }

    fn mark_failed(&self, phase: &str, message: &str) {
        {
            let mut state = self.task.state.lock().unwrap_or_else(|err| err.into_inner());
            state.phase = phase.to_string();
            state.error = if message.is_empty() { None } else { Some(message.to_string()) };
            state.finished = true;
            state.elapsed_ms = self.task.started_at.elapsed().as_millis() as u64;
        }
        let _ = self.channel.send(json!({
            "taskId": self.task.id,
            "phase": phase,
            "percent": null,
            "segments": 0,
            "totalSegments": 0,
            "downloaded": 0,
            "error": message,
            "elapsedMs": self.task.started_at.elapsed().as_millis() as u64,
        }));
    }
}

/* ───────────────────────── 下载主体 ───────────────────────── */

async fn fetch_segments(
    task: &Arc<Task>,
    segments: &[Segment],
    writer: &mut BufWriter<File>,
    reporter: &Reporter,
    key_cache: &mut HashMap<String, Vec<u8>>,
) -> Result<(u64, bool), String> {
    let total = segments.len();
    let mut written: u64 = 0;
    let mut has_map = false;
    let mut index = 0usize;
    let mut last_emit = Instant::now();

    // fMP4 的初始化段（EXT-X-MAP）只需要写一次。
    if let Some(first) = segments.first() {
        if let Some(map) = &first.map {
            has_map = true;
            let (_, _, bytes) = crate::net::fetch_bytes_with_url(map).await?;
            writer.write_all(&bytes).map_err(|err| format!("写入失败：{err}"))?;
            written += bytes.len() as u64;
        }
    }

    while index < total {
        if task.is_canceled() || task.is_deleted() {
            return Err(CANCELED.into());
        }
        wait_while_paused(task, reporter).await?;
        let end = (index + CONCURRENCY).min(total);
        let mut handles = Vec::with_capacity(end - index);
        for segment in &segments[index..end] {
            let url = segment.url.clone();
            handles.push(tokio::spawn(async move { crate::net::fetch_bytes_with_url(&url).await }));
        }
        for (offset, handle) in handles.into_iter().enumerate() {
            let segment = &segments[index + offset];
            let result = handle.await.map_err(|err| format!("下载任务异常：{err}"))?;
            let (_, _, bytes) = result?;
            let bytes = match &segment.key {
                Some(spec) => {
                    let key = match key_cache.get(&spec.uri) {
                        Some(cached) => cached.clone(),
                        None => {
                            let (_, _, raw) = crate::net::fetch_bytes_with_url(&spec.uri).await?;
                            key_cache.insert(spec.uri.clone(), raw.clone());
                            raw
                        }
                    };
                    aes128_cbc_decrypt(&key, &iv_for(spec, segment.seq), &bytes)?
                }
                None => bytes,
            };
            let bytes = strip_image_wrapper(bytes);
            writer.write_all(&bytes).map_err(|err| format!("写入失败：{err}"))?;
            written += bytes.len() as u64;
        }
        index = end;
        if last_emit.elapsed() >= Duration::from_millis(220) || index == total {
            last_emit = Instant::now();
            let percent = ((index * 100) / total) as u8;
            reporter.emit("downloading", Some(percent), index, total, written);
        }
    }
    writer.flush().map_err(|err| format!("写入失败：{err}"))?;
    Ok((written, has_map))
}

async fn download_hls(
    task: &Arc<Task>,
    url: &str,
    dir: &Path,
    stem: &str,
    reporter: &Reporter,
) -> Result<PathBuf, String> {
    reporter.emit("preparing", Some(0), 0, 0, 0);
    let (mut final_url, _, bytes) = crate::net::fetch_bytes_with_url(url).await?;
    if !is_playlist(&bytes) {
        return Err("地址不是 HLS 播放列表".into());
    }
    let mut text = playlist_text(&bytes);
    // master → 媒体列表，最多跟三层，防止套娃。
    for _ in 0..3 {
        let Some(variant) = pick_variant(&text, &final_url) else { break };
        let (next_url, _, next_bytes) = crate::net::fetch_bytes_with_url(&variant).await?;
        if task.is_canceled() || task.is_deleted() {
            return Err(CANCELED.into());
        }
        final_url = next_url;
        text = playlist_text(&next_bytes);
    }
    let segments = parse_media(&text, &final_url);
    if segments.is_empty() {
        return Err("播放列表里没有可下载的分片".into());
    }
    let (segments, dropped_ads) = drop_ad_segments(segments);
    if segments.is_empty() {
        return Err("分片全是广告，没有正片可下载".into());
    }
    if dropped_ads > 0 {
        // 让「N 片」体现的是正片数量，也顺手在进度卡片上留个痕。
        reporter.emit("preparing", Some(0), 0, segments.len(), 0);
    }
    let container = if segments.iter().any(|segment| segment.map.is_some()) { "mp4" } else { "ts" };
    let final_path = unique_path(dir, stem, container);
    let part_path = final_path.with_extension(format!("{container}{PART_SUFFIX}"));
    let file = File::create(&part_path).map_err(|err| format!("无法创建文件：{err}"))?;
    let mut writer = BufWriter::with_capacity(1 << 20, file);
    let mut key_cache: HashMap<String, Vec<u8>> = HashMap::new();

    let outcome = fetch_segments(task, &segments, &mut writer, reporter, &mut key_cache).await;
    drop(writer);
    let (bytes, has_map) = match outcome {
        Ok(value) => value,
        Err(err) => {
            let _ = std::fs::remove_file(&part_path);
            return Err(err);
        }
    };
    std::fs::rename(&part_path, &final_path).map_err(|err| format!("保存失败：{err}"))?;

    // TS 用 ffmpeg 转封装成 mp4，播放器兼容性更好；没有 ffmpeg 就保留 .ts。
    if container == "ts" && !has_map && !task.is_canceled() && !task.is_deleted() {
        if ffmpeg_bin().is_some() {
            reporter.emit("remuxing", Some(99), segments.len(), segments.len(), bytes);
            let mp4_path = unique_path(dir, stem, "mp4");
            match remux_to_mp4(&final_path, &mp4_path) {
                Ok(()) => {
                    let _ = std::fs::remove_file(&final_path);
                    return Ok(mp4_path);
                }
                Err(_) => {
                    let _ = std::fs::remove_file(&mp4_path);
                }
            }
        }
    }
    Ok(final_path)
}

async fn download_direct(
    task: &Arc<Task>,
    url: &str,
    dir: &Path,
    stem: &str,
    ext: &str,
    reporter: &Reporter,
) -> Result<PathBuf, String> {
    reporter.emit("preparing", Some(0), 0, 0, 0);
    let base_origin = crate::net::base();
    let target = url::Url::parse(url).ok();
    let referer = crate::media_referer::initial_referer(&base_origin, target.as_ref());
    let mut response = crate::net::get_with_dns(url, Duration::from_secs(30), None, referer.as_deref(), false).await?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let total = response.content_length().unwrap_or(0);
    let final_path = unique_path(dir, stem, ext);
    let part_path = final_path.with_extension(format!("{ext}{PART_SUFFIX}"));
    let file = File::create(&part_path).map_err(|err| format!("无法创建文件：{err}"))?;
    let mut writer = BufWriter::with_capacity(1 << 20, file);
    let mut downloaded: u64 = 0;
    let mut last_emit = Instant::now();
    loop {
        if task.is_canceled() || task.is_deleted() {
            drop(writer);
            let _ = std::fs::remove_file(&part_path);
            return Err(CANCELED.into());
        }
        if task.is_paused() {
            drop(writer);
            // 暂停时把写缓冲刷掉、句柄放掉，等继续时重新追加写。
            writer = BufWriter::with_capacity(
                1 << 20,
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(&part_path)
                    .map_err(|err| format!("无法写入文件：{err}"))?,
            );
            wait_while_paused(task, reporter).await.map_err(|err| {
                let _ = std::fs::remove_file(&part_path);
                err
            })?;
        }
        let chunk = match response.chunk().await {
            Ok(Some(chunk)) => chunk,
            Ok(None) => break,
            Err(err) => {
                drop(writer);
                let _ = std::fs::remove_file(&part_path);
                return Err(format!("下载中断：{err}"));
            }
        };
        crate::media_stats::record_rx(chunk.len() as u64);
        writer.write_all(&chunk).map_err(|err| format!("写入失败：{err}"))?;
        downloaded += chunk.len() as u64;
        if last_emit.elapsed() >= Duration::from_millis(220) {
            last_emit = Instant::now();
            let percent = if total > 0 {
                Some(((downloaded.min(total) * 100) / total) as u8)
            } else {
                None
            };
            reporter.emit("downloading", percent, 0, 0, downloaded);
        }
    }
    writer.flush().map_err(|err| format!("写入失败：{err}"))?;
    drop(writer);
    std::fs::rename(&part_path, &final_path).map_err(|err| format!("保存失败：{err}"))?;
    Ok(final_path)
}

fn guess_ext(url: &str) -> &'static str {
    let path = url::Url::parse(url)
        .map(|parsed| parsed.path().to_ascii_lowercase())
        .unwrap_or_default();
    if path.ends_with(".mp4") {
        "mp4"
    } else if path.ends_with(".mkv") {
        "mkv"
    } else if path.ends_with(".flv") {
        "flv"
    } else if path.ends_with(".m3u8") {
        "ts"
    } else {
        "mp4"
    }
}

/// 真正干活的后台协程：先等暂停、再抢并发名额，然后按 HLS / 直链分流。
async fn run_task(task: Arc<Task>, channel: Channel<Value>, dir: PathBuf, stem: String) {
    let reporter = Reporter { task: task.clone(), channel };
    // 排队期间就被暂停的任务不占名额，继续之后才去抢。
    if let Err(err) = wait_while_paused(&task, &reporter).await {
        reporter.mark_failed("canceled", "");
        let _ = err;
        return;
    }
    if task.is_canceled() || task.is_deleted() {
        reporter.mark_failed("canceled", "");
        return;
    }
    acquire_slot().await;
    if task.is_canceled() || task.is_deleted() {
        reporter.mark_failed("canceled", "");
        release_slot();
        return;
    }
    reporter.emit("preparing", Some(0), 0, 0, 0);

    let result = async {
        // 先探一次：m3u8 走分片流程，其余按单文件直下。
        let (_, ctype, head) = crate::net::fetch_bytes_with_url(&task.url).await?;
        let is_hls = is_playlist(&head)
            || ctype
                .as_deref()
                .is_some_and(|value| value.to_ascii_lowercase().contains("mpegurl"))
            || task.url.to_ascii_lowercase().contains(".m3u8");
        if is_hls {
            download_hls(&task, &task.url, &dir, &stem, &reporter).await
        } else if head.len() as u64 <= 4 * 1024 * 1024 {
            // 探测那一次已经把字节读进内存；小文件直接落盘，省一次请求。
            let ext = guess_ext(&task.url);
            let final_path = unique_path(&dir, &stem, ext);
            let mut file = File::create(&final_path).map_err(|err| format!("无法创建文件：{err}"))?;
            file.write_all(&head).map_err(|err| format!("写入失败：{err}"))?;
            drop(file);
            Ok(final_path)
        } else {
            let ext = guess_ext(&task.url);
            download_direct(&task, &task.url, &dir, &stem, ext, &reporter).await
        }
    }
    .await;

    // 任务被「删除」了：列表里已经没有它，落下的文件也别留。
    if task.is_deleted() {
        if let Ok(path) = &result {
            let _ = std::fs::remove_file(path);
        }
        release_slot();
        return;
    }

    match result {
        Ok(path) => {
            reporter.mark_done(&path);
            remember_done(&task, &path);
        }
        Err(err) if err.contains(CANCELED) => reporter.mark_failed("canceled", ""),
        Err(err) => reporter.mark_failed("error", &err),
    }
    release_slot();
}

/// 同一个地址已经在跑 / 已经下过就直接拒绝；返回给用户看的原因。
fn duplicate_reason(url: &str) -> Option<&'static str> {
    let existing = lock_tasks().get(url).cloned();
    if let Some(task) = existing {
        let state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        if !state.finished {
            return Some("正在下载中");
        }
        if state.phase == "done" {
            return Some("已下载");
        }
        drop(state);
        // 上次失败/取消的，清掉记录再重下。
        lock_tasks().remove(url);
    }
    if let Some(record) = lock_done().get(url) {
        if Path::new(&record.path).is_file() {
            return Some("已下载");
        }
    }
    None
}

/* ───────────────────────── 命令 ───────────────────────── */

/// 登记一个本地下载任务并立刻返回；进度看 `local_download_tasks` 或 `on_progress` 通道。
#[tauri::command]
pub async fn local_download_start(
    id: String,
    url: String,
    dir: String,
    file_name: String,
    title: Option<String>,
    on_progress: Channel<Value>,
) -> Result<Value, String> {
    let target = url.trim().to_string();
    if !(target.starts_with("http://") || target.starts_with("https://")) {
        return Err("只支持 http/https 的播放地址".into());
    }
    let dir_text = dir.trim().to_string();
    if dir_text.is_empty() {
        return Err("还没有配置本地下载目录".into());
    }
    let dir_path = PathBuf::from(&dir_text);
    if !dir_path.is_absolute() {
        return Err("下载目录要填绝对路径，例如 D:\\Downloads".into());
    }
    std::fs::create_dir_all(&dir_path).map_err(|err| format!("无法创建下载目录：{err}"))?;

    if let Some(reason) = duplicate_reason(&target) {
        return Err(reason.to_string());
    }

    let label = title
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| file_name.trim().to_string());
    let stem = sanitize_file_name(&file_name, "video");
    let task = Arc::new(Task {
        id: id.clone(),
        url: target.clone(),
        title: label,
        dir: dir_text,
        started_at: Instant::now(),
        started_ms: now_ms(),
        fixed_elapsed: None,
        cancel: Arc::new(AtomicBool::new(false)),
        paused: AtomicBool::new(false),
        deleted: AtomicBool::new(false),
        state: Mutex::new(TaskState { phase: "queued".into(), ..Default::default() }),
    });
    lock_tasks().insert(target.clone(), task.clone());
    let view = task.view();

    tauri::async_runtime::spawn(run_task(task, on_progress, dir_path, stem));
    Ok(view)
}

/// 当前会话的所有任务：未结束的按开始时间正序（批量下载时就是第1集、第2集…），
/// 已结束的排在后面、最近的在前。
#[tauri::command]
pub fn local_download_tasks() -> Vec<Value> {
    let mut views: Vec<Value> = lock_tasks().values().map(|task| task.view()).collect();
    let field = |view: &Value, name: &str| view.get(name).and_then(Value::as_u64).unwrap_or(0);
    let finished = |view: &Value| view.get("finished").and_then(Value::as_bool).unwrap_or(false);
    views.sort_by(|a, b| {
        let (a_done, b_done) = (finished(a), finished(b));
        a_done.cmp(&b_done).then_with(|| {
            if a_done {
                field(b, "startedMs").cmp(&field(a, "startedMs"))
            } else {
                field(a, "startedMs").cmp(&field(b, "startedMs"))
            }
        })
    });
    views
}

fn find_task(id: &str) -> Option<(String, Arc<Task>)> {
    lock_tasks()
        .iter()
        .find(|(_, task)| task.id == id)
        .map(|(url, task)| (url.clone(), task.clone()))
}

fn pause_task(id: &str) -> bool {
    let Some((_, task)) = find_task(id) else { return false };
    {
        let mut state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.finished {
            return false;
        }
        if state.phase == "queued" || state.phase.is_empty() {
            state.phase = "paused".into();
        }
    }
    task.paused.store(true, Ordering::Relaxed);
    true
}

fn resume_task(id: &str) -> bool {
    let Some((_, task)) = find_task(id) else { return false };
    if !task.paused.swap(false, Ordering::AcqRel) {
        return false;
    }
    {
        let mut state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        if !state.finished && state.phase == "paused" {
            state.phase = if state.total_segments > 0 { "downloading" } else { "queued" }.into();
        }
    }
    true
}

fn cancel_task(id: &str) -> bool {
    let Some((_, task)) = find_task(id) else { return false };
    {
        let mut state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        if state.finished {
            return false;
        }
        // 排队/暂停中的不用等信号：直接标记取消，列表立刻有反馈。
        if state.phase == "queued" || state.phase.is_empty() || state.phase == "paused" {
            state.phase = "canceled".into();
            state.finished = true;
            state.elapsed_ms = task.started_at.elapsed().as_millis() as u64;
        }
    }
    task.paused.store(false, Ordering::Release);
    task.cancel.store(true, Ordering::Relaxed);
    true
}

/// 删除任务：没结束的先取消并标记删除（协程结束后连文件清掉），已结束的直接从列表摘掉。
fn remove_task(id: &str, with_file: bool) -> bool {
    let Some((url, task)) = find_task(id) else { return false };
    let (finished, path) = {
        let state = task.state.lock().unwrap_or_else(|err| err.into_inner());
        (state.finished, state.path.clone())
    };
    if !finished {
        task.deleted.store(true, Ordering::Release);
        task.cancel.store(true, Ordering::Release);
    } else if with_file {
        if let Some(path) = path {
            let file = PathBuf::from(&path);
            let _ = std::fs::remove_file(&file);
            // 转封装失败时留下的 .ts 一起清掉，别让目录里多一份残渣。
            if let Some(stem) = file.file_stem().and_then(|value| value.to_str()) {
                if let Some(parent) = file.parent() {
                    let _ = std::fs::remove_file(parent.join(format!("{stem}.ts")));
                }
            }
        }
    }
    lock_tasks().remove(&url);
    let removed = lock_done().remove(&url).is_some();
    if removed {
        save_done();
    }
    true
}

/// 取消某个任务（排队中的会在抢到名额时直接退出）。
#[tauri::command]
pub fn local_download_cancel(id: String) -> bool {
    cancel_task(&id)
}

/// 暂停 / 继续：HLS 分片与直链都会在原地停住，已写入的部分保留。
#[tauri::command]
pub fn local_download_pause(id: String) -> bool {
    pause_task(&id)
}

#[tauri::command]
pub fn local_download_resume(id: String) -> bool {
    resume_task(&id)
}

/// 批量操作：`pause` / `resume` / `cancel` / `remove` / `removeWithFile`。
#[tauri::command]
pub fn local_download_bulk(action: String, ids: Vec<String>) -> Value {
    let mut affected = 0usize;
    for id in &ids {
        let changed = match action.as_str() {
            "pause" => pause_task(id),
            "resume" => resume_task(id),
            "cancel" => cancel_task(id),
            "remove" => remove_task(id, false),
            "removeWithFile" => remove_task(id, true),
            _ => false,
        };
        if changed {
            affected += 1;
        }
    }
    json!({ "affected": affected, "action": action })
}

/// 从列表里移除一条记录（同时忘掉「已下载」标记，方便重新下）。
#[tauri::command]
pub fn local_download_forget(id: String) -> bool {
    remove_task(&id, false)
}

/* ───────────────────────── 下载中心配置 ───────────────────────── */

/// 同时下载数与广告跳过开关。
#[tauri::command]
pub fn local_download_prefs() -> Value {
    crate::download_prefs::snapshot()
}

#[tauri::command]
pub fn local_download_set_limit(limit: usize) -> Value {
    let previous = crate::download_prefs::set_limit(limit);
    if crate::download_prefs::limit() > previous {
        wake_queue();
    }
    crate::download_prefs::snapshot()
}

#[tauri::command]
pub fn local_download_set_ad_skip(on: bool) -> Value {
    crate::download_prefs::set_ad_skip(on);
    // 已改写的播放列表要么带着广告、要么已经摘过，开关一变必须全部重来。
    crate::media::invalidate_playlists();
    crate::download_prefs::snapshot()
}

/// 超时配置：连接时间（建连 + 首字节）、中断时间（正文连续无新字节）、完成时间（单分片总预算）。
#[tauri::command]
pub fn local_download_set_timeouts(connect: usize, idle: usize, wall: usize) -> Value {
    crate::download_prefs::set_timeouts(connect, idle, wall);
    crate::download_prefs::snapshot()
}

/// 缓存时长：暂停时继续往后缓存多少秒；0 表示不限制。
#[tauri::command]
pub fn local_download_set_pause_buffer(secs: usize) -> Value {
    crate::download_prefs::set_pause_buffer(secs);
    crate::download_prefs::snapshot()
}

/// 在系统文件管理器里定位已下载的文件。
#[tauri::command]
pub fn local_download_reveal(id: String) -> Result<(), String> {
    let file = task_file(&id)?;
    // 自己拼 `explorer /select,<路径>` 时，路径里只要带空格或逗号，explorer 就把参数丢掉
    // 改成打开「文档」——这正是之前点「打开」没反应的原因。交给插件走 SHOpenFolderAndSelectItems。
    tauri_plugin_opener::reveal_item_in_dir(&file).map_err(|err| err.to_string())
}

/// 用系统默认播放器打开已下载的文件。
#[tauri::command]
pub fn local_download_open(id: String) -> Result<(), String> {
    let file = task_file(&id)?;
    tauri_plugin_opener::open_path(&file, None::<&str>).map_err(|err| err.to_string())
}

fn task_file(id: &str) -> Result<PathBuf, String> {
    let task = lock_tasks().values().find(|task| task.id == id).cloned().ok_or("任务不存在")?;
    let path = task
        .state
        .lock()
        .unwrap_or_else(|err| err.into_inner())
        .path
        .clone()
        .ok_or("这个任务还没有生成文件")?;
    let file = PathBuf::from(&path);
    if !file.is_file() {
        return Err("文件已经不在了".into());
    }
    Ok(file)
}

/// 打开系统「选择文件夹」对话框，返回选中的绝对路径。
#[tauri::command]
pub async fn local_download_pick_dir(app: tauri::AppHandle, current: Option<String>) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut builder = app.dialog().file().set_title("选择本地下载目录");
    if let Some(dir) = current.map(|value| value.trim().to_string()).filter(|value| !value.is_empty()) {
        let path = PathBuf::from(&dir);
        if path.is_dir() {
            builder = builder.set_directory(path);
        }
    }
    let picked = builder.blocking_pick_folder();
    Ok(picked.and_then(|file| file.into_path().ok()).map(|path| path.to_string_lossy().to_string()))
}

/// 校验目录是否可用（能创建、能写），设置页输入框失焦时调一次。
#[tauri::command]
pub fn local_download_check_dir(dir: String) -> Result<Value, String> {
    let text = dir.trim();
    if text.is_empty() {
        return Ok(json!({ "ok": false, "reason": "empty" }));
    }
    let path = PathBuf::from(text);
    if !path.is_absolute() {
        return Ok(json!({ "ok": false, "reason": "relative" }));
    }
    std::fs::create_dir_all(&path).map_err(|err| format!("无法创建目录：{err}"))?;
    let probe = path.join(format!(".hghubx-write-test-{}", std::process::id()));
    match std::fs::write(&probe, b"ok") {
        Ok(()) => {
            let _ = std::fs::remove_file(&probe);
            Ok(json!({ "ok": true, "path": path.to_string_lossy() }))
        }
        Err(err) => Ok(json!({ "ok": false, "reason": "unwritable", "message": err.to_string() })),
    }
}
#[cfg(test)]
mod tests {
    use super::strip_image_wrapper;

    fn ts_packet() -> Vec<u8> {
        let mut packet = vec![0u8; 188];
        packet[0] = 0x47;
        packet[1] = 0x40;
        packet
    }

    fn wrapped(header: &[u8], packets: usize) -> Vec<u8> {
        let mut out = header.to_vec();
        for _ in 0..packets {
            out.extend_from_slice(&ts_packet());
        }
        out
    }

    #[test]
    fn strips_jpeg_header_before_ts_payload() {
        let header = vec![0xFFu8, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01];
        let data = wrapped(&header, 20);
        let body = strip_image_wrapper(data);
        assert_eq!(body.len(), 20 * 188);
        assert_eq!(body[0], 0x47);
    }

    #[test]
    fn keeps_plain_ts_untouched() {
        let data = wrapped(&[], 20);
        let body = strip_image_wrapper(data.clone());
        assert_eq!(body.len(), data.len());
        assert_eq!(body[0], 0x47);
    }

    #[test]
    fn keeps_jpeg_without_ts_payload() {
        let data = vec![0xFFu8, 0xD8, 0xFF, 0xE0, 0x11, 0x22, 0x33, 0x44];
        let body = strip_image_wrapper(data.clone());
        assert_eq!(body, data);
    }
}