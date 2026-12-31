//! Windows notification-area quick settings for Newtype.
//!
//! The tray host is a hidden WS_EX_TOOLWINDOW popup message window (never a
//! taskbar/Alt+Tab entry). It only wakes on tray-callback messages; there is no
//! polling loop. Settings are read from the unified local settings JSON and
//! written through the live loopback settings API when available (falling back
//! to an atomic JSON update while the runtime is stopped).

use serde_json::{Map, Value};
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, atomic::{AtomicIsize, Ordering}};
use std::time::Duration;

/// In-process capture toggle callback installed by the daemon's tray controller. This is
/// how B1 bypasses the optional HTTP settings server when running standalone.
pub type OverlayCaptureVisibleCallback = Arc<dyn Fn(bool) -> Result<(), String> + Send + Sync>;
static OVERLAY_CAPTURE_VISIBLE_CALLBACK: Mutex<Option<OverlayCaptureVisibleCallback>> = Mutex::new(None);

pub const TRAY_DISABLE_ENV: &str = "NEWTYPE_TRAY_DISABLED";
pub const TRAY_MODE_ENV: &str = "NEWTYPE_TRAY";
pub const TRAY_ACTION_OPEN_SETTINGS: u32 = 1201;
pub const TRAY_ACTION_EXIT: u32 = 1202;
pub const TRAY_AUTO_ALLOW_ALIAS: &str = "auto_allow";
/// The canonical settings enum calls this mode full_access; the tray label says
/// auto_allow for users and this alias is intentionally mapped to the real value.
pub const TRAY_AUTO_ALLOW_MODE: &str = "full_access";
pub const TRAY_TOGGLE_ACTIONS: [(u32, &str, &str); 7] = [
    (1001, "gazeEnabled", "眼动追踪  (gazeEnabled)"),
    (1002, "gazeSidecarEnabled", "眼动 sidecar  (gazeSidecarEnabled)"),
    (1003, "reflexInkEnabled", "反射墨迹  (reflexInkEnabled)"),
    (1004, "ambientTyping", "环境键入流  (ambientTyping)"),
    (1005, "ambientMouse", "环境鼠标流  (ambientMouse)"),
    (1006, "ambientClick", "环境点击流  (ambientClick)"),
    (1007, "overlayCaptureVisible", "覆盖层截图可见  (overlayCaptureVisible)"),
];
pub const TRAY_PERMISSION_ACTIONS: [(u32, &str, &str); 3] = [
    (1101, "read_only", "只读  (read_only)"),
    (1102, "confirm_writes", "写入前确认  (confirm_writes)"),
    (1103, TRAY_AUTO_ALLOW_MODE, "自动允许  (auto_allow / full_access)"),
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrayMenuState {
    pub gaze_enabled: bool,
    pub gaze_sidecar_enabled: bool,
    pub reflex_ink_enabled: bool,
    pub ambient_typing: bool,
    pub ambient_mouse: bool,
    pub ambient_click: bool,
    pub overlay_capture_visible: bool,
    pub permission_mode: String,
    pub mcp_port: u16,
    pub cli_locked_fields: Vec<String>,
    pub env_locked_fields: Vec<String>,
}

impl Default for TrayMenuState {
    fn default() -> Self {
        Self {
            gaze_enabled: true, gaze_sidecar_enabled: true, reflex_ink_enabled: true,
            ambient_typing: true, ambient_mouse: true, ambient_click: true,
            overlay_capture_visible: false,
            permission_mode: "confirm_writes".into(), mcp_port: 39271,
            cli_locked_fields: Vec::new(), env_locked_fields: Vec::new(),
        }
    }
}

impl TrayMenuState {
    pub fn bool_value(&self, key: &str) -> Option<bool> {
        match key {
            "gazeEnabled" => Some(self.gaze_enabled),
            "gazeSidecarEnabled" => Some(self.gaze_sidecar_enabled),
            "reflexInkEnabled" => Some(self.reflex_ink_enabled),
            "ambientTyping" => Some(self.ambient_typing),
            "ambientMouse" => Some(self.ambient_mouse),
            "ambientClick" => Some(self.ambient_click),
            "overlayCaptureVisible" => Some(self.overlay_capture_visible),
            _ => None,
        }
    }
    pub fn field_locked(&self, key: &str) -> bool {
        self.cli_locked_fields.iter().any(|k| k == key) || self.env_locked_fields.iter().any(|k| k == key)
    }
    pub fn permission_locked(&self) -> bool { self.field_locked("permissionMode") }
}

pub fn tray_action_from_command(id: u32) -> Option<u32> {
    if TRAY_TOGGLE_ACTIONS.iter().any(|(cmd, _, _)| *cmd == id)
        || TRAY_PERMISSION_ACTIONS.iter().any(|(cmd, _, _)| *cmd == id)
        || id == TRAY_ACTION_OPEN_SETTINGS || id == TRAY_ACTION_EXIT
    { Some(id) } else { None }
}
pub fn toggle_key_for_command(id: u32) -> Option<&'static str> {
    TRAY_TOGGLE_ACTIONS.iter().find(|(cmd, _, _)| *cmd == id).map(|(_, key, _)| *key)
}
pub fn permission_mode_for_command(id: u32) -> Option<&'static str> {
    TRAY_PERMISSION_ACTIONS.iter().find(|(cmd, _, _)| *cmd == id).map(|(_, mode, _)| *mode)
}

pub fn tray_action_patch(state: &TrayMenuState, command: u32) -> Option<Value> {
    let mut patch = Map::new();
    if let Some(key) = toggle_key_for_command(command) {
        let checked = state.bool_value(key)?;
        if state.field_locked(key) { return None; }
        patch.insert(key.to_string(), Value::Bool(!checked));
        return Some(Value::Object(patch));
    }
    if let Some(mode) = permission_mode_for_command(command) {
        if state.permission_locked() { return None; }
        patch.insert("permissionMode".into(), Value::String(mode.to_string()));
        return Some(Value::Object(patch));
    }
    None
}

fn flag_setting(value: &Value, key: &str, fallback: bool) -> bool {
    value.get(key).and_then(Value::as_bool).unwrap_or(fallback)
}
fn lock_list(value: &Value, key: &str) -> Vec<String> {
    value.get(key).and_then(Value::as_array).map(|items| {
        items.iter().filter_map(Value::as_str).map(str::to_string).collect()
    }).unwrap_or_default()
}

pub fn parse_api_settings_json(raw: &str) -> Option<TrayMenuState> {
    let root: Value = serde_json::from_str(raw).ok()?;
    let settings = root.get("settings")?;
    let mut state = TrayMenuState::default();
    state.gaze_enabled = flag_setting(settings, "gazeEnabled", true);
    state.gaze_sidecar_enabled = flag_setting(settings, "gazeSidecarEnabled", true);
    state.reflex_ink_enabled = flag_setting(settings, "reflexInkEnabled", true);
    state.ambient_typing = flag_setting(settings, "ambientTyping", true);
    state.ambient_mouse = flag_setting(settings, "ambientMouse", true);
    state.ambient_click = flag_setting(settings, "ambientClick", true);
    state.overlay_capture_visible = flag_setting(settings, "overlayCaptureVisible", false);
    state.permission_mode = settings.get("permissionMode").and_then(Value::as_str)
        .unwrap_or("confirm_writes").to_string();
    state.mcp_port = root.get("mcpPort").and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok()).unwrap_or(39271);
    state.cli_locked_fields = lock_list(&root, "cliLockedFields");
    state.env_locked_fields = lock_list(&root, "envLockedFields");
    Some(state)
}

pub fn parse_settings_file_json(raw: &str) -> Option<TrayMenuState> {
    let root: Value = serde_json::from_str(raw).ok()?;
    let obj = root.as_object()?;
    let mut state = TrayMenuState::default();
    state.gaze_enabled = flag_setting(&Value::Object(obj.clone()), "gazeEnabled", true);
    state.gaze_sidecar_enabled = flag_setting(&Value::Object(obj.clone()), "gazeSidecarEnabled", true);
    state.reflex_ink_enabled = flag_setting(&Value::Object(obj.clone()), "reflexInkEnabled", true);
    state.ambient_typing = flag_setting(&Value::Object(obj.clone()), "ambientTyping", true);
    state.ambient_mouse = flag_setting(&Value::Object(obj.clone()), "ambientMouse", true);
    state.ambient_click = flag_setting(&Value::Object(obj.clone()), "ambientClick", true);
    state.overlay_capture_visible = flag_setting(&Value::Object(obj.clone()), "overlayCaptureVisible", false);
    state.permission_mode = obj.get("permissionMode").and_then(Value::as_str)
        .unwrap_or("confirm_writes").to_string();
    state.mcp_port = obj.get("mcpPort").and_then(Value::as_u64)
        .and_then(|v| u16::try_from(v).ok()).unwrap_or(39271);
    Some(state)
}

pub fn read_tray_settings_file(path: &Path) -> TrayMenuState {
    fs::read_to_string(path).ok().and_then(|raw| parse_settings_file_json(&raw))
        .unwrap_or_default()
}

pub fn tray_settings_path() -> PathBuf {
    let data_dir = std::env::var("NEWTYPE_DATA_DIR").ok().filter(|v| !v.trim().is_empty())
        .or_else(|| std::env::var("INFRAME_DATA_DIR").ok().filter(|v| !v.trim().is_empty()));
    if let Some(dir) = data_dir { return PathBuf::from(dir).join("settings.json"); }
    let home = std::env::var("USERPROFILE").or_else(|_| std::env::var("HOME")).unwrap_or_else(|_| ".".into());
    let primary = PathBuf::from(&home).join(".newtype").join("settings.json");
    let legacy = PathBuf::from(&home).join(".inframe").join("settings.json");
    if !primary.exists() && legacy.exists() { legacy } else { primary }
}

pub fn settings_object_for_state(state: &TrayMenuState) -> Value {
    serde_json::json!({
        "version": 1,
        "gazeEnabled": state.gaze_enabled,
        "gazeSidecarEnabled": state.gaze_sidecar_enabled,
        "reflexInkEnabled": state.reflex_ink_enabled,
        "ambientTyping": state.ambient_typing,
        "ambientMouse": state.ambient_mouse,
        "ambientClick": state.ambient_click,
        "overlayCaptureVisible": state.overlay_capture_visible,
        "permissionMode": state.permission_mode,
        "mcpPort": state.mcp_port,
    })
}

pub fn apply_tray_action_to_file(path: &Path, command: u32) -> Result<bool, String> {
    let state = read_tray_settings_file(path);
    let Some(patch) = tray_action_patch(&state, command) else { return Ok(false); };
    let mut value = fs::read_to_string(path).ok().and_then(|raw| serde_json::from_str::<Value>(&raw).ok())
        .and_then(|v| v.as_object().cloned()).unwrap_or_else(|| {
            settings_object_for_state(&TrayMenuState::default()).as_object().cloned().unwrap_or_default()
        });
    if !value.contains_key("version") { value.insert("version".into(), Value::from(1)); }
    if let Some(p) = patch.as_object() {
        for (k, v) in p { value.insert(k.clone(), v.clone()); }
    }
    write_json_atomically(path, &Value::Object(value))?;
    Ok(true)
}

fn write_json_atomically(path: &Path, value: &Value) -> Result<(), String> {
    if let Some(parent) = path.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
    let tmp = path.with_file_name(format!(".{}.{}.{}.tmp", path.file_name().and_then(|n| n.to_str()).unwrap_or("settings.json"), std::process::id(), std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0)));
    let text = format!("{}\n", serde_json::to_string_pretty(value).map_err(|e| e.to_string())?);
    fs::write(&tmp, text.as_bytes()).map_err(|e| e.to_string())?;
    if let Err(error) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(error.to_string());
    }
    Ok(())
}

fn http_request(port: u16, method: &str, path: &str, body: Option<&str>) -> Option<(u16, String)> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_millis(250)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let body = body.unwrap_or("");
    let content = if body.is_empty() { String::new() } else { format!("Content-Type: application/json\r\nContent-Length: {}\r\n", body.len()) };
    let request = format!("{method} {path} HTTP/1.1\r\nHost: {address}\r\nConnection: close\r\nAccept: application/json\r\n{content}\r\n{}", if body.is_empty() { "" } else { body });
    if stream.write_all(request.as_bytes()).is_err() { return None; }
    let mut bytes = Vec::new();
    let _ = stream.read_to_end(&mut bytes);
    let text = String::from_utf8_lossy(&bytes).into_owned();
    let (headers, response_body) = text.split_once("\r\n\r\n")?;
    let status = headers.lines().next()?.split_whitespace().nth(1)?.parse::<u16>().ok()?;
    Some((status, response_body.to_string()))
}

pub fn load_tray_menu_state(port_override: Option<u16>) -> TrayMenuState {
    let path = tray_settings_path();
    let mut file_state = read_tray_settings_file(&path);
    let port = port_override.or_else(|| std::env::var("NEWTYPE_MCP_PORT").ok().and_then(|v| v.trim().parse::<u16>().ok())).or_else(|| std::env::var("INFRAME_MCP_PORT").ok().and_then(|v| v.trim().parse::<u16>().ok())).unwrap_or(file_state.mcp_port);
    file_state.mcp_port = port;
    if let Some((200, body)) = http_request(port, "GET", "/api/settings", None) {
        if let Some(mut state) = parse_api_settings_json(&body) {
            state.mcp_port = port;
            return state;
        }
    }
    file_state
}

fn perform_tray_action_with_capture(
    command: u32,
    state: &TrayMenuState,
    capture_visible: Option<&OverlayCaptureVisibleCallback>,
) -> bool {
    if command == TRAY_ACTION_OPEN_SETTINGS {
        let url = format!("http://127.0.0.1:{}/settings", state.mcp_port);
        #[cfg(windows)] unsafe { win32::open_browser(&url); }
        return true;
    }
    if command == TRAY_ACTION_EXIT {
        #[cfg(windows)] unsafe { win32::request_exit(); }
        return true;
    }
    let Some(patch) = tray_action_patch(state, command) else { return false; };
    let capture_enabled = patch.get("overlayCaptureVisible").and_then(Value::as_bool);
    let mut direct_ok = true;
    if let Some(enabled) = capture_enabled {
        if let Some(setter) = capture_visible {
            if let Err(error) = setter(enabled) {
                tracing::warn!(enabled, error = %error, "tray overlay capture visibility update failed");
                direct_ok = false;
            }
        }
    }
    let Ok(body) = serde_json::to_string(&patch) else { return false; };
    let persisted = if let Some((status, _body)) = http_request(state.mcp_port, "PUT", "/api/settings", Some(&body)) {
        status == 200
    } else {
        apply_tray_action_to_file(&tray_settings_path(), command).unwrap_or(false)
    };
    direct_ok && persisted
}

pub fn perform_tray_action(command: u32, state: &TrayMenuState) -> bool {
    let callback = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock().ok().and_then(|guard| guard.clone());
    perform_tray_action_with_capture(command, state, callback.as_ref())
}

pub fn tray_enabled_from_vars(disabled: Option<&str>, mode: Option<&str>) -> bool {
    fn truthy(value: &str) -> bool { matches!(value.trim().to_ascii_lowercase().as_str(), "1" | "true" | "yes" | "on") }
    fn falsy(value: &str) -> bool { matches!(value.trim().to_ascii_lowercase().as_str(), "0" | "false" | "no" | "off") }
    if disabled.is_some_and(truthy) { return false; }
    if mode.is_some_and(falsy) { return false; }
    true
}

pub fn tray_enabled_from_env() -> bool {
    tray_enabled_from_vars(std::env::var(TRAY_DISABLE_ENV).ok().as_deref(), std::env::var(TRAY_MODE_ENV).ok().as_deref())
}

#[cfg(windows)]
mod win32 {
    use super::*;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HINSTANCE, HWND, LPARAM, LRESULT, WPARAM, POINT};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Shell::{Shell_NotifyIconW, NOTIFYICONDATAW, NIF_ICON, NIF_MESSAGE, NIF_TIP, NIM_ADD, NIM_DELETE};
    use windows::Win32::UI::Shell::ShellExecuteW;
    use windows::Win32::UI::WindowsAndMessaging::*;

    const WM_TRAY_CALLBACK: u32 = WM_APP + 17;
    const TRAY_ID: u32 = 1;
    static EXIT_CALLBACK: Mutex<Option<Arc<dyn Fn() + Send + Sync>>> = Mutex::new(None);
    static TRAY_HWND: AtomicIsize = AtomicIsize::new(0);

    fn wide(value: &str) -> Vec<u16> { value.encode_utf16().chain(std::iter::once(0)).collect() }

    pub struct TrayController { join: Option<std::thread::JoinHandle<()>> }
    impl TrayController {
        pub fn start(on_exit: Arc<dyn Fn() + Send + Sync>) -> Result<Option<Self>, String> {
            Self::start_with_capture(on_exit, None)
        }

        pub fn start_with_capture(
            on_exit: Arc<dyn Fn() + Send + Sync>,
            on_capture_visible: Option<OverlayCaptureVisibleCallback>,
        ) -> Result<Option<Self>, String> {
            if !tray_enabled_from_env() {
                if let Ok(mut cb) = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock() { *cb = None; }
                return Ok(None);
            }
            if unsafe { GetShellWindow().0.is_null() } {
                if let Ok(mut cb) = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock() { *cb = None; }
                return Ok(None);
            }
            if let Ok(mut cb) = EXIT_CALLBACK.lock() { *cb = Some(on_exit); }
            if let Ok(mut cb) = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock() { *cb = on_capture_visible; }
            let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
            let join = std::thread::Builder::new().name("newtype-tray".into()).spawn(move || {
                // tray_thread_main consumes this sender for its one-shot ack
                // (Ok right after NIM_ADD, or Err on a startup failure).
                let outcome = unsafe { tray_thread_main(tx) };
                if outcome.is_err() {
                    if let Ok(mut cb) = EXIT_CALLBACK.lock() { *cb = None; }
                    if let Ok(mut cb) = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock() { *cb = None; }
                }
            }).map_err(|e| e.to_string())?;
            match rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => Ok(Some(Self { join: Some(join) })),
                Ok(Err(e)) => { let _ = join.join(); Err(e) }
                Err(_) => { unsafe { let h = TRAY_HWND.load(Ordering::Acquire); if h != 0 { let _ = PostMessageW(Some(HWND(h as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0)); } } let _ = join.join(); Err("tray startup timed out".into()) }
            }
        }
        pub fn shutdown(&mut self) {
            if let Some(join) = self.join.take() {
                let hwnd = TRAY_HWND.load(Ordering::Acquire);
                if hwnd != 0 { unsafe { let _ = PostMessageW(Some(HWND(hwnd as *mut _)), WM_CLOSE, WPARAM(0), LPARAM(0)); } }
                let _ = join.join();
            }
        }
    }
    impl Drop for TrayController { fn drop(&mut self) { self.shutdown(); } }

    fn tray_startup_error(
        tx: &mut Option<std::sync::mpsc::SyncSender<Result<(), String>>>,
        message: String,
    ) -> String {
        if let Some(sender) = tx.take() {
            let _ = sender.send(Err(message.clone()));
        }
        message
    }

    unsafe fn tray_thread_main(tx: std::sync::mpsc::SyncSender<Result<(), String>>) -> Result<(), String> {
        let mut tx = Some(tx);
        let class = wide("NewtypeTrayQuickSettingsHost");
        let title = wide("Newtype Tray Host");
        let module = match GetModuleHandleW(PCWSTR::null()) {
            Ok(module) => module,
            Err(error) => return Err(tray_startup_error(&mut tx, error.to_string())),
        };
        let instance = HINSTANCE(module.0);
        let wc = WNDCLASSW {
            lpfnWndProc: Some(tray_window_proc),
            hInstance: instance,
            lpszClassName: PCWSTR(class.as_ptr()),
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(tray_startup_error(&mut tx, "RegisterClassW failed for tray host".into()));
        }
        let hwnd = match CreateWindowExW(WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE, PCWSTR(class.as_ptr()), PCWSTR(title.as_ptr()), WS_POPUP, 0, 0, 0, 0, None, None, Some(instance), None) {
            Ok(hwnd) => hwnd,
            Err(error) => return Err(tray_startup_error(&mut tx, error.to_string())),
        };
        TRAY_HWND.store(hwnd.0 as isize, Ordering::Release);
        let icon = match LoadIconW(None, IDI_APPLICATION) {
            Ok(icon) => icon,
            Err(error) => {
                let error = tray_startup_error(&mut tx, error.to_string());
                let _ = DestroyWindow(hwnd); TRAY_HWND.store(0, Ordering::Release);
                return Err(error);
            }
        };
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd; nid.uID = TRAY_ID;
        nid.uFlags = NIF_MESSAGE | NIF_ICON | NIF_TIP;
        nid.uCallbackMessage = WM_TRAY_CALLBACK;
        nid.hIcon = icon;
        let tip = wide("Newtype 设置"); for (dst, src) in nid.szTip.iter_mut().zip(tip.into_iter()) { *dst = src; }
        if !Shell_NotifyIconW(NIM_ADD, &nid).as_bool() {
            let error = tray_startup_error(&mut tx, "Shell_NotifyIconW(NIM_ADD) failed".into());
            let _ = DestroyWindow(hwnd); TRAY_HWND.store(0, Ordering::Release); return Err(error);
        }
        // The icon is now live and the window exists. Tell TrayController::start
        // immediately, before entering the blocking message loop, so its 5s
        // startup timeout can never take the WM_CLOSE/NIM_DELETE cleanup path
        // for a successfully started tray. .take() makes this a one-shot ack.
        if let Some(sender) = tx.take() {
            let _ = sender.send(Ok(()));
        }
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, None, 0, 0).as_bool() {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
        TRAY_HWND.store(0, Ordering::Release);
        if let Ok(mut cb) = EXIT_CALLBACK.lock() { *cb = None; }
        if let Ok(mut cb) = OVERLAY_CAPTURE_VISIBLE_CALLBACK.lock() { *cb = None; }
        let _ = DestroyWindow(hwnd);
        Ok(())
    }

    unsafe fn remove_nid(hwnd: HWND) {
        let mut nid = NOTIFYICONDATAW::default();
        nid.cbSize = std::mem::size_of::<NOTIFYICONDATAW>() as u32;
        nid.hWnd = hwnd; nid.uID = TRAY_ID;
        let _ = Shell_NotifyIconW(NIM_DELETE, &nid);
    }

    unsafe extern "system" fn tray_window_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| tray_window_proc_inner(hwnd, msg, wparam, lparam))).unwrap_or(LRESULT(0))
    }
    unsafe fn tray_window_proc_inner(hwnd: HWND, msg: u32, _wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        match msg {
            WM_TRAY_CALLBACK => {
                let evt = lparam.0 as u32;
                if evt == WM_RBUTTONUP || evt == WM_CONTEXTMENU { show_tray_menu(hwnd); }
                LRESULT(0)
            }
            WM_CLOSE => { remove_nid(hwnd); let _ = DestroyWindow(hwnd); LRESULT(0) }
            WM_DESTROY => { remove_nid(hwnd); PostQuitMessage(0); LRESULT(0) }
            _ => DefWindowProcW(hwnd, msg, _wparam, lparam),
        }
    }

    unsafe fn append_item(menu: HMENU, flags: MENU_ITEM_FLAGS, id: usize, label: &str) {
        let w = wide(label);
        let _ = AppendMenuW(menu, flags, id, PCWSTR(w.as_ptr()));
    }
    unsafe fn show_tray_menu(hwnd: HWND) {
        let state = load_tray_menu_state(None);
        let Ok(menu) = CreatePopupMenu() else { return; };
        let flags_base = MENU_ITEM_FLAGS(MF_STRING.0 | MF_UNCHECKED.0);
        for (cmd, key, label) in TRAY_TOGGLE_ACTIONS {
            let mut flags = flags_base;
            if state.bool_value(key) == Some(true) { flags = MENU_ITEM_FLAGS(flags.0 | MF_CHECKED.0); }
            if state.field_locked(key) { flags = MENU_ITEM_FLAGS(flags.0 | MF_GRAYED.0); }
            append_item(menu, flags, cmd as usize, label);
        }
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        let sub = match CreatePopupMenu() { Ok(m) => m, Err(_) => { let _ = DestroyMenu(menu); return; } };
        let perm_locked = state.permission_locked();
        for (cmd, mode, label) in TRAY_PERMISSION_ACTIONS {
            let mut flags = MENU_ITEM_FLAGS(MF_STRING.0 | MF_UNCHECKED.0);
            if state.permission_mode == mode { flags = MENU_ITEM_FLAGS(flags.0 | MF_CHECKED.0); }
            if perm_locked { flags = MENU_ITEM_FLAGS(flags.0 | MF_GRAYED.0 | MF_DISABLED.0); }
            append_item(sub, flags, cmd as usize, label);
        }
        let parent_flag = if perm_locked { MENU_ITEM_FLAGS(MF_STRING.0 | MF_GRAYED.0) } else { MENU_ITEM_FLAGS(MF_STRING.0) };
        let parent_label = if perm_locked { "权限模式（只读锁定）" } else { "权限模式" };
        append_item(menu, parent_flag, sub.0 as usize, parent_label);
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        append_item(menu, MF_STRING, TRAY_ACTION_OPEN_SETTINGS as usize, "打开完整设置页…");
        let _ = AppendMenuW(menu, MF_SEPARATOR, 0, PCWSTR::null());
        append_item(menu, MF_STRING, TRAY_ACTION_EXIT as usize, "退出 Newtype 守护进程");
        let _ = SetForegroundWindow(hwnd);
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            let command = TrackPopupMenuEx(menu, (TPM_RIGHTBUTTON | TPM_RETURNCMD).0, pt.x, pt.y, hwnd, None).0 as u32;
            let _ = PostMessageW(Some(hwnd), WM_NULL, WPARAM(0), LPARAM(0));
            if command != 0 { let _ = perform_tray_action(command, &state); }
        }
        let _ = DestroyMenu(menu);
    }

    pub(super) unsafe fn open_browser(url: &str) {
        let op = wide("open"); let file = wide(url);
        let _ = ShellExecuteW(None, PCWSTR(op.as_ptr()), PCWSTR(file.as_ptr()), PCWSTR::null(), PCWSTR::null(), SW_SHOWNORMAL);
    }
    pub(super) unsafe fn request_exit() {
        if let Ok(cb) = EXIT_CALLBACK.lock() { if let Some(f) = cb.clone() { f(); } }
    }
}

#[cfg(windows)]
pub use win32::TrayController;

#[cfg(test)]
mod tests {
    use super::*;

    fn api_state() -> TrayMenuState {
        parse_api_settings_json(r#"{"settings":{"gazeEnabled":false,"gazeSidecarEnabled":true,"reflexInkEnabled":false,"ambientTyping":true,"ambientMouse":false,"ambientClick":true,"permissionMode":"full_access"},"mcpPort":41234,"cliLockedFields":["permissionMode"],"envLockedFields":["ambientTyping"]}"#).unwrap()
    }

    #[test]
    fn tray_menu_command_mapping_and_auto_allow_alias() {
        assert_eq!(TRAY_AUTO_ALLOW_MODE, "full_access");
        assert_eq!(TRAY_AUTO_ALLOW_ALIAS, "auto_allow");
        assert_eq!(permission_mode_for_command(1103), Some("full_access"));
        assert_eq!(toggle_key_for_command(1001), Some("gazeEnabled"));
        assert_eq!(toggle_key_for_command(1007), Some("overlayCaptureVisible"));
        assert_eq!(toggle_key_for_command(9999), None);
        assert!(tray_action_from_command(TRAY_ACTION_OPEN_SETTINGS).is_some());
        assert!(tray_action_from_command(TRAY_ACTION_EXIT).is_some());
        assert!(tray_action_from_command(9999).is_none());
        let state = TrayMenuState::default();
        assert_eq!(tray_action_patch(&state, 1001), Some(serde_json::json!({"gazeEnabled": false})));
        assert_eq!(tray_action_patch(&state, 1007), Some(serde_json::json!({"overlayCaptureVisible": true})));
        assert_eq!(tray_action_patch(&state, 1103), Some(serde_json::json!({"permissionMode": "full_access"})));
        assert_eq!(tray_action_patch(&state, TRAY_ACTION_EXIT), None);
    }

    #[test]
    fn tray_state_parse_and_lock_checks_fail_closed() {
        let state = api_state();
        assert!(!state.gaze_enabled); assert!(state.reflex_ink_enabled == false);
        assert_eq!(state.permission_mode, "full_access"); assert_eq!(state.mcp_port, 41234);
        assert_eq!(state.overlay_capture_visible, false, "missing API field is fail-closed");
        assert!(state.permission_locked());
        assert!(state.field_locked("ambientTyping"));
        assert_eq!(tray_action_patch(&state, 1101), None, "CLI lock is not writable");
        assert_eq!(tray_action_patch(&state, 1004), None, "env lock is not writable");
        assert_eq!(tray_action_patch(&state, 1001), Some(serde_json::json!({"gazeEnabled": true})));
        assert_eq!(parse_api_settings_json("not json"), None);
        assert!(parse_api_settings_json("{}").is_none(), "missing settings object is rejected");
        assert_eq!(TrayMenuState::default().mcp_port, 39271);
        assert_eq!(TrayMenuState::default().overlay_capture_visible, false);
    }

    #[test]
    fn tray_settings_file_roundtrip_atomic_and_bad_file_default() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        assert_eq!(read_tray_settings_file(&path), TrayMenuState::default(), "missing file uses defaults");
        assert!(apply_tray_action_to_file(&path, 1001).unwrap());
        assert_eq!(read_tray_settings_file(&path).gaze_enabled, false);
        assert!(apply_tray_action_to_file(&path, 1004).unwrap());
        assert_eq!(read_tray_settings_file(&path).ambient_typing, false);
        assert!(apply_tray_action_to_file(&path, 1103).unwrap());
        let state = read_tray_settings_file(&path);
        assert_eq!(state.permission_mode, "full_access");
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw.get("version").and_then(Value::as_u64), Some(1));
        assert_eq!(raw.get("gazeEnabled").and_then(Value::as_bool), Some(false));
        assert_eq!(raw.get("mcpPort").and_then(Value::as_u64), Some(39271));
        let names: Vec<String> = fs::read_dir(dir.path()).unwrap().filter_map(|e| e.ok())
            .filter_map(|e| e.file_name().into_string().ok()).collect();
        assert_eq!(names, vec!["settings.json".to_string()], "atomic temp file cleaned up");
        fs::write(&path, "{bad json").unwrap();
        assert_eq!(read_tray_settings_file(&path), TrayMenuState::default());
    }

    #[test]
    fn standalone_capture_toggle_calls_inprocess_setter_and_persists_settings_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("settings.json");
        fs::write(&path, r#"{"version":1,"overlayCaptureVisible":false,"mcpPort":1}"#).unwrap();
        let previous = std::env::var_os("NEWTYPE_DATA_DIR");
        std::env::set_var("NEWTYPE_DATA_DIR", dir.path());
        let state = read_tray_settings_file(&path);
        let calls = Arc::new(Mutex::new(Vec::<bool>::new()));
        let sink = calls.clone();
        let setter: OverlayCaptureVisibleCallback = Arc::new(move |visible| {
            sink.lock().unwrap().push(visible);
            Ok(())
        });
        // Port 1 has no runtime HTTP server in this test -> the standalone path must
        // still call the in-process overlay setter and write settings.json.
        assert!(perform_tray_action_with_capture(1007, &state, Some(&setter)));
        assert_eq!(*calls.lock().unwrap(), vec![true]);
        let raw: Value = serde_json::from_str(&fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(raw.get("overlayCaptureVisible").and_then(Value::as_bool), Some(true));
        assert_eq!(read_tray_settings_file(&path).overlay_capture_visible, true);
        match previous { Some(value) => std::env::set_var("NEWTYPE_DATA_DIR", value), None => std::env::remove_var("NEWTYPE_DATA_DIR") }
    }

    #[test]
    fn tray_env_switch_safely_disables_headless_or_test_hosts() {
        assert!(!tray_enabled_from_vars(Some("1"), None));
        assert!(!tray_enabled_from_vars(Some("true"), None));
        assert!(!tray_enabled_from_vars(None, Some("0")));
        assert!(!tray_enabled_from_vars(None, Some("off")));
        assert!(tray_enabled_from_vars(None, None));
        assert!(tray_enabled_from_vars(Some("0"), Some("on")));
    }

    #[test]
    fn tray_startup_ack_precedes_message_loop_and_timeout_does_not_delete_icon() {
        let (tx, rx) = std::sync::mpsc::sync_channel::<Result<(), String>>(1);
        let mut tx = Some(tx);
        let mut timed_out = false;
        let mut icon_removed_by_timeout = false;

        // Mirrors tray_thread_main immediately after a successful NIM_ADD and
        // before GetMessageW: consume the one-shot sender with Ok.
        if let Some(sender) = tx.take() {
            let _ = sender.send(Ok(()));
        }
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(Ok(())) => {}
            Ok(Err(error)) => panic!("unexpected tray startup error: {error}"),
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                timed_out = true;
                // This is the branch in TrayController::start that posts WM_CLOSE
                // and removes the just-added tray icon after 5 seconds.
                icon_removed_by_timeout = true;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => {
                panic!("tray startup sender disconnected before ack")
            }
        }
        assert!(!timed_out, "startup ack must return before the 5s timeout");
        assert!(!icon_removed_by_timeout, "timeout cleanup must not delete a successfully-added tray icon");
        assert!(tx.is_none(), "the startup sender must be consumed exactly once");
        assert!(rx.try_recv().is_err(), "no duplicate ack is sent after the message loop");

        // Guard the actual ordering in tray_thread_main, not just the channel model.
        let source = include_str!("tray.rs");
        let add = source.find("Shell_NotifyIconW(NIM_ADD, &nid)").expect("NIM_ADD call");
        let ack = source.find("sender.send(Ok(()))").expect("startup ack send");
        let loop_start = source.find("while GetMessageW").expect("message loop");
        assert!(add < ack && ack < loop_start, "startup ack must be sent after NIM_ADD success and before GetMessageW");
        assert!(source.contains("unsafe { tray_thread_main(tx) }"), "tx must be passed into tray_thread_main");
    }
}
