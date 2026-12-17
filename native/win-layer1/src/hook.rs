//! P3-2 whitelisted in-game overlay via `hudhook` (DirectX 11 / 12, OpenGL 3).
//!
//! The daemon never hooks render loops itself: it injects the
//! `inframe-game-overlay` DLL (`native/game-overlay`, built with `hudhook`)
//! into an explicitly whitelisted game process, publishes overlay content
//! through a named file mapping and asks the DLL to eject through a named
//! event. Everything fails closed:
//! - no whitelist entry / no `INFRAME_GAME_OVERLAY_WHITELIST` → `HOOK_NOT_WHITELISTED`
//! - no `INFRAME_GAME_OVERLAY_DLL` or missing file → `HOOK_DLL_MISSING`
//! - process not running → `HOOK_PROCESS_NOT_FOUND`
//! - injection failure (open/write/remote thread/LoadLibrary) → `HOOK_INJECT_FAILED`

use serde::Serialize;
use std::path::{Path, PathBuf};

/// File mapping the overlay DLL reads (`local\` namespace, same session).
pub const STATE_MAPPING_NAME: &str = "Local\\InframeOverlayState";
/// Auto-reset event that tells the injected DLL to call `hudhook::eject()`.
pub const STOP_EVENT_NAME: &str = "Local\\InframeOverlayStop";
/// Comma-separated executable names allowed for injection (default empty = deny all).
pub const WHITELIST_ENV: &str = "INFRAME_GAME_OVERLAY_WHITELIST";
/// Path to `inframe_game_overlay.dll` (or the game-overlay cdylib build output).
pub const DLL_ENV: &str = "INFRAME_GAME_OVERLAY_DLL";
/// Shared mapping where the injected DLL publishes render-loop counters.
pub const HEARTBEAT_MAPPING_NAME: &str = "Local\\InframeOverlayHeartbeat";

/// Must stay byte-identical with `native/game-overlay/src/lib.rs`.
pub const STATE_MAGIC: u32 = 0x494E_4652; // "INFR"
pub const STATE_VERSION: u32 = 1;
pub const TEXT_CAPACITY: usize = 240;

/// Shared overlay payload. `repr(C)` so both processes agree on every offset.
#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OverlayState {
    pub magic: u32,
    pub version: u32,
    /// 0 hides the overlay, non-zero shows it.
    pub enabled: u32,
    pub text_len: u32,
    pub text: [u8; TEXT_CAPACITY],
    pub box_x: i32,
    pub box_y: i32,
    pub box_w: i32,
    pub box_h: i32,
}

impl OverlayState {
    pub const SIZE: usize = std::mem::size_of::<Self>();

    pub fn hidden() -> Self {
        Self {
            magic: STATE_MAGIC,
            version: STATE_VERSION,
            enabled: 0,
            text_len: 0,
            text: [0; TEXT_CAPACITY],
            box_x: 0,
            box_y: 0,
            box_w: 0,
            box_h: 0,
        }
    }

    /// Builds a payload from a text line and an optional highlight box. Text is
    /// truncated on a UTF-8 char boundary to fit `TEXT_CAPACITY`.
    pub fn build(enabled: bool, text: &str, highlight: Option<[i32; 4]>) -> Self {
        let mut state = Self::hidden();
        state.enabled = u32::from(enabled);
        let mut bytes = text.as_bytes();
        if bytes.len() > TEXT_CAPACITY {
            let mut end = TEXT_CAPACITY;
            while end > 0 && !text.is_char_boundary(end) {
                end -= 1;
            }
            bytes = &bytes[..end];
        }
        state.text[..bytes.len()].copy_from_slice(bytes);
        state.text_len = bytes.len() as u32;
        if let Some([x, y, w, h]) = highlight {
            state.box_x = x;
            state.box_y = y;
            state.box_w = w;
            state.box_h = h;
        }
        state
    }

    pub fn text(&self) -> Option<&str> {
        if self.magic != STATE_MAGIC || self.version != STATE_VERSION {
            return None;
        }
        let len = (self.text_len as usize).min(TEXT_CAPACITY);
        std::str::from_utf8(&self.text[..len]).ok()
    }
}

/// Render-loop heartbeat written by the injected overlay DLL. Must stay
/// byte-identical with `OverlayHeartbeat` in `native/game-overlay`.
pub const HEARTBEAT_MAGIC: u32 = 0x494E_4648; // "INFH"
pub const HEARTBEAT_VERSION: u32 = 1;

#[repr(C)]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct OverlayHeartbeat {
    pub magic: u32,
    pub version: u32,
    pub render_frames: u32,
    pub visible_frames: u32,
    pub text_len: u32,
    pub box_x: i32,
    pub box_y: i32,
    pub box_w: i32,
    pub box_h: i32,
}

impl OverlayHeartbeat {
    pub const SIZE: usize = std::mem::size_of::<Self>();

    pub fn initialized() -> Self {
        Self { magic: HEARTBEAT_MAGIC, version: HEARTBEAT_VERSION, ..Default::default() }
    }
}

/// `Local\InframeOverlayConfig` — backend selection published before injection.
pub const CONFIG_MAPPING_NAME: &str = "Local\\InframeOverlayConfig";
pub const CONFIG_MAGIC: u32 = 0x494E_4643; // "INFC"
pub const CONFIG_VERSION: u32 = 1;
pub const API_NONE: u32 = 0;
pub const API_DX11: u32 = 1;
pub const API_DX12: u32 = 2;
pub const API_OPENGL3: u32 = 3;
/// Optional env override (`dx11` | `dx12` | `opengl3`) for the backend choice.
pub const API_ENV: &str = "INFRAME_GAME_OVERLAY_API";

#[repr(C)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct OverlayConfig {
    pub magic: u32,
    pub version: u32,
    pub api: u32,
}

impl OverlayConfig {
    pub const SIZE: usize = std::mem::size_of::<Self>();
}

pub fn api_name(api: u32) -> &'static str {
    match api {
        API_DX11 => "dx11",
        API_DX12 => "dx12",
        API_OPENGL3 => "opengl3",
        _ => "none",
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum HookError {
    NotWhitelisted(String),
    ProcessNotFound(String),
    DllMissing(String),
    InjectFailed(String),
    NotAttached,
}

impl HookError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotWhitelisted(_) => "HOOK_NOT_WHITELISTED",
            Self::ProcessNotFound(_) => "HOOK_PROCESS_NOT_FOUND",
            Self::DllMissing(_) => "HOOK_DLL_MISSING",
            Self::InjectFailed(_) => "HOOK_INJECT_FAILED",
            Self::NotAttached => "HOOK_NOT_ATTACHED",
        }
    }
}

impl std::fmt::Display for HookError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::NotWhitelisted(name) => write!(
                f,
                "process `{name}` is not in {WHITELIST_ENV}; refusing to inject"
            ),
            Self::ProcessNotFound(name) => write!(f, "no running process matches `{name}`"),
            Self::DllMissing(detail) => write!(
                f,
                "game overlay DLL is unavailable ({detail}); set {DLL_ENV} to inframe_game_overlay.dll"
            ),
            Self::InjectFailed(detail) => write!(f, "overlay injection failed: {detail}"),
            Self::NotAttached => write!(f, "no game overlay session is attached"),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HookStatus {
    pub attached: bool,
    pub pid: Option<u32>,
    pub process_name: Option<String>,
    pub whitelist: Vec<String>,
    pub dll_path: Option<String>,
    pub last_error: Option<String>,
    /// Backend selected for the injected process (dx11 / dx12 / opengl3).
    pub graphics_api: Option<String>,
    /// Hooked render passes observed inside the injected process (0 while detached).
    pub render_frames: u32,
    /// Render passes that drew a visible overlay state.
    pub visible_frames: u32,
    /// Text length read by the DLL on the most recent visible render pass.
    pub last_text_len: u32,
}

/// Lowercase, trimmed executable name without a trailing `.exe`.
pub fn normalize_exe(name: &str) -> String {
    let lower = name.trim().to_ascii_lowercase();
    lower.strip_suffix(".exe").unwrap_or(&lower).to_string()
}

fn parse_whitelist(raw: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for part in raw.split(',') {
        let normalized = normalize_exe(part);
        if !normalized.is_empty() && !out.contains(&normalized) {
            out.push(normalized);
        }
    }
    out
}

#[cfg(windows)]
mod imp {
    use super::*;
    use std::ffi::c_void;
    use windows::core::{s, w, PCWSTR};
    use windows::Win32::Foundation::{
        CloseHandle, BOOL, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0,
    };
    use windows::Win32::System::Diagnostics::Debug::WriteProcessMemory;
    use windows::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, Process32FirstW, Process32NextW,
        MODULEENTRY32W, PROCESSENTRY32W, TH32CS_SNAPMODULE, TH32CS_SNAPMODULE32,
        TH32CS_SNAPPROCESS,
    };
    use windows::Win32::System::LibraryLoader::{GetModuleHandleW, GetProcAddress};
    use windows::Win32::System::Memory::{
        CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, VirtualAllocEx, VirtualFreeEx,
        FILE_MAP_ALL_ACCESS, MEMORY_MAPPED_VIEW_ADDRESS, MEM_COMMIT, MEM_RELEASE, MEM_RESERVE,
        PAGE_READWRITE,
    };
    use windows::Win32::System::Threading::{
        CreateEventW, CreateRemoteThread, GetExitCodeThread, OpenProcess, SetEvent,
        WaitForSingleObject, LPTHREAD_START_ROUTINE, PROCESS_CREATE_THREAD,
        PROCESS_QUERY_INFORMATION, PROCESS_VM_OPERATION, PROCESS_VM_READ, PROCESS_VM_WRITE,
    };

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn find_process(target: &str) -> Option<(u32, String)> {
        let target = normalize_exe(target);
        if target.is_empty() {
            return None;
        }
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0).ok()?;
            let mut entry = PROCESSENTRY32W {
                dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
                ..Default::default()
            };
            let mut res = Process32FirstW(snapshot, &mut entry);
            let mut found = None;
            while res.is_ok() {
                let len = entry
                    .szExeFile
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szExeFile.len());
                let name = String::from_utf16_lossy(&entry.szExeFile[..len]);
                if normalize_exe(&name) == target {
                    found = Some((entry.th32ProcessID, name));
                    break;
                }
                res = Process32NextW(snapshot, &mut entry);
            }
            let _ = CloseHandle(snapshot);
            found
        }
    }

    fn process_module_names(pid: u32) -> Vec<String> {
        unsafe {
            let Ok(snapshot) =
                CreateToolhelp32Snapshot(TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32, pid)
            else {
                return Vec::new();
            };
            let mut entry = MODULEENTRY32W {
                dwSize: std::mem::size_of::<MODULEENTRY32W>() as u32,
                ..Default::default()
            };
            let mut names = Vec::new();
            let mut ok = Module32FirstW(snapshot, &mut entry).is_ok();
            while ok {
                let len = entry
                    .szModule
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szModule.len());
                names.push(String::from_utf16_lossy(&entry.szModule[..len]).to_ascii_lowercase());
                ok = Module32NextW(snapshot, &mut entry).is_ok();
            }
            let _ = CloseHandle(snapshot);
            names
        }
    }

    /// Picks the single hudhook backend that matches the graphics DLL the
    /// target process has already loaded, since hudhook 0.9.x DX11 and DX12
    /// backends share the `IDXGISwapChain::Present` detour address.
    fn select_overlay_api(pid: u32) -> (u32, &'static str) {
        if let Ok(override_api) = std::env::var(API_ENV) {
            match override_api.trim().to_ascii_lowercase().as_str() {
                "dx11" => return (API_DX11, "dx11"),
                "dx12" => return (API_DX12, "dx12"),
                "opengl3" => return (API_OPENGL3, "opengl3"),
                _ => {}
            }
        }
        let modules = process_module_names(pid);
        let has = |needle: &str| modules.iter().any(|m| m == needle);
        if has("d3d12.dll") {
            (API_DX12, "dx12")
        } else if has("d3d11.dll") {
            (API_DX11, "dx11")
        } else if has("opengl32.dll") {
            (API_OPENGL3, "opengl3")
        } else {
            (API_NONE, "none")
        }
    }

    fn inject_dll(pid: u32, dll: &Path) -> Result<(), String> {
        let path = wide(&dll.to_string_lossy());
        let bytes = path.len() * std::mem::size_of::<u16>();
        unsafe {
            let process = OpenProcess(
                PROCESS_CREATE_THREAD
                    | PROCESS_QUERY_INFORMATION
                    | PROCESS_VM_OPERATION
                    | PROCESS_VM_WRITE
                    | PROCESS_VM_READ,
                false,
                pid,
            )
            .map_err(|e| format!("OpenProcess: {e}"))?;

            let remote = VirtualAllocEx(
                process,
                None,
                bytes,
                MEM_COMMIT | MEM_RESERVE,
                PAGE_READWRITE,
            );
            if remote.is_null() {
                let _ = CloseHandle(process);
                return Err("VirtualAllocEx returned null".into());
            }

            let result = (|| -> Result<(), String> {
                WriteProcessMemory(
                    process,
                    remote as *const c_void,
                    path.as_ptr() as *const c_void,
                    bytes,
                    None,
                )
                .map_err(|e| format!("WriteProcessMemory: {e}"))?;

                let kernel = GetModuleHandleW(w!("kernel32.dll"))
                    .map_err(|e| format!("GetModuleHandleW: {e}"))?;
                let load_library =
                    GetProcAddress(kernel, s!("LoadLibraryW")).ok_or("GetProcAddress(LoadLibraryW) failed")?;
                let start: LPTHREAD_START_ROUTINE = Some(std::mem::transmute(load_library));

                let thread = CreateRemoteThread(
                    process,
                    None,
                    0,
                    start,
                    Some(remote as *const c_void),
                    0,
                    None,
                )
                .map_err(|e| format!("CreateRemoteThread: {e}"))?;

                let wait = WaitForSingleObject(thread, 5000);
                let mut module = 0u32;
                let exit = GetExitCodeThread(thread, &mut module as *mut u32);
                let _ = CloseHandle(thread);
                if wait != WAIT_OBJECT_0 {
                    return Err("LoadLibraryW did not finish within 5000ms".into());
                }
                exit.map_err(|e| format!("GetExitCodeThread: {e}"))?;
                if module == 0 {
                    return Err("LoadLibraryW returned a null module handle".into());
                }
                Ok(())
            })();

            let _ = VirtualFreeEx(process, remote, 0, MEM_RELEASE);
            let _ = CloseHandle(process);
            result
        }
    }

    struct OverlaySession {
        pid: u32,
        process_name: String,
        mapping: HANDLE,
        view: MEMORY_MAPPED_VIEW_ADDRESS,
        heartbeat_mapping: HANDLE,
        heartbeat_view: MEMORY_MAPPED_VIEW_ADDRESS,
        config_mapping: HANDLE,
        config_view: MEMORY_MAPPED_VIEW_ADDRESS,
        api: u32,
        stop_event: HANDLE,
    }

    impl OverlaySession {
        fn open(pid: u32, process_name: String, api: u32) -> Result<Self, String> {
            unsafe {
                let create_mapping = |name: &str, size: usize| -> Result<(HANDLE, MEMORY_MAPPED_VIEW_ADDRESS), String> {
                    let wide_name = wide(name);
                    let mapping = CreateFileMappingW(
                        INVALID_HANDLE_VALUE,
                        None,
                        PAGE_READWRITE,
                        0,
                        size as u32,
                        PCWSTR(wide_name.as_ptr()),
                    )
                    .map_err(|e| format!("CreateFileMappingW({name}): {e}"))?;
                    let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, size);
                    if view.Value.is_null() {
                        let _ = CloseHandle(mapping);
                        return Err(format!("MapViewOfFile({name}) returned a null view"));
                    }
                    Ok((mapping, view))
                };

                let (mapping, view) = create_mapping(STATE_MAPPING_NAME, OverlayState::SIZE)?;
                let stop_name = wide(STOP_EVENT_NAME);
                let stop_event = match CreateEventW(
                    None,
                    BOOL::from(false),
                    BOOL::from(false),
                    PCWSTR(stop_name.as_ptr()),
                ) {
                    Ok(event) => event,
                    Err(e) => {
                        let _ = UnmapViewOfFile(view);
                        let _ = CloseHandle(mapping);
                        return Err(format!("CreateEventW: {e}"));
                    }
                };
                let (heartbeat_mapping, heartbeat_view) =
                    match create_mapping(HEARTBEAT_MAPPING_NAME, OverlayHeartbeat::SIZE) {
                        Ok(pair) => pair,
                        Err(e) => {
                            let _ = UnmapViewOfFile(view);
                            let _ = CloseHandle(mapping);
                            let _ = CloseHandle(stop_event);
                            return Err(e);
                        }
                    };
                let (config_mapping, config_view) =
                    match create_mapping(CONFIG_MAPPING_NAME, OverlayConfig::SIZE) {
                        Ok(pair) => pair,
                        Err(e) => {
                            let _ = UnmapViewOfFile(heartbeat_view);
                            let _ = CloseHandle(heartbeat_mapping);
                            let _ = UnmapViewOfFile(view);
                            let _ = CloseHandle(mapping);
                            let _ = CloseHandle(stop_event);
                            return Err(e);
                        }
                    };
                let session = Self {
                    pid,
                    process_name,
                    mapping,
                    view,
                    heartbeat_mapping,
                    heartbeat_view,
                    config_mapping,
                    config_view,
                    api,
                    stop_event,
                };
                session.publish(&OverlayState::hidden());
                session.reset_heartbeat();
                session.publish_config();
                Ok(session)
            }
        }

        fn publish_config(&self) {
            let config = OverlayConfig { magic: CONFIG_MAGIC, version: CONFIG_VERSION, api: self.api };
            unsafe {
                std::ptr::write_volatile(self.config_view.Value as *mut OverlayConfig, config);
            }
        }

        fn publish(&self, state: &OverlayState) {
            unsafe {
                std::ptr::write_volatile(self.view.Value as *mut OverlayState, *state);
            }
        }

        fn reset_heartbeat(&self) {
            unsafe {
                std::ptr::write_volatile(
                    self.heartbeat_view.Value as *mut OverlayHeartbeat,
                    OverlayHeartbeat::initialized(),
                );
            }
        }

        fn heartbeat(&self) -> OverlayHeartbeat {
            let hb = unsafe {
                std::ptr::read_volatile(self.heartbeat_view.Value as *const OverlayHeartbeat)
            };
            if hb.magic == HEARTBEAT_MAGIC && hb.version == HEARTBEAT_VERSION {
                hb
            } else {
                OverlayHeartbeat::default()
            }
        }
    }

    impl Drop for OverlaySession {
        fn drop(&mut self) {
            unsafe {
                // Wake the injected DLL's render loop so it calls hudhook::eject().
                let _ = SetEvent(self.stop_event);
                let _ = UnmapViewOfFile(self.view);
                let _ = CloseHandle(self.mapping);
                let _ = UnmapViewOfFile(self.heartbeat_view);
                let _ = CloseHandle(self.heartbeat_mapping);
                let _ = UnmapViewOfFile(self.config_view);
                let _ = CloseHandle(self.config_mapping);
                let _ = CloseHandle(self.stop_event);
            }
        }
    }

    pub struct GameOverlay {
        whitelist: Vec<String>,
        dll_path: Option<PathBuf>,
        session: Option<OverlaySession>,
        last_error: Option<String>,
    }

    impl GameOverlay {
        pub fn from_env() -> Self {
            let whitelist = parse_whitelist(&std::env::var(WHITELIST_ENV).unwrap_or_default());
            let dll_path = std::env::var(DLL_ENV)
                .ok()
                .map(|p| p.trim().to_string())
                .filter(|p| !p.is_empty())
                .map(PathBuf::from);
            Self { whitelist, dll_path, session: None, last_error: None }
        }

        pub fn with_config(whitelist: Vec<String>, dll_path: Option<PathBuf>) -> Self {
            let mut normalized: Vec<String> = Vec::new();
            for item in whitelist {
                let n = normalize_exe(&item);
                if !n.is_empty() && !normalized.contains(&n) {
                    normalized.push(n);
                }
            }
            Self { whitelist: normalized, dll_path, session: None, last_error: None }
        }

        pub fn is_whitelisted(&self, process_name: &str) -> bool {
            let n = normalize_exe(process_name);
            !n.is_empty() && self.whitelist.iter().any(|w| w == &n)
        }

        pub fn status(&self) -> HookStatus {
            let heartbeat = self
                .session
                .as_ref()
                .map(|s| s.heartbeat())
                .unwrap_or_default();
            HookStatus {
                attached: self.session.is_some(),
                pid: self.session.as_ref().map(|s| s.pid),
                process_name: self.session.as_ref().map(|s| s.process_name.clone()),
                whitelist: self.whitelist.clone(),
                dll_path: self.dll_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
                last_error: self.last_error.clone(),
                graphics_api: self.session.as_ref().map(|s| api_name(s.api).to_string()),
                render_frames: heartbeat.render_frames,
                visible_frames: heartbeat.visible_frames,
                last_text_len: heartbeat.text_len,
            }
        }

        pub fn attach(&mut self, process_name: &str) -> Result<HookStatus, HookError> {
            if self.session.is_some() {
                return Ok(self.status());
            }
            match self.attach_inner(process_name) {
                Ok(()) => {
                    self.last_error = None;
                    Ok(self.status())
                }
                Err(err) => {
                    self.last_error = Some(err.to_string());
                    Err(err)
                }
            }
        }

        fn attach_inner(&mut self, process_name: &str) -> Result<(), HookError> {
            if !self.is_whitelisted(process_name) {
                return Err(HookError::NotWhitelisted(process_name.to_string()));
            }
            let dll = match &self.dll_path {
                Some(path) if path.is_file() => path.clone(),
                Some(path) => {
                    return Err(HookError::DllMissing(format!(
                        "{} does not exist",
                        path.to_string_lossy()
                    )))
                }
                None => return Err(HookError::DllMissing(format!("{DLL_ENV} is not set"))),
            };
            let (pid, actual_name) =
                find_process(process_name).ok_or_else(|| HookError::ProcessNotFound(process_name.to_string()))?;
            let (api, _) = select_overlay_api(pid);
            if api == API_NONE {
                return Err(HookError::InjectFailed(format!(
                    "no supported graphics module (d3d12.dll/d3d11.dll/opengl32.dll) loaded in `{actual_name}`; set {API_ENV} to override"
                )));
            }
            // Publish state/heartbeat/config before injection so the DLL's
            // DllMain thread reads the selected backend immediately.
            let session = OverlaySession::open(pid, actual_name.clone(), api)
                .map_err(HookError::InjectFailed)?;
            if let Err(err) = inject_dll(pid, &dll) {
                drop(session);
                return Err(HookError::InjectFailed(err));
            }
            self.session = Some(session);
            Ok(())
        }

        /// Publishes overlay content to the attached process. `highlight` is
        /// `[x, y, width, height]` in game client pixels; `[_, _, 0, 0]` hides it.
        pub fn set_overlay(
            &mut self,
            enabled: bool,
            text: &str,
            highlight: Option<[i32; 4]>,
        ) -> Result<usize, HookError> {
            let session = self.session.as_ref().ok_or(HookError::NotAttached)?;
            let state = OverlayState::build(enabled, text, highlight);
            session.publish(&state);
            Ok(state.text_len as usize)
        }

        pub fn detach(&mut self) -> HookStatus {
            if let Some(session) = self.session.take() {
                drop(session);
            }
            self.last_error = None;
            self.status()
        }
    }
}

#[cfg(not(windows))]
mod imp {
    use super::*;

    pub struct GameOverlay {
        whitelist: Vec<String>,
        dll_path: Option<PathBuf>,
        last_error: Option<String>,
    }

    impl GameOverlay {
        pub fn from_env() -> Self {
            Self::with_config(
                parse_whitelist(&std::env::var(WHITELIST_ENV).unwrap_or_default()),
                std::env::var(DLL_ENV).ok().map(PathBuf::from),
            )
        }

        pub fn with_config(whitelist: Vec<String>, dll_path: Option<PathBuf>) -> Self {
            let whitelist = whitelist
                .into_iter()
                .map(|w| normalize_exe(&w))
                .filter(|w| !w.is_empty())
                .collect();
            Self { whitelist, dll_path, last_error: None }
        }

        pub fn is_whitelisted(&self, process_name: &str) -> bool {
            let n = normalize_exe(process_name);
            self.whitelist.iter().any(|w| w == &n)
        }

        pub fn status(&self) -> HookStatus {
            HookStatus {
                attached: false,
                pid: None,
                process_name: None,
                whitelist: self.whitelist.clone(),
                dll_path: self.dll_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
                last_error: self.last_error.clone(),
                graphics_api: None,
                render_frames: 0,
                visible_frames: 0,
                last_text_len: 0,
            }
        }

        pub fn attach(&mut self, _process_name: &str) -> Result<HookStatus, HookError> {
            Err(HookError::InjectFailed("game overlay requires Windows".into()))
        }

        pub fn set_overlay(&mut self, _enabled: bool, _text: &str, _highlight: Option<[i32; 4]>) -> Result<usize, HookError> {
            Err(HookError::NotAttached)
        }

        pub fn detach(&mut self) -> HookStatus {
            self.status()
        }
    }
}

pub use imp::GameOverlay;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_state_layout_matches_the_overlay_dll() {
        assert_eq!(OverlayState::SIZE, 272);
        assert_eq!(std::mem::offset_of!(OverlayState, text), 16);
        assert_eq!(std::mem::offset_of!(OverlayState, box_x), 256);
    }

    #[test]
    fn overlay_config_layout_matches_the_overlay_dll() {
        assert_eq!(OverlayConfig::SIZE, 12);
        assert_eq!(std::mem::offset_of!(OverlayConfig, api), 8);
        assert_eq!(api_name(API_DX11), "dx11");
        assert_eq!(api_name(API_DX12), "dx12");
        assert_eq!(api_name(API_OPENGL3), "opengl3");
    }

    #[test]
    fn heartbeat_layout_matches_the_overlay_dll() {
        assert_eq!(OverlayHeartbeat::SIZE, 36);
        assert_eq!(std::mem::offset_of!(OverlayHeartbeat, render_frames), 8);
        assert_eq!(std::mem::offset_of!(OverlayHeartbeat, box_x), 20);
    }

    #[test]
    fn overlay_state_truncates_text_on_a_char_boundary() {
        let long = "界".repeat(100); // 300 UTF-8 bytes > 240 capacity
        let state = OverlayState::build(true, &long, Some([1, 2, 3, 4]));
        assert_eq!(state.enabled, 1);
        assert!(state.text_len as usize <= TEXT_CAPACITY);
        assert_eq!(state.text_len, 240);
        assert_eq!(state.text().unwrap().chars().count(), 80);
        assert_eq!((state.box_x, state.box_y, state.box_w, state.box_h), (1, 2, 3, 4));

        let hidden = OverlayState::build(false, "x", None);
        assert_eq!(hidden.enabled, 0);
        assert_eq!(hidden.text(), Some("x"));
        assert_eq!(hidden.box_h, 0);
    }

    #[test]
    fn whitelist_normalizes_exe_names_and_denies_by_default() {
        assert_eq!(normalize_exe("  Game.EXE "), "game");
        assert_eq!(normalize_exe("eldenring.exe"), "eldenring");
        let overlay = GameOverlay::with_config(vec!["Game.exe".into(), " game ".into()], None);
        assert_eq!(overlay.status().whitelist, vec!["game".to_string()]);
        assert!(overlay.is_whitelisted("game"));
        assert!(overlay.is_whitelisted("GAME.EXE"));
        assert!(!overlay.is_whitelisted("notepad.exe"));
        assert!(!overlay.is_whitelisted(""));

        let mut empty = GameOverlay::with_config(vec![], None);
        assert!(!empty.is_whitelisted("game"));
        let err = empty.attach("game").unwrap_err();
        assert_eq!(err.code(), "HOOK_NOT_WHITELISTED");
    }

    #[test]
    fn attach_fails_closed_with_typed_codes_and_records_last_error() {
        let mut overlay = GameOverlay::with_config(vec!["inframe-no-such-game-xyz".into()], None);
        let err = overlay.attach("inframe-no-such-game-xyz.exe").unwrap_err();
        assert_eq!(err.code(), "HOOK_DLL_MISSING");
        let status = overlay.status();
        assert!(!status.attached);
        assert!(status.last_error.as_deref().unwrap_or("").contains(DLL_ENV));

        let missing_dll = std::env::temp_dir().join("inframe-definitely-missing-overlay.dll");
        let mut overlay = GameOverlay::with_config(
            vec!["inframe-no-such-game-xyz".into()],
            Some(missing_dll),
        );
        let err = overlay.attach("inframe-no-such-game-xyz").unwrap_err();
        assert_eq!(err.code(), "HOOK_DLL_MISSING");

        // A real (existing) DLL path: the whitelist passes and the injector is
        // reached; with no matching process running it fails before any injection.
        let dll = std::env::current_exe().expect("current exe");
        let mut overlay = GameOverlay::with_config(
            vec!["inframe-no-such-game-xyz".into()],
            Some(dll),
        );
        let err = overlay.attach("inframe-no-such-game-xyz").unwrap_err();
        assert_eq!(err.code(), "HOOK_PROCESS_NOT_FOUND");
        assert!(!overlay.status().attached);

        let err = overlay.set_overlay(true, "hi", None).unwrap_err();
        assert_eq!(err.code(), "HOOK_NOT_ATTACHED");
        assert!(!overlay.detach().attached);
    }

    #[cfg(windows)]
    #[test]
    fn shared_state_mapping_round_trips_between_daemon_and_overlay_layout() {
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
        use windows::Win32::System::Memory::{
            CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS,
            PAGE_READWRITE,
        };
        let name: Vec<u16> = "Local\\InframeOverlayStateTest"
            .encode_utf16()
            .chain(std::iter::once(0))
            .collect();
        unsafe {
            let mapping = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                None,
                PAGE_READWRITE,
                0,
                OverlayState::SIZE as u32,
                PCWSTR(name.as_ptr()),
            )
            .expect("create mapping");
            let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, OverlayState::SIZE);
            assert!(!view.Value.is_null());
            let state = OverlayState::build(true, "press E to interact", Some([10, 20, 30, 40]));
            std::ptr::write_volatile(view.Value as *mut OverlayState, state);
            let read_back = std::ptr::read_volatile(view.Value as *const OverlayState);
            assert_eq!(read_back.magic, STATE_MAGIC);
            assert_eq!(read_back.text(), Some("press E to interact"));
            assert_eq!((read_back.box_x, read_back.box_w), (10, 30));
            let _ = UnmapViewOfFile(view);
            let _ = CloseHandle(mapping);
        }
    }

    #[cfg(windows)]
    fn module_loaded_by(pid: u32, needle: &str) -> bool {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Module32FirstW, Module32NextW, MODULEENTRY32W,
            TH32CS_SNAPMODULE, TH32CS_SNAPMODULE32,
        };
        let needle = needle.to_ascii_lowercase();
        unsafe {
            let snapshot = match CreateToolhelp32Snapshot(
                TH32CS_SNAPMODULE | TH32CS_SNAPMODULE32,
                pid,
            ) {
                Ok(h) => h,
                Err(_) => return false,
            };
            let mut entry = MODULEENTRY32W {
                dwSize: std::mem::size_of::<MODULEENTRY32W>() as u32,
                ..Default::default()
            };
            let mut found = false;
            let mut ok = Module32FirstW(snapshot, &mut entry).is_ok();
            while ok {
                let len = entry
                    .szModule
                    .iter()
                    .position(|&c| c == 0)
                    .unwrap_or(entry.szModule.len());
                let name = String::from_utf16_lossy(&entry.szModule[..len]);
                if name.to_ascii_lowercase().contains(&needle) {
                    found = true;
                    break;
                }
                ok = Module32NextW(snapshot, &mut entry).is_ok();
            }
            let _ = CloseHandle(snapshot);
            found
        }
    }

    /// P3-2 live E2E: inject the `hudhook` overlay DLL into a real D3D11
    /// swapchain process, prove the hooked Present executes the imgui render
    /// loop and reads the published state, then request eject and prove the
    /// DLL unloads while the host process keeps running and presenting.
    ///
    /// Requires the fixture binary (`src/bin/dx11_fixture.rs`) and
    /// `native/game-overlay` DLL to be built first:
    ///   cargo build --bin inframe-dx11-fixture
    ///   (cd ../game-overlay && cargo build)
    #[cfg(windows)]
    #[test]
    #[ignore = "requires built inframe-dx11-fixture.exe and inframe_game_overlay.dll"]
    fn live_game_overlay_dx11_inject_render_eject() {
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn find_up(start: &std::path::Path, rel: &str) -> Option<std::path::PathBuf> {
            start
                .ancestors()
                .take(12)
                .map(|dir| dir.join(rel))
                .find(|candidate| candidate.is_file())
        }
        let current = std::env::current_exe().expect("current_exe");
        let exe_dir = current.parent().expect("exe dir");
        let fixture = find_up(exe_dir, "inframe-dx11-fixture.exe")
            .expect("locate inframe-dx11-fixture.exe under target/debug");
        let dll = find_up(exe_dir, "game-overlay/target/debug/inframe_game_overlay.dll")
            .expect("locate game-overlay DLL under native/game-overlay/target/debug");
        assert!(fixture.is_file(), "build the fixture first: {}", fixture.display());
        assert!(dll.is_file(), "build the overlay DLL first: {}", dll.display());

        let child = Command::new(&fixture)
            .env("INFRAME_FIXTURE_MS", "25000")
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn dx11 fixture");
        let pid = child.id();
        let mut guard = ChildGuard(child);

        // Give the fixture time to create its window, D3D11 device and swapchain.
        std::thread::sleep(Duration::from_millis(1500));

        let mut overlay = GameOverlay::with_config(
            vec!["inframe-dx11-fixture.exe".into()],
            Some(dll.clone()),
        );
        let status = overlay.attach("inframe-dx11-fixture").expect("attach overlay");
        assert!(status.attached);
        assert_eq!(status.pid, Some(pid));

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut frames = 0u32;
        while Instant::now() < deadline {
            frames = overlay.status().render_frames;
            if frames > 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(frames > 0, "hooked Present never ran the imgui render loop");

        let text = "inframe overlay probe";
        let published = overlay
            .set_overlay(true, text, Some([20, 30, 120, 40]))
            .expect("publish overlay state");
        assert_eq!(published, text.len());
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut visible = 0u32;
        let mut last_len = 0u32;
        while Instant::now() < deadline {
            let s = overlay.status();
            visible = s.visible_frames;
            last_len = s.last_text_len;
            if visible > 0 && last_len == text.len() as u32 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(visible > 0, "DLL never rendered a visible overlay state");
        assert_eq!(last_len, text.len() as u32, "DLL read the wrong HUD text length");

        let before_detach = overlay.status();
        assert!(module_loaded_by(pid, "inframe_game_overlay.dll"));
        let detached = overlay.detach();
        assert!(!detached.attached);
        assert_eq!(detached.render_frames, 0);

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut unloaded = false;
        while Instant::now() < deadline {
            if !module_loaded_by(pid, "inframe_game_overlay.dll") {
                unloaded = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(unloaded, "overlay DLL was not unloaded after hook/detach");
        std::thread::sleep(Duration::from_millis(300));
        let still_running = guard.0.try_wait().expect("try_wait").is_none();
        assert!(still_running, "host process exited after overlay ejection");
        println!(
            "INFRAME_GAME_OVERLAY_E2E pid={pid} render_frames={} visible_frames={} last_text_len={} ejected=true host_alive=true",
            before_detach.render_frames, before_detach.visible_frames, before_detach.last_text_len
        );
    }
    /// P3-2 live E2E (DirectX 12 backend): inject the `hudhook` overlay DLL
    /// into a real D3D12 flip-model swapchain host (`inframe-dx12-fixture`),
    /// prove the hooked `IDXGISwapChain::Present` runs the imgui render loop,
    /// then request eject and prove the DLL unloads while the host survives.
    ///
    /// Requires `cargo build --bin inframe-dx12-fixture` and the built
    /// `native/game-overlay` DLL.
    #[cfg(windows)]
    #[test]
    #[ignore = "requires built inframe-dx12-fixture.exe and inframe_game_overlay.dll"]
    fn live_game_overlay_dx12_inject_render_eject() {
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn find_up(start: &std::path::Path, rel: &str) -> Option<std::path::PathBuf> {
            start
                .ancestors()
                .take(12)
                .map(|dir| dir.join(rel))
                .find(|candidate| candidate.is_file())
        }
        let current = std::env::current_exe().expect("current_exe");
        let exe_dir = current.parent().expect("exe dir");
        let fixture = find_up(exe_dir, "inframe-dx12-fixture.exe")
            .expect("locate inframe-dx12-fixture.exe under target/debug");
        let dll = find_up(exe_dir, "game-overlay/target/debug/inframe_game_overlay.dll")
            .expect("locate game-overlay DLL under native/game-overlay/target/debug");
        assert!(fixture.is_file(), "build the fixture first: {}", fixture.display());
        assert!(dll.is_file(), "build the overlay DLL first: {}", dll.display());

        let child = Command::new(&fixture)
            .env("INFRAME_FIXTURE_MS", "25000")
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn dx12 fixture");
        let pid = child.id();
        let mut guard = ChildGuard(child);

        // Give the fixture time to create its window, D3D12 device and swapchain.
        std::thread::sleep(Duration::from_millis(1800));

        let mut overlay = GameOverlay::with_config(
            vec!["inframe-dx12-fixture.exe".into()],
            Some(dll.clone()),
        );
        let status = overlay.attach("inframe-dx12-fixture").expect("attach overlay");
        assert!(status.attached);
        assert_eq!(status.pid, Some(pid));

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut frames = 0u32;
        while Instant::now() < deadline {
            frames = overlay.status().render_frames;
            if frames > 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(frames > 0, "hooked DX12 Present never ran the imgui render loop");

        let text = "inframe dx12 overlay probe";
        let published = overlay
            .set_overlay(true, text, Some([20, 30, 120, 40]))
            .expect("publish overlay state");
        assert_eq!(published, text.len());
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut visible = 0u32;
        let mut last_len = 0u32;
        while Instant::now() < deadline {
            let s = overlay.status();
            visible = s.visible_frames;
            last_len = s.last_text_len;
            if visible > 0 && last_len == text.len() as u32 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(visible > 0, "DLL never rendered a visible overlay state on DX12");
        assert_eq!(last_len, text.len() as u32, "DLL read the wrong HUD text length");

        let before_detach = overlay.status();
        assert!(module_loaded_by(pid, "inframe_game_overlay.dll"));
        let detached = overlay.detach();
        assert!(!detached.attached);
        assert_eq!(detached.render_frames, 0);

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut unloaded = false;
        while Instant::now() < deadline {
            if !module_loaded_by(pid, "inframe_game_overlay.dll") {
                unloaded = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(unloaded, "overlay DLL was not unloaded after hook/detach");
        std::thread::sleep(Duration::from_millis(300));
        let still_running = guard.0.try_wait().expect("try_wait").is_none();
        assert!(still_running, "host process exited after overlay ejection");
        println!(
            "INFRAME_GAME_OVERLAY_DX12_E2E pid={pid} render_frames={} visible_frames={} last_text_len={} ejected=true host_alive=true",
            before_detach.render_frames, before_detach.visible_frames, before_detach.last_text_len
        );
    }
    /// P3-2 live E2E (OpenGL3 backend): inject the `hudhook` overlay DLL into
    /// a real WGL/OpenGL host, prove `opengl32!wglSwapBuffers` is detoured and
    /// the imgui render loop reads published state, then request eject and
    /// prove the DLL unloads while the host keeps running and swapping.
    ///
    /// Requires `cargo build --bin inframe-gl3-fixture` and the built
    /// `native/game-overlay` DLL.
    #[cfg(windows)]
    #[test]
    #[ignore = "requires built inframe-gl3-fixture.exe and inframe_game_overlay.dll"]
    fn live_game_overlay_opengl3_inject_render_eject() {
        use std::process::{Child, Command, Stdio};
        use std::time::{Duration, Instant};

        struct ChildGuard(Child);
        impl Drop for ChildGuard {
            fn drop(&mut self) {
                let _ = self.0.kill();
                let _ = self.0.wait();
            }
        }

        fn find_up(start: &std::path::Path, rel: &str) -> Option<std::path::PathBuf> {
            start
                .ancestors()
                .take(12)
                .map(|dir| dir.join(rel))
                .find(|candidate| candidate.is_file())
        }
        let current = std::env::current_exe().expect("current_exe");
        let exe_dir = current.parent().expect("exe dir");
        let fixture = find_up(exe_dir, "inframe-gl3-fixture.exe")
            .expect("locate inframe-gl3-fixture.exe under target/debug");
        let dll = find_up(exe_dir, "game-overlay/target/debug/inframe_game_overlay.dll")
            .expect("locate game-overlay DLL under native/game-overlay/target/debug");

        let child = Command::new(&fixture)
            .env("INFRAME_FIXTURE_MS", "25000")
            .env_remove(API_ENV)
            .stdin(Stdio::null())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn gl3 fixture");
        let pid = child.id();
        let mut guard = ChildGuard(child);

        std::thread::sleep(Duration::from_millis(1500));

        // GDI/desktop hosts can have d3d12.dll present in the module list even
        // when they present via WGL only; the backend override selects OpenGL3
        // for this fixture (real GL-only apps also resolve to opengl3 on the
        // opengl32.dll module probe).
        let previous_api = std::env::var(API_ENV).ok();
        std::env::set_var(API_ENV, "opengl3");
        let mut overlay = GameOverlay::with_config(
            vec!["inframe-gl3-fixture.exe".into()],
            Some(dll.clone()),
        );
        let status = overlay.attach("inframe-gl3-fixture").expect("attach overlay");
        assert!(status.attached);
        assert_eq!(status.pid, Some(pid));
        assert_eq!(
            status.graphics_api.as_deref(),
            Some("opengl3"),
            "GL fixture must select the opengl3 backend: {status:?}"
        );
        match previous_api {
            Some(v) => std::env::set_var(API_ENV, v),
            None => std::env::remove_var(API_ENV),
        }

        let deadline = Instant::now() + Duration::from_secs(8);
        let mut frames = 0u32;
        while Instant::now() < deadline {
            frames = overlay.status().render_frames;
            if frames > 0 {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(frames > 0, "hooked wglSwapBuffers never ran the imgui render loop");

        let text = "inframe gl3 overlay probe";
        let published = overlay
            .set_overlay(true, text, Some([20, 30, 120, 40]))
            .expect("publish overlay state");
        assert_eq!(published, text.len());
        let deadline = Instant::now() + Duration::from_secs(4);
        let mut visible = 0u32;
        let mut last_len = 0u32;
        while Instant::now() < deadline {
            let s = overlay.status();
            visible = s.visible_frames;
            last_len = s.last_text_len;
            if visible > 0 && last_len == text.len() as u32 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(visible > 0, "DLL never rendered a visible overlay state over OpenGL3");
        assert_eq!(last_len, text.len() as u32, "DLL read the wrong HUD text length");

        let before_detach = overlay.status();
        assert!(module_loaded_by(pid, "inframe_game_overlay.dll"));
        let detached = overlay.detach();
        assert!(!detached.attached);
        assert_eq!(detached.render_frames, 0);

        let deadline = Instant::now() + Duration::from_secs(6);
        let mut unloaded = false;
        while Instant::now() < deadline {
            if !module_loaded_by(pid, "inframe_game_overlay.dll") {
                unloaded = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        assert!(unloaded, "overlay DLL was not unloaded after hook/detach");
        std::thread::sleep(Duration::from_millis(300));
        let still_running = guard.0.try_wait().expect("try_wait").is_none();
        assert!(still_running, "host process exited after overlay ejection");
        println!(
            "INFRAME_GAME_OVERLAY_GL3_E2E pid={pid} api=opengl3 render_frames={} visible_frames={} last_text_len={} ejected=true host_alive=true",
            before_detach.render_frames, before_detach.visible_frames, before_detach.last_text_len
        );
    }
}
