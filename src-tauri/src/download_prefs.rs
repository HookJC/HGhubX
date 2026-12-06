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

/// 同时下载任务数的默认值。
pub const DEFAULT_LIMIT: usize = 5;
pub const MIN_LIMIT: usize = 1;
pub const MAX_LIMIT: usize = 16;

static LIMIT: AtomicUsize = AtomicUsize::new(DEFAULT_LIMIT);
static AD_SKIP: AtomicBool = AtomicBool::new(true);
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
    })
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
}

fn save() {
    let path = FILE.lock().unwrap_or_else(|err| err.into_inner()).clone();
    let Some(path) = path else { return };
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let payload = json!({ "version": 1, "limit": limit(), "adSkip": ad_skip() });
    if let Ok(text) = serde_json::to_vec_pretty(&payload) {
        let _ = std::fs::write(&path, text);
    }
}