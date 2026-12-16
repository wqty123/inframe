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
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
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
        stop_event: HANDLE,
    }

    impl OverlaySession {
        fn open(pid: u32, process_name: String) -> Result<Self, String> {
            unsafe {
                let mapping_name = wide(STATE_MAPPING_NAME);
                let mapping = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    None,
                    PAGE_READWRITE,
                    0,
                    OverlayState::SIZE as u32,
                    PCWSTR(mapping_name.as_ptr()),
                )
                .map_err(|e| format!("CreateFileMappingW: {e}"))?;
                let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, OverlayState::SIZE);
                if view.Value.is_null() {
                    let _ = CloseHandle(mapping);
                    return Err("MapViewOfFile returned a null view".into());
                }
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
                let session = Self { pid, process_name, mapping, view, stop_event };
                session.publish(&OverlayState::hidden());
                Ok(session)
            }
        }

        fn publish(&self, state: &OverlayState) {
            unsafe {
                std::ptr::write_volatile(self.view.Value as *mut OverlayState, *state);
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
            HookStatus {
                attached: self.session.is_some(),
                pid: self.session.as_ref().map(|s| s.pid),
                process_name: self.session.as_ref().map(|s| s.process_name.clone()),
                whitelist: self.whitelist.clone(),
                dll_path: self.dll_path.as_ref().map(|p| p.to_string_lossy().into_owned()),
                last_error: self.last_error.clone(),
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
            inject_dll(pid, &dll).map_err(HookError::InjectFailed)?;
            let session = OverlaySession::open(pid, actual_name.clone()).map_err(HookError::InjectFailed)?;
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
}
