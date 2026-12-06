//! 系统托盘。
//!
//! * 最小化按钮 → 直接隐藏窗口，任务留在托盘里继续跑（下载、播放都不中断）；
//! * 关闭按钮 → 由「关闭时隐藏到托盘」开关决定是隐藏还是真退出；
//! * 托盘左键 / 菜单「显示主界面」把窗口叫回来，菜单「退出」才真的结束进程。
//!
//! 开关落盘在 `<app_data_dir>/window_prefs.json`，启动时读回。
//! 移动端没有托盘，只保留开关的读写与显隐窗口的命令，便于前端复用同一套调用。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;

use serde_json::{json, Value};
use tauri::{AppHandle, Manager, Runtime};

/// 关闭窗口时是否隐藏到托盘（默认开）。
static CLOSE_TO_TRAY: AtomicBool = AtomicBool::new(true);
/// 用户从托盘菜单点了「退出」：此时放行真正的关闭。
static EXITING: AtomicBool = AtomicBool::new(false);
static PREFS_PATH: OnceLock<PathBuf> = OnceLock::new();

fn save() {
    let Some(path) = PREFS_PATH.get() else { return };
    let body = json!({
        "version": 1,
        "closeToTray": CLOSE_TO_TRAY.load(Ordering::Relaxed),
    });
    if let Some(parent) = path.parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    if let Ok(text) = serde_json::to_string_pretty(&body) {
        let _ = std::fs::write(path, text);
    }
}

/// 绑定数据目录并读回上次的开关。
pub fn bind(dir: &Path) {
    let path = dir.join("window_prefs.json");
    if let Ok(text) = std::fs::read_to_string(&path) {
        if let Ok(value) = serde_json::from_str::<Value>(&text) {
            if let Some(flag) = value.get("closeToTray").and_then(Value::as_bool) {
                CLOSE_TO_TRAY.store(flag, Ordering::Relaxed);
            }
        }
    }
    let _ = PREFS_PATH.set(path);
}

pub fn close_to_tray() -> bool {
    CLOSE_TO_TRAY.load(Ordering::Relaxed)
}

pub fn set_close_to_tray(enabled: bool) {
    CLOSE_TO_TRAY.store(enabled, Ordering::Relaxed);
    save();
}

fn show_main<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

/// 收进托盘前先把正在播的视频停住：窗口都看不见了，声音还响着会很怪。
/// 直接对 webview 里的 <video> 调 pause()，播放器自身的 pause 事件会同步 UI。
fn pause_playback<R: Runtime>(app: &AppHandle<R>) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.eval(
            "(function(){try{window.dispatchEvent(new CustomEvent('hg:tray-hide'));}catch(e){}document.querySelectorAll('video').forEach(function(v){try{if(!v.paused){v.pause();}}catch(e){}});})();",
        );
    }
}

fn hide_main<R: Runtime>(app: &AppHandle<R>) {
    pause_playback(app);
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.hide();
    }
}

#[cfg(all(desktop, not(target_env = "ohos")))]
mod desktop {
    use super::*;
    use tauri::menu::{Menu, MenuItem};
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};

    fn toggle_main<R: Runtime>(app: &AppHandle<R>) {
        let Some(win) = app.get_webview_window("main") else { return };
        let visible = win.is_visible().unwrap_or(false);
        let minimized = win.is_minimized().unwrap_or(false);
        if visible && !minimized {
            hide_main(app);
        } else {
            show_main(app);
        }
    }

    /// 建托盘图标与菜单，并接管关闭事件。
    pub fn init<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
        let show = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
        let hide = MenuItem::with_id(app, "hide", "隐藏到托盘", true, None::<&str>)?;
        let quit = MenuItem::with_id(app, "quit", "退出 HGhubX", true, None::<&str>)?;
        let menu = Menu::with_items(app, &[&show, &hide, &quit])?;

        let mut builder = TrayIconBuilder::with_id("main")
            .tooltip("HGhubX")
            .menu(&menu)
            .show_menu_on_left_click(false)
            .on_menu_event(|app, event| match event.id().as_ref() {
                "show" => show_main(app),
                "hide" => hide_main(app),
                "quit" => {
                    EXITING.store(true, Ordering::Relaxed);
                    app.exit(0);
                }
                _ => {}
            })
            .on_tray_icon_event(|tray, event| {
                if let TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                } = event
                {
                    toggle_main(tray.app_handle());
                }
            });
        if let Some(icon) = app.default_window_icon() {
            builder = builder.icon(icon.clone());
        }
        builder.build(app)?;

        if let Some(win) = app.get_webview_window("main") {
            let handle = app.clone();
            win.on_window_event(move |event| {
                // Alt+F4 / 系统关闭：开关打开时同样只隐藏，不退出。
                // 最小化走系统默认（缩到任务栏），但同样把播放停住。
                match event {
                    tauri::WindowEvent::CloseRequested { api, .. } => {
                        if !EXITING.load(Ordering::Relaxed) && close_to_tray() {
                            api.prevent_close();
                            hide_main(&handle);
                        }
                    }
                    tauri::WindowEvent::Resized(_) => {
                        if handle
                            .get_webview_window("main")
                            .and_then(|w| w.is_minimized().ok())
                            .unwrap_or(false)
                        {
                            pause_playback(&handle);
                        }
                    }
                    _ => {}
                }
            });
        }
        Ok(())
    }
}

#[cfg(not(all(desktop, not(target_env = "ohos"))))]
mod desktop {
    use super::*;
    pub fn init<R: Runtime>(_app: &AppHandle<R>) -> tauri::Result<()> {
        Ok(())
    }
}

/// 建托盘图标（桌面端）；其它平台为 no-op。
pub fn init<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<()> {
    desktop::init(app)
}

#[tauri::command]
pub fn tray_hide<R: Runtime>(app: AppHandle<R>) -> bool {
    hide_main(&app);
    true
}

#[tauri::command]
pub fn tray_show<R: Runtime>(app: AppHandle<R>) -> bool {
    show_main(&app);
    true
}

#[tauri::command]
pub fn tray_prefs() -> Value {
    json!({ "closeToTray": close_to_tray() })
}

#[tauri::command]
pub fn tray_set_close_to_tray(enabled: bool) -> Value {
    set_close_to_tray(enabled);
    json!({ "closeToTray": close_to_tray() })
}