//! 下载中心与「自动跳过广告」的本地配置。
//!
//! 前端设置项是 localStorage，Rust 侧读不到；所以真正会影响后台行为的两个值
//! （同时下载数、广告跳过开关）由前端写到这里，落盘到 `<app_data_dir>/download_prefs.json`，
//! 启动时由 [`bind`] 载入。默认同时下 5 个、广告跳过开启。

use once_cell::sync::Lazy;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Mutex;
use std::time::Duration;

/// 同时下载任务数的默认值。
pub const DEFAULT_LIMIT: usize = 5;
pub const MIN_LIMIT: usize = 1;
pub const MAX_LIMIT: usize = 16;

/// 连接超时（秒）：DNS 解析 + TCP/TLS 建连 + 等首字节。
pub const DEFAULT_CONNECT_TIMEOUT_SECS: usize = 5;
pub const MIN_CONNECT_TIMEOUT_SECS: usize = 1;
pub const MAX_CONNECT_TIMEOUT_SECS: usize = 30;
/// 中断时间（秒）：正文连续这么久没有新字节才判超时，慢但在推进的连接不打断。
pub const DEFAULT_IDLE_TIMEOUT_SECS: usize = 30;
pub const MIN_IDLE_TIMEOUT_SECS: usize = 5;
pub const MAX_IDLE_TIMEOUT_SECS: usize = 120;
/// 完成时间（秒）：一个分片从发起到收完的总预算，含重试。
/// 没有它，1 B/s 这种「一直有数据」的连接永远不触发空闲超时，会一直占着并发槽。
pub const DEFAULT_WALL_TIMEOUT_SECS: usize = 60;
pub const MIN_WALL_TIMEOUT_SECS: usize = 10;
pub const MAX_WALL_TIMEOUT_SECS: usize = 300;
/// 缓存时长（秒）：暂停时继续往后缓多少秒的视频；0 表示不限制，一直缓到本集结束。
pub const DEFAULT_PAUSE_BUFFER_SECS: usize = 60;
pub const MAX_PAUSE_BUFFER_SECS: usize = 1800;

static LIMIT: AtomicUsize = AtomicUsize::new(DEFAULT_LIMIT);
static AD_SKIP: AtomicBool = AtomicBool::new(true);
static CONNECT_TIMEOUT_SECS: AtomicUsize = AtomicUsize::new(DEFAULT_CONNECT_TIMEOUT_SECS);
static IDLE_TIMEOUT_SECS: AtomicUsize = AtomicUsize::new(DEFAULT_IDLE_TIMEOUT_SECS);
static WALL_TIMEOUT_SECS: AtomicUsize = AtomicUsize::new(DEFAULT_WALL_TIMEOUT_SECS);
static PAUSE_BUFFER_SECS: AtomicUsize = AtomicUsize::new(DEFAULT_PAUSE_BUFFER_SECS);
static FILE: Lazy<Mutex<Option<PathBuf>>> = Lazy::new(|| Mutex::new(None));

pub fn limit() -> usize {
    LIMIT.load(Ordering::Acquire).clamp(MIN_LIMIT, MAX_LIMIT)
}

/// 同时下载数变更时返回旧值，供调用方决定是否唤醒排队任务。
pub fn set_limit(value: usize) -> usize {
    let next = value.clamp(MIN_LIMIT, MAX_LIMIT);
    let previous = LIMIT.swap(next, Ordering::AcqRel);
    save();
    previous
}

pub fn ad_skip() -> bool {
    AD_SKIP.load(Ordering::Acquire)
}

pub fn set_ad_skip(on: bool) {
    AD_SKIP.store(on, Ordering::Release);
    save();
}

pub fn snapshot() -> Value {
    json!({
        "limit": limit(),
        "adSkip": ad_skip(),
        "minLimit": MIN_LIMIT,
        "maxLimit": MAX_LIMIT,
        "connectTimeout": connect_timeout_secs(),
        "idleTimeout": idle_timeout_secs(),
        "minConnectTimeout": MIN_CONNECT_TIMEOUT_SECS,
        "maxConnectTimeout": MAX_CONNECT_TIMEOUT_SECS,
        "minIdleTimeout": MIN_IDLE_TIMEOUT_SECS,
        "maxIdleTimeout": MAX_IDLE_TIMEOUT_SECS,
        "wallTimeout": wall_timeout_secs(),
        "minWallTimeout": MIN_WALL_TIMEOUT_SECS,
        "maxWallTimeout": MAX_WALL_TIMEOUT_SECS,
        "pauseBuffer": pause_buffer_secs(),
        "maxPauseBuffer": MAX_PAUSE_BUFFER_SECS,
    })
}

/// 暂停缓存时长；0 表示不限制（一直缓到本集结束）。
pub fn pause_buffer_secs() -> usize {
    PAUSE_BUFFER_SECS.load(Ordering::Acquire).min(MAX_PAUSE_BUFFER_SECS)
}

pub fn set_pause_buffer(secs: usize) {
    PAUSE_BUFFER_SECS.store(secs.min(MAX_PAUSE_BUFFER_SECS), Ordering::Release);
    save();
}

/* ───────────────────────── 超时配置 ───────────────────────── */

pub fn connect_timeout_secs() -> usize {
    CONNECT_TIMEOUT_SECS
        .load(Ordering::Acquire)
        .clamp(MIN_CONNECT_TIMEOUT_SECS, MAX_CONNECT_TIMEOUT_SECS)
}

pub fn idle_timeout_secs() -> usize {
    IDLE_TIMEOUT_SECS
        .load(Ordering::Acquire)
        .clamp(MIN_IDLE_TIMEOUT_SECS, MAX_IDLE_TIMEOUT_SECS)
}

pub fn wall_timeout_secs() -> usize {
    WALL_TIMEOUT_SECS
        .load(Ordering::Acquire)
        .clamp(MIN_WALL_TIMEOUT_SECS, MAX_WALL_TIMEOUT_SECS)
}

pub fn connect_timeout() -> Duration {
    Duration::from_secs(connect_timeout_secs() as u64)
}

pub fn idle_timeout() -> Duration {
    Duration::from_secs(idle_timeout_secs() as u64)
}

/// 一个分片（含重试）的总预算。用户可配，默认 60 秒；
/// 至少留「连接 + 2 秒」，否则连一次建连都放不进去。
pub fn wall_deadline() -> Duration {
    let secs = wall_timeout_secs().max(connect_timeout_secs() + 2);
    Duration::from_secs(secs as u64)
}

pub fn set_timeouts(connect_secs: usize, idle_secs: usize, wall_secs: usize) {
    CONNECT_TIMEOUT_SECS.store(
        connect_secs.clamp(MIN_CONNECT_TIMEOUT_SECS, MAX_CONNECT_TIMEOUT_SECS),
        Ordering::Release,
    );
    IDLE_TIMEOUT_SECS.store(
        idle_secs.clamp(MIN_IDLE_TIMEOUT_SECS, MAX_IDLE_TIMEOUT_SECS),
        Ordering::Release,
    );
    WALL_TIMEOUT_SECS.store(
        wall_secs.clamp(MIN_WALL_TIMEOUT_SECS, MAX_WALL_TIMEOUT_SECS),
        Ordering::Release,
    );
    save();
}

/// 启动时绑定配置文件并载入上次的选择；文件不存在就按默认值写一份。
pub fn bind(app_data_dir: &Path) {
    let path = app_data_dir.join("download_prefs.json");
    *FILE.lock().unwrap_or_else(|err| err.into_inner()) = Some(path.clone());
    let Ok(bytes) = std::fs::read(&path) else { return };
    let Ok(parsed) = serde_json::from_slice::<Value>(&bytes) else { return };
    if let Some(limit) = parsed.get("limit").and_then(Value::as_u64) {
        LIMIT.store((limit as usize).clamp(MIN_LIMIT, MAX_LIMIT), Ordering::Release);
    }
    if let Some(on) = parsed.get("adSkip").and_then(Value::as_bool) {
        AD_SKIP.store(on, Ordering::Release);
    }
    if let Some(secs) = parsed.get("connectTimeout").and_then(Value::as_u64) {
        CONNECT_TIMEOUT_SECS.store(
            (secs as usize).clamp(MIN_CONNECT_TIMEOUT_SECS, MAX_CONNECT_TIMEOUT_SECS),
            Ordering::Release,
        );
    }
    if let Some(secs) = parsed.get("idleTimeout").and_then(Value::as_u64) {
        IDLE_TIMEOUT_SECS.store(
            (secs as usize).clamp(MIN_IDLE_TIMEOUT_SECS, MAX_IDLE_TIMEOUT_SECS),
            Ordering::Release,
        );
    }
    if let Some(secs) = parsed.get("wallTimeout").and_then(Value::as_u64) {
        WALL_TIMEOUT_SECS.store(
            (secs as usize).clamp(MIN_WALL_TIMEOUT_SECS, MAX_WALL_TIMEOUT_SECS),
            Ordering::Release,
        );
    }
    if let Some(secs) = parsed.get("pauseBuffer").and_then(Value::as_u64) {
        PAUSE_BUFFER_SECS.store(
            (secs as usize).min(MAX_PAUSE_BUFFER_SECS),
            Ordering::Release,
        );
    }
}

fn save() {
    let path = FILE.lock().unwrap_or_else(|err| err.into_inner()).clone();
    let Some(path) = path else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({
        "version": 2,
        "limit": limit(),
        "adSkip": ad_skip(),
        "connectTimeout": connect_timeout_secs(),
        "idleTimeout": idle_timeout_secs(),
        "wallTimeout": wall_timeout_secs(),
        "pauseBuffer": pause_buffer_secs(),
    });
    if let Ok(text) = serde_json::to_vec_pretty(&payload) {
        let _ = std::fs::write(&path, text);
    }
}