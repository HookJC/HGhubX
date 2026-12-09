//! 「解析」页：在本机调用 Python 脚本提取影视列表 JSON，并按「域名 + 影视名」缓存结果。
//!
//! 安全约束：所有外部程序参数都通过 `std::process::Command` 逐个传入，不经过 shell；
//! 临时输出文件落在系统临时目录且使用唯一文件名，不会覆盖用户已有文件。
//! 缓存文件以 `域名_影视名.json` 命名，按影片标识复用；已缓存的剧集不再重复解析，
//! 只补本次范围里缺失的区间，也可用 `force` 强制整段重新解析。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};
use tauri::Manager;

const CACHE_VERSION: i32 = 1;
const CACHE_SUBDIR: &str = "parse_cache";
/// 一次请求最多补多少个缺口区间；碎得太厉害时直接整段重解析更划算。
const MAX_RANGES: usize = 8;

#[derive(Serialize, Deserialize, Clone)]
struct CachedEpisode {
    index: i64,
    name: String,
    addr: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct ParseCache {
    version: i32,
    host: String,
    name: String,
    /// 影片标识（域名 + 编号）：同片不同集数的地址共用一个缓存文件。
    keys: Vec<String>,
    urls: Vec<String>,
    script: String,
    updated_at: u64,
    /// 除 list 之外的影片信息（简介、导演、主演……）。
    meta: Value,
    /// 按绝对集号累积的全部剧集。
    episodes: Vec<CachedEpisode>,
}

struct ScriptRun {
    data: Value,
    stdout: String,
    stderr: String,
    command: String,
    output: String,
}

fn now_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn host_of(url_text: &str) -> String {
    url::Url::parse(url_text)
        .ok()
        .and_then(|parsed| parsed.host_str().map(|host| host.to_string()))
        .unwrap_or_default()
}

/// 影片标识：`域名|编号组`。`/play/230-1-1.html` 与 `/play/230-1-8.html` 都归到
/// `apkuanghong.com|230-1`，因此换集数地址也能命中同一份缓存。
fn film_key(url_text: &str) -> String {
    let host = host_of(url_text);
    let path = url::Url::parse(url_text)
        .ok()
        .map(|parsed| parsed.path().to_string())
        .unwrap_or_else(|| url_text.to_string());
    let nums: Vec<&str> = path
        .split(|ch: char| !ch.is_ascii_digit())
        .filter(|part| !part.is_empty())
        .collect();
    let ident = if nums.len() >= 3 {
        format!("{}-{}", nums[0], nums[1])
    } else {
        path.trim_end_matches('/').to_string()
    };
    format!("{host}|{ident}")
}

/// 文件名片段：保留中英文数字、`-`、`_`、`.`，其余（含 Windows 非法字符）统一转下划线。
fn safe_part(value: &str, limit: usize) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        if ch.is_alphanumeric() || matches!(ch, '-' | '_' | '.') {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.chars().count() >= limit {
            break;
        }
    }
    let cleaned = out.trim_matches(|ch| ch == '_' || ch == '.').to_string();
    if cleaned.is_empty() {
        "unknown".to_string()
    } else {
        cleaned
    }
}

fn cache_file_name(cache: &ParseCache) -> String {
    let name = if cache.name.trim().is_empty() {
        safe_part(
            cache.keys.first().map(String::as_str).unwrap_or("film"),
            50,
        )
    } else {
        safe_part(cache.name.trim(), 60)
    };
    format!("{}_{}.json", safe_part(&cache.host, 40), name)
}

/// 缓存目录：便携版优先放 exe 同级 `parse_cache/`（用户能直接看到「域名_影视名.json」），
/// 安装版若目录不可写则回退到 app_data_dir，最后回退到系统临时目录。
fn cache_dir(app: &tauri::AppHandle) -> Result<PathBuf, String> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join(CACHE_SUBDIR));
        }
    }
    if let Ok(base) = app.path().app_data_dir() {
        candidates.push(base.join(CACHE_SUBDIR));
    }
    candidates.push(std::env::temp_dir().join(format!("hghubx_{CACHE_SUBDIR}")));
    for dir in &candidates {
        if std::fs::create_dir_all(dir).is_err() {
            continue;
        }
        let probe = dir.join(".write_test");
        if std::fs::write(&probe, b"ok").is_ok() {
            let _ = std::fs::remove_file(&probe);
            return Ok(dir.clone());
        }
    }
    Err("无法创建解析缓存目录".into())
}

/// 按影片标识 + 脚本名查找已有缓存；缓存文件可随意改名，内容里的 keys 才是依据。
fn load_cache(dir: &Path, key: &str, script: &str) -> Option<(PathBuf, ParseCache)> {
    let entries = std::fs::read_dir(dir).ok()?;
    for entry in entries.flatten() {
        let path = entry.path();
        let is_json = path
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("json"));
        if !path.is_file() || !is_json {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&path) else {
            continue;
        };
        let Ok(cache) = serde_json::from_str::<ParseCache>(&text) else {
            continue;
        };
        if cache.version != CACHE_VERSION || !cache.keys.iter().any(|item| item == key) {
            continue;
        }
        if !cache.script.is_empty() && cache.script != script {
            continue;
        }
        return Some((path, cache));
    }
    None
}

fn save_cache(dir: &Path, previous: Option<&Path>, cache: &ParseCache) -> Result<PathBuf, String> {
    let file = dir.join(cache_file_name(cache));
    let text = serde_json::to_string_pretty(cache)
        .map_err(|err| format!("序列化缓存失败：{err}"))?;
    std::fs::write(&file, text).map_err(|err| format!("写入缓存文件失败：{err}"))?;
    // 影视名变化导致文件名变化时，清理旧文件，避免留下两份同片缓存。
    if let Some(old) = previous {
        if old != file {
            let _ = std::fs::remove_file(old);
        }
    }
    Ok(file)
}

/// 计算 [start, end] 中尚未缓存的连续区间。
fn missing_ranges(have: &HashSet<i64>, start: i64, end: i64) -> Vec<(i64, i64)> {
    let mut ranges: Vec<(i64, i64)> = Vec::new();
    let mut current: Option<(i64, i64)> = None;
    for n in start..=end {
        if have.contains(&n) {
            if let Some(range) = current.take() {
                ranges.push(range);
            }
        } else {
            current = Some(match current {
                Some((first, _)) => (first, n),
                None => (n, n),
            });
        }
    }
    if let Some(range) = current {
        ranges.push(range);
    }
    ranges
}

/// 用缓存组装本次请求范围的展示数据（meta + 对应集号区间的 list）。
fn data_from_cache(cache: &ParseCache, start: i64, end: i64) -> Value {
    let mut data = cache.meta.clone();
    if !data.is_object() {
        data = json!({});
    }
    let mut episodes: Vec<&CachedEpisode> = cache
        .episodes
        .iter()
        .filter(|ep| ep.index >= start && ep.index <= end)
        .collect();
    episodes.sort_by_key(|ep| ep.index);
    let list: Vec<Value> = episodes
        .into_iter()
        .map(|ep| json!({ "name": ep.name, "addr": ep.addr }))
        .collect();
    if let Some(obj) = data.as_object_mut() {
        obj.insert("list".into(), Value::Array(list));
    }
    data
}

/// 子进程输出解码：优先 UTF-8；Windows 上失败时按系统 ANSI 代码页（简体中文为 GBK）兜底，
/// 这样即使脚本没有按 UTF-8 打印，中文日志也不会变成一串替换字符。
#[cfg(windows)]
fn decode_console(bytes: &[u8]) -> String {
    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    use windows_sys::Win32::Globalization::{MultiByteToWideChar, CP_ACP};
    unsafe {
        let len = bytes.len() as i32;
        let needed = MultiByteToWideChar(CP_ACP, 0, bytes.as_ptr(), len, std::ptr::null_mut(), 0);
        if needed > 0 {
            let mut wide = vec![0u16; needed as usize];
            let written = MultiByteToWideChar(
                CP_ACP,
                0,
                bytes.as_ptr(),
                len,
                wide.as_mut_ptr(),
                needed,
            );
            if written > 0 {
                return String::from_utf16_lossy(&wide[..written as usize]);
            }
        }
    }
    String::from_utf8_lossy(bytes).to_string()
}

#[cfg(not(windows))]
fn decode_console(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

/// 同步执行一段解析：`python 脚本.py 地址 --start 起始 --max 数量 -o 输出文件`。
fn run_script(
    program: &str,
    script_path: &Path,
    url: &str,
    start: i64,
    max: i64,
) -> Result<ScriptRun, String> {
    let stamp = now_millis();
    let out_path = std::env::temp_dir().join(format!(
        "hghubx_parse_{}_{}_{}.json",
        std::process::id(),
        start,
        stamp
    ));
    let args = vec![
        script_path.to_string_lossy().to_string(),
        url.to_string(),
        "--start".to_string(),
        start.to_string(),
        "--max".to_string(),
        max.to_string(),
        "-o".to_string(),
        out_path.to_string_lossy().to_string(),
    ];
    let command_text = format!(
        "{} \"{}\" \"{}\" --start {} --max {} -o \"{}\"",
        program,
        script_path.display(),
        url,
        start,
        max,
        out_path.display(),
    );

    let mut cmd = std::process::Command::new(program);
    cmd.args(&args);
    if let Some(work_dir) = script_path.parent() {
        cmd.current_dir(work_dir);
    }
    // Windows 上 Python 默认按系统 ANSI 代码页打印中文，这里强制 UTF-8，
    // 与上面的 ANSI 兜底一起保证「脚本输出」不再乱码。
    cmd.env("PYTHONIOENCODING", "utf-8");
    cmd.env("PYTHONUTF8", "1");
    let output = cmd
        .output()
        .map_err(|err| format!("无法启动 Python（{program}）：{err}"))?;

    let stderr = decode_console(&output.stderr).trim().to_string();
    let stdout = decode_console(&output.stdout).trim().to_string();
    if !output.status.success() {
        let _ = std::fs::remove_file(&out_path);
        let message = if stderr.is_empty() { stdout } else { stderr };
        return Err(format!("脚本执行失败：{message}"));
    }

    let bytes = std::fs::read(&out_path)
        .map_err(|err| format!("读取输出文件失败：{err}"))?;
    let text = decode_console(&bytes);
    let data: Value = serde_json::from_str(&text)
        .map_err(|err| format!("输出不是合法 JSON：{err}"))?;
    if !data.is_object() {
        let _ = std::fs::remove_file(&out_path);
        return Err("输出 JSON 需要是对象".into());
    }
    Ok(ScriptRun {
        data,
        stdout,
        stderr,
        command: command_text,
        output: out_path.to_string_lossy().to_string(),
    })
}

/// 默认脚本目录：优先可执行文件同级的 `pythons/`，其次当前工作目录下的 `pythons/`。
/// 便携版构建会把仓库的 `pythons/` 一起放进解压目录，因此开箱即可列出脚本。
#[tauri::command]
pub fn parse_scripts_dir() -> String {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            candidates.push(parent.join("pythons"));
        }
    }
    if let Ok(cwd) = std::env::current_dir() {
        candidates.push(cwd.join("pythons"));
    }
    for path in &candidates {
        if path.is_dir() {
            return path.to_string_lossy().to_string();
        }
    }
    candidates
        .first()
        .cloned()
        .unwrap_or_else(|| PathBuf::from("pythons"))
        .to_string_lossy()
        .to_string()
}

/// 列出脚本目录里的 `.py` 文件（只返回文件名，按名称排序）。
#[tauri::command]
pub fn parse_list_scripts(dir: String) -> Result<Vec<String>, String> {
    let path = PathBuf::from(dir.trim());
    if !path.is_dir() {
        return Err("脚本目录不存在".into());
    }
    let mut out = Vec::new();
    let entries = std::fs::read_dir(&path).map_err(|err| format!("无法读取脚本目录：{err}"))?;
    for entry in entries.flatten() {
        let file = entry.path();
        let is_py = file
            .extension()
            .and_then(|ext| ext.to_str())
            .is_some_and(|ext| ext.eq_ignore_ascii_case("py"));
        if file.is_file() && is_py {
            if let Some(name) = file.file_name().and_then(|name| name.to_str()) {
                out.push(name.to_string());
            }
        }
    }
    out.sort();
    Ok(out)
}

/// 打开系统「选择文件夹」对话框，返回选中的绝对路径。
#[tauri::command]
pub async fn parse_pick_dir(
    app: tauri::AppHandle,
    current: Option<String>,
) -> Result<Option<String>, String> {
    use tauri_plugin_dialog::DialogExt;
    let mut builder = app.dialog().file().set_title("选择解析脚本目录");
    if let Some(dir) = current
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
    {
        let path = PathBuf::from(&dir);
        if path.is_dir() {
            builder = builder.set_directory(path);
        }
    }
    let picked = builder.blocking_pick_folder();
    Ok(picked
        .and_then(|file| file.into_path().ok())
        .map(|path| path.to_string_lossy().to_string()))
}

/// 运行解析脚本并维护缓存。返回 `{ data, cached, cacheFile, command, output, stdout,
/// stderr, parsedCount, reusedCount, parsedRanges }`。
///
/// `cached=true` 表示本次范围全部命中缓存、完全没有运行脚本；部分命中时只补缺失区间。
#[tauri::command]
pub async fn parse_run(
    app: tauri::AppHandle,
    script: String,
    url: String,
    start: i64,
    max: i64,
    force: Option<bool>,
    python: Option<String>,
) -> Result<Value, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("地址需要以 http:// 或 https:// 开头".into());
    }
    if start < 1 || start > 100000 {
        return Err("起始剧集需要在 1~100000 之间".into());
    }
    if max < 1 || max > 1000 {
        return Err("剧集数量需要在 1~1000 之间".into());
    }
    let script_path = PathBuf::from(script.trim());
    if !script_path.is_file() {
        return Err("解析脚本不存在".into());
    }
    let is_py = script_path
        .extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("py"));
    if !is_py {
        return Err("解析脚本需要是 .py 文件".into());
    }

    let end = start + max - 1;
    let host = host_of(&url);
    let key = film_key(&url);
    let script_name = script_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default()
        .to_string();
    let program = python
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "python".to_string());
    let force = force.unwrap_or(false);

    let dir = cache_dir(&app)?;
    let found = load_cache(&dir, &key, &script_name);
    let mut cache = found
        .as_ref()
        .map(|(_, cached)| cached.clone())
        .unwrap_or_else(|| ParseCache {
            version: CACHE_VERSION,
            host: host.clone(),
            name: String::new(),
            keys: Vec::new(),
            urls: Vec::new(),
            script: script_name.clone(),
            updated_at: 0,
            meta: json!({}),
            episodes: Vec::new(),
        });
    if !host.is_empty() {
        cache.host = host;
    }
    cache.script = script_name;
    if !cache.keys.iter().any(|item| item == &key) {
        cache.keys.push(key);
    }
    if !cache.urls.iter().any(|item| item == &url) {
        cache.urls.push(url.clone());
    }

    let have: HashSet<i64> = cache.episodes.iter().map(|ep| ep.index).collect();
    let reused_count = if force {
        0
    } else {
        (start..=end).filter(|n| have.contains(n)).count()
    };
    let mut ranges = if force {
        vec![(start, end)]
    } else {
        missing_ranges(&have, start, end)
    };
    if ranges.len() > MAX_RANGES {
        ranges = vec![(start, end)];
    }

    // 脚本可能联网很久，放到阻塞线程池，避免占住 Tauri 的异步运行时。
    let program_for_task = program.clone();
    let script_for_task = script_path.clone();
    let url_for_task = url.clone();
    let ranges_for_task = ranges.clone();
    let runs = tokio::task::spawn_blocking(move || -> Result<Vec<ScriptRun>, String> {
        let mut out = Vec::new();
        for (first, last) in &ranges_for_task {
            out.push(run_script(
                &program_for_task,
                &script_for_task,
                &url_for_task,
                *first,
                last - first + 1,
            )?);
        }
        Ok(out)
    })
    .await
    .map_err(|err| format!("执行任务失败：{err}"))??;

    let mut commands = Vec::new();
    let mut outputs = Vec::new();
    let mut stdout_parts = Vec::new();
    let mut stderr_parts = Vec::new();
    let mut parsed_count = 0usize;

    for (idx, run) in runs.iter().enumerate() {
        let (first, _) = ranges[idx];
        commands.push(run.command.clone());
        outputs.push(run.output.clone());
        if !run.stdout.is_empty() {
            stdout_parts.push(run.stdout.clone());
        }
        if !run.stderr.is_empty() {
            stderr_parts.push(run.stderr.clone());
        }

        // 影片信息取最新一次脚本结果（去掉 list），用于缓存文件命名与详情页展示。
        let mut meta = run.data.clone();
        if let Some(obj) = meta.as_object_mut() {
            obj.remove("list");
        }
        cache.meta = meta;
        if let Some(name) = run.data.get("name").and_then(|value| value.as_str()) {
            if !name.trim().is_empty() {
                cache.name = name.trim().to_string();
            }
        }
        // 脚本按 --start 顺序返回，第 i 项即绝对集号 first + i；同集号覆盖旧值。
        if let Some(list) = run.data.get("list").and_then(|value| value.as_array()) {
            for (offset, item) in list.iter().enumerate() {
                let index = first + offset as i64;
                let episode = CachedEpisode {
                    index,
                    name: item
                        .get("name")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string(),
                    addr: item
                        .get("addr")
                        .and_then(|value| value.as_str())
                        .unwrap_or_default()
                        .to_string(),
                };
                cache.episodes.retain(|old| old.index != index);
                cache.episodes.push(episode);
                parsed_count += 1;
            }
        }
    }
    cache.episodes.sort_by_key(|ep| ep.index);
    cache.updated_at = now_millis();

    let previous = found.as_ref().map(|(path, _)| path.as_path());
    let cache_file = save_cache(&dir, previous, &cache)?;
    let data = data_from_cache(&cache, start, end);

    Ok(json!({
        "data": data,
        "cached": runs.is_empty(),
        "cacheFile": cache_file.to_string_lossy().to_string(),
        "cacheDir": dir.to_string_lossy().to_string(),
        "command": commands.join("\n"),
        "output": outputs.join("\n"),
        "stdout": stdout_parts.join("\n"),
        "stderr": stderr_parts.join("\n"),
        "parsedCount": parsed_count,
        "reusedCount": reused_count,
        "parsedRanges": ranges
            .iter()
            .map(|(first, last)| json!({ "start": first, "end": last }))
            .collect::<Vec<_>>(),
    }))
}
