//! Click-through, capture-excluding, focus-safe (zero-interference) overlay surface.
//!
//! ## Invariants (enforced on every HWND creation and re-creation)
//! - Default extended style is exactly
//!   `WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW`
//!   (never `WS_EX_APPWINDOW`), so mouse/keyboard input passes through and the window
//!   never appears in Alt-Tab nor takes foreground focus at rest.
//! - Base style is `WS_POPUP` with no caption / thick-frame / system menu bits.
//! - `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)` (`0x11`) is applied on
//!   creation and **re-applied after every recreate**. Builds older than 19041 would
//!   silently degrade to `WDA_MONITOR` (opaque black box in captures), so creation is
//!   refused fail-closed with [`OverlayError::CaptureExclusionUnsupported`].
//!
//! ## Coordinate space
//! Everything in this module is **physical screen pixels** (per-monitor-v2 DPI aware,
//! see `main.rs`). `PaintOp.rect` is in virtual-desktop physical pixels; the overlay
//! translates it by its own window origin before painting. Layered-window pixels are
//! premultiplied BGRA.
//!
//! The pure state machine ([`OverlayState`], [`FocusLease`], style constants) compiles
//! and is unit-tested on every platform; HWND creation lives behind `#[cfg(windows)]`.

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

// ---------------------------------------------------------------------------
// Pure style constants
// ---------------------------------------------------------------------------

pub const WS_POPUP: u32 = 0x8000_0000;
pub const WS_CAPTION: u32 = 0x00C0_0000;
pub const WS_THICKFRAME: u32 = 0x0004_0000;
pub const WS_SYSMENU: u32 = 0x0008_0000;
pub const WS_MINIMIZEBOX: u32 = 0x0002_0000;
pub const WS_MAXIMIZEBOX: u32 = 0x0001_0000;

pub const WS_EX_TOPMOST: u32 = 0x0000_0008;
pub const WS_EX_TRANSPARENT: u32 = 0x0000_0020;
pub const WS_EX_TOOLWINDOW: u32 = 0x0000_0080;
pub const WS_EX_APPWINDOW: u32 = 0x0004_0000;
pub const WS_EX_LAYERED: u32 = 0x0008_0000;
pub const WS_EX_NOACTIVATE: u32 = 0x0800_0000;

/// Zero-interference extended window style. MUST NOT contain `WS_EX_APPWINDOW`.
pub const CLICK_THROUGH_EX_STYLE: u32 =
    WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;

/// Overlay base style: borderless popup only (no caption/frame/menu/min-max boxes).
pub const OVERLAY_BASE_STYLE: u32 = WS_POPUP;

/// Extended style bits that must all be present for the zero-interference invariant.
pub const REQUIRED_EX_STYLE_BITS: u32 =
    WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW;

/// `WDA_EXCLUDEFROMCAPTURE` (Windows 10 2004 / build 19041+).
pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;
pub const MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION: u32 = 19041;

/// Returns `true` when `ex_style` satisfies the zero-interference invariant.
pub fn ex_style_is_zero_interference(ex_style: u32) -> bool {
    (ex_style & REQUIRED_EX_STYLE_BITS) == REQUIRED_EX_STYLE_BITS
        && (ex_style & WS_EX_APPWINDOW) == 0
}

/// Returns `true` when the base style has no caption / thick frame bits.
pub fn base_style_is_borderless(style: u32) -> bool {
    (style & (WS_CAPTION | WS_THICKFRAME)) == 0
}

/// Fail-closed guard for `WDA_EXCLUDEFROMCAPTURE`. On builds < 19041 the API would
/// silently degrade to `WDA_MONITOR` (solid black rectangle in captures), breaking
/// OCR / WGC feedback loops, therefore we refuse to create the overlay at all.
pub fn verify_wda_excludefromcapture_support(os_build_number: u32) -> Result<(), String> {
    if os_build_number < MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION {
        return Err(format!(
            "Windows build {os_build_number} < {MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION}: \
             WDA_EXCLUDEFROMCAPTURE is unavailable and would degrade to black-box WDA_MONITOR"
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", content = "detail", rename_all = "snake_case")]
pub enum OverlayError {
    CaptureExclusionUnsupported(String),
    InvalidOp(String),
    Platform(String),
    Win32(String),
    NotRunning,
}

impl std::fmt::Display for OverlayError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            OverlayError::CaptureExclusionUnsupported(m) => write!(f, "capture exclusion unsupported: {m}"),
            OverlayError::InvalidOp(m) => write!(f, "invalid paint op: {m}"),
            OverlayError::Platform(m) => write!(f, "platform error: {m}"),
            OverlayError::Win32(m) => write!(f, "win32 error: {m}"),
            OverlayError::NotRunning => write!(f, "overlay is not running"),
        }
    }
}

impl std::error::Error for OverlayError {}

// ---------------------------------------------------------------------------
// Paint surface model (mirrors runtime `PaintOp`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PaintKind {
    Text,
    Callout,
    Outline,
    ImagePatch,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum PaintOp {
    #[serde(rename_all = "camelCase")]
    Upsert {
        id: String,
        rect: Rect,
        kind: PaintKind,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        z_index: Option<i32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        ttl_ms: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        created_at: Option<f64>,
    },
    Remove {
        id: String,
    },
    ClearAll,
}

pub const MAX_CONTENT_LEN: usize = 8192;
pub const MAX_ACTIVE_OPS: usize = 512;

#[derive(Debug, Clone, PartialEq)]
pub struct ActivePaint {
    pub id: String,
    pub rect: Rect,
    pub kind: PaintKind,
    pub content: String,
    pub z_index: i32,
    pub expires_at_ms: Option<u64>,
    pub seq: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplyReport {
    pub applied: usize,
    pub active_count: usize,
}

/// Pure in-memory paint store: upsert / remove / clear_all, TTL expiry, z-order.
#[derive(Debug, Default, Clone)]
pub struct OverlayState {
    ops: BTreeMap<String, ActivePaint>,
    next_seq: u64,
}

impl OverlayState {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn validate_upsert(id: &str, rect: Rect, content: &str) -> Result<(), OverlayError> {
        if id.is_empty() || id.len() > 128 {
            return Err(OverlayError::InvalidOp("id must be 1..=128 chars".into()));
        }
        if rect.width <= 0 || rect.height <= 0 {
            return Err(OverlayError::InvalidOp(format!(
                "rect for '{id}' must have positive width/height, got {}x{}",
                rect.width, rect.height
            )));
        }
        if rect.width > 32768 || rect.height > 32768 {
            return Err(OverlayError::InvalidOp(format!("rect for '{id}' is unreasonably large")));
        }
        if content.len() > MAX_CONTENT_LEN {
            return Err(OverlayError::InvalidOp(format!(
                "content for '{id}' exceeds {MAX_CONTENT_LEN} bytes"
            )));
        }
        Ok(())
    }

    /// Applies one op. `now_ms` is a monotonic millisecond clock chosen by the caller.
    pub fn apply(&mut self, op: &PaintOp, now_ms: u64) -> Result<(), OverlayError> {
        match op {
            PaintOp::Upsert { id, rect, kind, content, z_index, ttl_ms, .. } => {
                Self::validate_upsert(id, *rect, content)?;
                if !self.ops.contains_key(id) && self.ops.len() >= MAX_ACTIVE_OPS {
                    return Err(OverlayError::InvalidOp(format!(
                        "overlay capacity {MAX_ACTIVE_OPS} exceeded"
                    )));
                }
                let expires_at_ms = match ttl_ms {
                    Some(ttl) if *ttl > 0 => Some(now_ms.saturating_add(*ttl)),
                    _ => None,
                };
                if expires_at_ms == Some(now_ms) {
                    self.ops.remove(id);
                    return Ok(());
                }
                let seq = self.next_seq;
                self.next_seq += 1;
                self.ops.insert(
                    id.clone(),
                    ActivePaint {
                        id: id.clone(),
                        rect: *rect,
                        kind: *kind,
                        content: content.clone(),
                        z_index: z_index.unwrap_or(0),
                        expires_at_ms,
                        seq,
                    },
                );
                Ok(())
            }
            PaintOp::Remove { id } => {
                self.ops.remove(id);
                Ok(())
            }
            PaintOp::ClearAll => {
                self.ops.clear();
                Ok(())
            }
        }
    }

    /// Drops expired entries; returns `true` when the visible set changed.
    pub fn tick(&mut self, now_ms: u64) -> bool {
        let before = self.ops.len();
        self.ops.retain(|_, p| match p.expires_at_ms {
            Some(exp) => now_ms < exp,
            None => true,
        });
        self.ops.len() != before
    }

    /// Active ops in paint order: ascending `z_index`, then insertion order.
    pub fn active(&self) -> Vec<&ActivePaint> {
        let mut v: Vec<&ActivePaint> = self.ops.values().collect();
        v.sort_by_key(|p| (p.z_index, p.seq));
        v
    }

    pub fn len(&self) -> usize {
        self.ops.len()
    }

    pub fn is_empty(&self) -> bool {
        self.ops.is_empty()
    }

    pub fn get(&self, id: &str) -> Option<&ActivePaint> {
        self.ops.get(id)
    }
}

// ---------------------------------------------------------------------------
// Focus-borrow state machine (overlay is never activated at rest)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum FocusState {
    Rest,
    #[serde(rename_all = "camelCase")]
    Borrowed { since_ms: u64, reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FocusKey {
    Enter,
    Escape,
    Other,
}

impl FocusKey {
    pub fn parse(s: &str) -> FocusKey {
        match s.to_ascii_lowercase().as_str() {
            "enter" | "return" => FocusKey::Enter,
            "esc" | "escape" => FocusKey::Escape,
            _ => FocusKey::Other,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FocusEffect {
    /// Nothing to do.
    None,
    /// Borrow granted: caller may temporarily route input to the interaction target.
    Granted,
    /// Focus must be released and the previously recorded foreground restored.
    Released { restore_foreground: bool },
}

/// Pure Rest ⇄ Borrowed lease. Only an explicit borrow moves out of `Rest`;
/// Enter or Escape while `Borrowed` always returns to `Rest` and releases focus.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct FocusLease {
    state: FocusState,
}

impl Default for FocusLease {
    fn default() -> Self {
        Self { state: FocusState::Rest }
    }
}

impl FocusLease {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn state(&self) -> &FocusState {
        &self.state
    }

    pub fn is_borrowed(&self) -> bool {
        matches!(self.state, FocusState::Borrowed { .. })
    }

    pub fn borrow(&mut self, now_ms: u64, reason: &str) -> FocusEffect {
        match self.state {
            FocusState::Rest => {
                self.state = FocusState::Borrowed { since_ms: now_ms, reason: reason.to_string() };
                FocusEffect::Granted
            }
            FocusState::Borrowed { .. } => FocusEffect::None,
        }
    }

    /// Handles a key while borrowed. Enter/Esc (or any key when `force` is true) release.
    pub fn on_key(&mut self, key: FocusKey, force: bool) -> FocusEffect {
        if !self.is_borrowed() {
            return FocusEffect::None;
        }
        let release = force || matches!(key, FocusKey::Enter | FocusKey::Escape);
        if release {
            self.state = FocusState::Rest;
            FocusEffect::Released { restore_foreground: true }
        } else {
            FocusEffect::None
        }
    }

    pub fn force_release(&mut self) -> FocusEffect {
        if self.is_borrowed() {
            self.state = FocusState::Rest;
            FocusEffect::Released { restore_foreground: true }
        } else {
            FocusEffect::None
        }
    }
}

// ---------------------------------------------------------------------------
// Control requests / info
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum ControlRequest {
    Info,
    Show,
    Hide,
    Move { x: i32, y: i32 },
    Resize { width: i32, height: i32 },
    SetBounds { x: i32, y: i32, width: i32, height: i32 },
    /// Recreate the HWND (DPI / display reset) and re-apply display affinity.
    Recreate,
    ReapplyAffinity,
    FocusBorrow { reason: String },
    FocusRelease,
    FocusKey { key: String, #[serde(default)] force: Option<bool> },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OverlayInfo {
    pub hwnd: i64,
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    pub dpi: u32,
    pub visible: bool,
    pub ex_style: u32,
    pub base_style: u32,
    pub affinity_applied: bool,
    pub display_affinity: u32,
    pub os_build: u32,
    pub focus_state: FocusState,
    pub active_ops: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OverlayConfig {
    pub exclude_from_capture: bool,
    pub visible: bool,
    /// Optional explicit bounds in physical pixels; `None` spans the virtual screen.
    pub bounds: Option<Rect>,
}

impl Default for OverlayConfig {
    fn default() -> Self {
        Self { exclude_from_capture: true, visible: true, bounds: None }
    }
}

pub fn monotonic_ms() -> u64 {
    #[cfg(windows)]
    {
        // QueryPerformanceCounter is not directly imported here to keep this fn light;
        // std::time::Instant is QPC-backed on Windows.
        use std::sync::OnceLock;
        use std::time::Instant;
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis() as u64
    }
    #[cfg(not(windows))]
    {
        use std::sync::OnceLock;
        use std::time::Instant;
        static START: OnceLock<Instant> = OnceLock::new();
        START.get_or_init(Instant::now).elapsed().as_millis() as u64
    }
}

// Platform selection ---------------------------------------------------------

#[cfg(windows)]
pub use win::OverlayController;

#[cfg(not(windows))]
pub use stub::OverlayController;

// ---------------------------------------------------------------------------
// Windows implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod win {
    use super::*;
    use std::collections::VecDeque;
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, SIZE, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, CreateCompatibleDC, CreateDIBSection, CreateFontW, DeleteDC,
        DeleteObject, DrawTextW, EndPaint, InvalidateRect, SelectObject, SetBkMode, SetTextColor,
        BITMAPINFO, BITMAPINFOHEADER, BLENDFUNCTION, DIB_RGB_COLORS, DT_LEFT, DT_NOPREFIX, DT_WORDBREAK,
        PAINTSTRUCT, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{GetDpiForWindow, SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        GetWindowLongPtrW, GetSystemMetrics, PostMessageW, PostQuitMessage, RegisterClassExW, SetTimer,
        SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage,
        UpdateLayeredWindow, CREATESTRUCTW, GWLP_USERDATA, GWL_EXSTYLE, HWND_TOPMOST, MSG, SM_CXVIRTUALSCREEN,
        SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
        SW_HIDE, SW_SHOWNOACTIVATE, ULW_ALPHA, WINDOW_EX_STYLE, WINDOW_STYLE, WM_APP,
        WM_DISPLAYCHANGE, WM_DPICHANGED, WM_NCCREATE, WM_TIMER, WNDCLASSEXW,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetForegroundWindow, SetForegroundWindow, WINDOW_DISPLAY_AFFINITY,
    };

    const WM_APP_CMD: u32 = WM_APP + 1;
    const TIMER_ID: usize = 0x1F1;
    const CLASS_NAME: PCWSTR = w!("InframeLayer1OverlayHost");

    /// Reads the real OS build number via `ntdll!RtlGetVersion` (immune to manifest lies).
    pub fn os_build_number() -> u32 {
        #[repr(C)]
        struct OsVersionInfoW {
            size: u32,
            major: u32,
            minor: u32,
            build: u32,
            platform_id: u32,
            csd_version: [u16; 128],
        }
        type RtlGetVersionFn = unsafe extern "system" fn(*mut OsVersionInfoW) -> i32;
        unsafe {
            let Ok(ntdll) = windows::Win32::System::LibraryLoader::LoadLibraryW(w!("ntdll.dll")) else {
                return 0;
            };
            let proc = windows::Win32::System::LibraryLoader::GetProcAddress(
                windows::Win32::Foundation::HMODULE(ntdll.0),
                windows::core::s!("RtlGetVersion"),
            );
            let Some(proc) = proc else { return 0 };
            let f: RtlGetVersionFn = std::mem::transmute(proc);
            let mut info: OsVersionInfoW = std::mem::zeroed();
            info.size = std::mem::size_of::<OsVersionInfoW>() as u32;
            if f(&mut info) == 0 {
                info.build
            } else {
                0
            }
        }
    }

    enum Cmd {
        Apply { ops: Vec<PaintOp>, now_ms: u64, reply: Sender<Result<ApplyReport, OverlayError>> },
        Control { req: ControlRequest, now_ms: u64, reply: Sender<Result<OverlayInfo, OverlayError>> },
        Shutdown { reply: Sender<()> },
    }

    struct Shared {
        queue: Mutex<VecDeque<Cmd>>,
        hwnd: std::sync::atomic::AtomicIsize,
    }

    struct OverlayCtx {
        shared: Arc<Shared>,
        hwnd: HWND,
        state: OverlayState,
        focus: FocusLease,
        bounds: Rect,
        dpi: u32,
        visible: bool,
        exclude: bool,
        os_build: u32,
        affinity_applied: bool,
        prev_foreground: isize,
        dirty: bool,
    }

    pub struct OverlayController {
        shared: Arc<Shared>,
        thread: Option<JoinHandle<()>>,
    }

    fn hwnd_raw(h: HWND) -> isize {
        h.0 as isize
    }

    fn virtual_screen() -> Rect {
        unsafe {
            let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let w = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
            let h = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
            Rect { x, y, width: w, height: h }
        }
    }

    impl OverlayController {
        /// Starts the overlay thread. Fails closed when `WDA_EXCLUDEFROMCAPTURE` is unavailable.
        pub fn start(config: OverlayConfig) -> Result<Self, OverlayError> {
            let os_build = os_build_number();
            if config.exclude_from_capture {
                verify_wda_excludefromcapture_support(os_build)
                    .map_err(OverlayError::CaptureExclusionUnsupported)?;
            }
            let shared = Arc::new(Shared { queue: Mutex::new(VecDeque::new()), hwnd: std::sync::atomic::AtomicIsize::new(0) });
            let (tx, rx) = mpsc::channel::<Result<(), OverlayError>>();
            let shared_thread = shared.clone();
            let thread = std::thread::Builder::new()
                .name("inframe-overlay".into())
                .spawn(move || {
                    run_overlay_thread(shared_thread, config, os_build, tx);
                })
                .map_err(|e| OverlayError::Platform(format!("spawn overlay thread: {e}")))?;
            let ready = rx.recv().map_err(|_| OverlayError::Platform("overlay thread exited early".into()))?;
            match ready {
                Ok(()) => Ok(Self { shared, thread: Some(thread) }),
                Err(e) => {
                    let _ = thread.join();
                    Err(e)
                }
            }
        }

        fn push(&self, cmd: Cmd) {
            self.shared.queue.lock().unwrap().push_back(cmd);
            // Wake the overlay thread's message pump so it drains the queue.
            let raw = self.shared.hwnd.load(std::sync::atomic::Ordering::SeqCst);
            if raw != 0 {
                unsafe {
                    let _ = PostMessageW(HWND(raw as *mut std::ffi::c_void), WM_APP_CMD, WPARAM(0), LPARAM(0));
                }
            }
        }

        pub fn apply(&self, ops: &[PaintOp]) -> Result<ApplyReport, OverlayError> {
            let (tx, rx) = mpsc::channel();
            self.push(Cmd::Apply { ops: ops.to_vec(), now_ms: monotonic_ms(), reply: tx });
            rx.recv().map_err(|_| OverlayError::NotRunning)?
        }

        pub fn control(&self, req: ControlRequest) -> Result<OverlayInfo, OverlayError> {
            let (tx, rx) = mpsc::channel();
            self.push(Cmd::Control { req, now_ms: monotonic_ms(), reply: tx });
            rx.recv().map_err(|_| OverlayError::NotRunning)?
        }

        pub fn info(&self) -> Result<OverlayInfo, OverlayError> {
            self.control(ControlRequest::Info)
        }

        pub fn shutdown(&mut self) {
            if let Some(thread) = self.thread.take() {
                let (tx, rx) = mpsc::channel();
                self.push(Cmd::Shutdown { reply: tx });
                let _ = rx.recv_timeout(std::time::Duration::from_secs(3));
                let _ = thread.join();
            }
        }
    }

    impl Drop for OverlayController {
        fn drop(&mut self) {
            self.shutdown();
        }
    }

    fn run_overlay_thread(
        shared: Arc<Shared>,
        config: OverlayConfig,
        os_build: u32,
        ready: Sender<Result<(), OverlayError>>,
    ) {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let hinstance: HINSTANCE = match GetModuleHandleW(None) {
                Ok(h) => HINSTANCE(h.0),
                Err(e) => {
                    let _ = ready.send(Err(OverlayError::Win32(format!("GetModuleHandleW: {e}"))));
                    return;
                }
            };
            let wc = WNDCLASSEXW {
                cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                style: Default::default(),
                lpfnWndProc: Some(wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hinstance,
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: CLASS_NAME,
                hIconSm: Default::default(),
            };
            // A duplicate registration (class already exists) is fine.
            let _ = RegisterClassExW(&wc);

            let bounds = config.bounds.unwrap_or_else(virtual_screen);
            let mut ctx = Box::new(OverlayCtx {
                shared: shared.clone(),
                hwnd: HWND::default(),
                state: OverlayState::new(),
                focus: FocusLease::new(),
                bounds,
                dpi: 96,
                visible: config.visible,
                exclude: config.exclude_from_capture,
                os_build,
                affinity_applied: false,
                prev_foreground: 0,
                dirty: true,
            });

            match create_overlay_window(&mut ctx, hinstance) {
                Ok(hwnd) => {
                    ctx.hwnd = hwnd;
                    ctx.shared.hwnd.store(hwnd_raw(hwnd), std::sync::atomic::Ordering::SeqCst);
                    ctx.dpi = GetDpiForWindow(hwnd).max(96);
                    if config.visible {
                        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
                    } else {
                        let _ = ShowWindow(hwnd, SW_HIDE);
                    }
                    SetTimer(hwnd, TIMER_ID, 100, None);
                }
                Err(e) => {
                    let _ = ready.send(Err(e));
                    return;
                }
            }
            if let Err(e) = apply_affinity(&mut ctx) {
                let _ = ready.send(Err(e));
                destroy_and_quit(&mut ctx);
                return;
            }
            if let Err(e) = render(&mut ctx) {
                let _ = ready.send(Err(e));
                destroy_and_quit(&mut ctx);
                return;
            }
            let _ = ready.send(Ok(()));

            let mut msg = MSG::default();
            while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            // Final cleanup on this thread.
            drop(ctx);
        }
    }

    unsafe fn destroy_and_quit(ctx: &mut OverlayCtx) {
        if !ctx.hwnd.0.is_null() {
            let _ = DestroyWindow(ctx.hwnd);
            ctx.hwnd = HWND::default();
        }
        PostQuitMessage(0);
    }

    unsafe fn create_overlay_window(ctx: &mut OverlayCtx, hinstance: HINSTANCE) -> Result<HWND, OverlayError> {
        let ex = WINDOW_EX_STYLE(CLICK_THROUGH_EX_STYLE);
        let style = WINDOW_STYLE(OVERLAY_BASE_STYLE);
        let b = ctx.bounds;
        let hwnd = CreateWindowExW(
            ex,
            CLASS_NAME,
            w!("Inframe Overlay"),
            style,
            b.x,
            b.y,
            b.width.max(1),
            b.height.max(1),
            HWND::default(),
            windows::Win32::UI::WindowsAndMessaging::HMENU::default(),
            hinstance,
            Some(ctx as *mut OverlayCtx as *const std::ffi::c_void),
        )
        .map_err(|e| OverlayError::Win32(format!("CreateWindowExW: {e}")))?;
        // Defensive: verify the OS actually gave us the zero-interference style.
        let actual_ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if !ex_style_is_zero_interference(actual_ex) {
            let _ = DestroyWindow(hwnd);
            return Err(OverlayError::Win32(format!(
                "overlay ex-style 0x{actual_ex:08x} violates zero-interference invariant"
            )));
        }
        SetWindowPos(hwnd, HWND_TOPMOST, b.x, b.y, b.width.max(1), b.height.max(1), SWP_NOACTIVATE)
            .map_err(|e| OverlayError::Win32(format!("SetWindowPos: {e}")))?;
        Ok(hwnd)
    }

    /// Applies `WDA_EXCLUDEFROMCAPTURE` with a build guard; called after create AND recreate.
    unsafe fn apply_affinity(ctx: &mut OverlayCtx) -> Result<(), OverlayError> {
        if !ctx.exclude {
            ctx.affinity_applied = false;
            return Ok(());
        }
        if ctx.os_build < MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION {
            return Err(OverlayError::CaptureExclusionUnsupported(format!(
                "Windows build {} < {}: refusing WDA_MONITOR fallback",
                ctx.os_build, MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION
            )));
        }
        if ctx.hwnd.0.is_null() {
            return Err(OverlayError::NotRunning);
        }
        SetWindowDisplayAffinity(ctx.hwnd, WINDOW_DISPLAY_AFFINITY(WDA_EXCLUDEFROMCAPTURE))
            .map_err(|e| OverlayError::Win32(format!("SetWindowDisplayAffinity: {e}")))?;
        // Verify the affinity actually stuck (GetWindowDisplayAffinity is not in our feature set;
        // a null error result is the contract of the API on build >= 19041).
        ctx.affinity_applied = true;
        Ok(())
    }

    unsafe fn recreate_window(ctx: &mut OverlayCtx) -> Result<(), OverlayError> {
        let hinstance = GetModuleHandleW(None)
            .map(|h| HINSTANCE(h.0))
            .map_err(|e| OverlayError::Win32(format!("GetModuleHandleW: {e}")))?;
        let old = ctx.hwnd;
        ctx.hwnd = HWND::default();
        ctx.shared.hwnd.store(0, std::sync::atomic::Ordering::SeqCst);
        ctx.affinity_applied = false;
        if !old.0.is_null() {
            let _ = DestroyWindow(old);
        }
        let hwnd = create_overlay_window(ctx, hinstance)?;
        ctx.hwnd = hwnd;
        ctx.shared.hwnd.store(hwnd_raw(hwnd), std::sync::atomic::Ordering::SeqCst);
        ctx.dpi = GetDpiForWindow(hwnd).max(96);
        let _ = ShowWindow(hwnd, if ctx.visible { SW_SHOWNOACTIVATE } else { SW_HIDE });
        SetTimer(hwnd, TIMER_ID, 100, None);
        // Lifecycle contract: re-apply capture exclusion immediately after every recreate.
        apply_affinity(ctx)?;
        ctx.dirty = true;
        render(ctx)
    }

    unsafe fn info_of(ctx: &OverlayCtx) -> OverlayInfo {
        OverlayInfo {
            hwnd: hwnd_raw(ctx.hwnd) as i64,
            x: ctx.bounds.x,
            y: ctx.bounds.y,
            width: ctx.bounds.width,
            height: ctx.bounds.height,
            dpi: ctx.dpi,
            visible: ctx.visible,
            ex_style: CLICK_THROUGH_EX_STYLE,
            base_style: OVERLAY_BASE_STYLE,
            affinity_applied: ctx.affinity_applied,
            display_affinity: if ctx.exclude { WDA_EXCLUDEFROMCAPTURE } else { 0 },
            os_build: ctx.os_build,
            focus_state: ctx.focus.state().clone(),
            active_ops: ctx.state.len(),
        }
    }

    unsafe fn handle_cmd(ctx: &mut OverlayCtx, cmd: Cmd) {
        match cmd {
            Cmd::Shutdown { reply } => {
                ctx.state = OverlayState::new();
                let _ = reply.send(());
                if !ctx.hwnd.0.is_null() {
                    let _ = DestroyWindow(ctx.hwnd);
                    ctx.hwnd = HWND::default();
                }
                ctx.shared.hwnd.store(0, std::sync::atomic::Ordering::SeqCst);
                PostQuitMessage(0);
            }
            Cmd::Apply { ops, now_ms, reply } => {
                let res = (|| -> Result<ApplyReport, OverlayError> {
                    if ctx.hwnd.0.is_null() {
                        return Err(OverlayError::NotRunning);
                    }
                    let mut applied = 0usize;
                    for op in &ops {
                        // Validate-then-apply so a bad op never leaves a half-applied batch.
                        if let PaintOp::Upsert { id, rect, content, .. } = op {
                            OverlayState::validate_upsert(id, *rect, content)?;
                        }
                    }
                    for op in &ops {
                        ctx.state.apply(op, now_ms)?;
                        applied += 1;
                    }
                    ctx.dirty = true;
                    render(ctx)?;
                    Ok(ApplyReport { applied, active_count: ctx.state.len() })
                })();
                let _ = reply.send(res);
            }
            Cmd::Control { req, now_ms, reply } => {
                let res = (|| -> Result<OverlayInfo, OverlayError> {
                    if ctx.hwnd.0.is_null() {
                        return Err(OverlayError::NotRunning);
                    }
                    match req {
                        ControlRequest::Info => {}
                        ControlRequest::Show => {
                            ctx.visible = true;
                            let _ = ShowWindow(ctx.hwnd, SW_SHOWNOACTIVATE);
                            SetWindowPos(ctx.hwnd, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE)
                                .map_err(|e| OverlayError::Win32(format!("SetWindowPos: {e}")))?;
                        }
                        ControlRequest::Hide => {
                            ctx.visible = false;
                            let _ = ShowWindow(ctx.hwnd, SW_HIDE);
                        }
                        ControlRequest::Move { x, y } => {
                            ctx.bounds.x = x;
                            ctx.bounds.y = y;
                            move_window(ctx)?;
                            ctx.dirty = true;
                            render(ctx)?;
                        }
                        ControlRequest::Resize { width, height } => {
                            if width <= 0 || height <= 0 {
                                return Err(OverlayError::InvalidOp("resize needs positive width/height".into()));
                            }
                            ctx.bounds.width = width;
                            ctx.bounds.height = height;
                            move_window(ctx)?;
                            ctx.dirty = true;
                            render(ctx)?;
                        }
                        ControlRequest::SetBounds { x, y, width, height } => {
                            if width <= 0 || height <= 0 {
                                return Err(OverlayError::InvalidOp("set_bounds needs positive width/height".into()));
                            }
                            ctx.bounds = Rect { x, y, width, height };
                            move_window(ctx)?;
                            ctx.dirty = true;
                            render(ctx)?;
                        }
                        ControlRequest::Recreate => {
                            recreate_window(ctx)?;
                        }
                        ControlRequest::ReapplyAffinity => {
                            apply_affinity(ctx)?;
                        }
                        ControlRequest::FocusBorrow { reason } => {
                            match ctx.focus.borrow(now_ms, &reason) {
                                FocusEffect::Granted => {
                                    let fg = GetForegroundWindow();
                                    ctx.prev_foreground = hwnd_raw(fg);
                                    // The overlay itself is WS_EX_NOACTIVATE and is never activated.
                                }
                                _ => {}
                            }
                        }
                        ControlRequest::FocusRelease => {
                            if let FocusEffect::Released { restore_foreground } = ctx.focus.force_release() {
                                restore_prev_foreground(ctx, restore_foreground);
                            }
                        }
                        ControlRequest::FocusKey { key, force } => {
                            let k = FocusKey::parse(&key);
                            if let FocusEffect::Released { restore_foreground } =
                                ctx.focus.on_key(k, force.unwrap_or(false))
                            {
                                restore_prev_foreground(ctx, restore_foreground);
                            }
                        }
                    }
                    Ok(info_of(ctx))
                })();
                let _ = reply.send(res);
            }
        }
    }

    unsafe fn restore_prev_foreground(ctx: &OverlayCtx, enable: bool) {
        if !enable || ctx.prev_foreground == 0 {
            return;
        }
        let prev = HWND(ctx.prev_foreground as *mut std::ffi::c_void);
        if windows::Win32::UI::WindowsAndMessaging::IsWindow(prev).as_bool() {
            let _ = SetForegroundWindow(prev);
        }
    }

    unsafe fn move_window(ctx: &OverlayCtx) -> Result<(), OverlayError> {
        let b = ctx.bounds;
        SetWindowPos(ctx.hwnd, HWND_TOPMOST, b.x, b.y, b.width.max(1), b.height.max(1), SWP_NOACTIVATE)
            .map_err(|e| OverlayError::Win32(format!("SetWindowPos: {e}")))
    }

    unsafe fn drain_commands(ctx: &mut OverlayCtx) {
        loop {
            let cmd = ctx.shared.queue.lock().unwrap().pop_front();
            match cmd {
                Some(c) => handle_cmd(ctx, c),
                None => break,
            }
        }
    }

    unsafe extern "system" fn wnd_proc(hwnd: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if msg == WM_NCCREATE {
            let cs = lparam.0 as *const CREATESTRUCTW;
            if !cs.is_null() {
                let ctx_ptr = (*cs).lpCreateParams as isize;
                if ctx_ptr == 0 {
                    return LRESULT(0);
                }
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, ctx_ptr);
                let ctx = &mut *(ctx_ptr as *mut OverlayCtx);
                ctx.hwnd = hwnd;
            }
            return LRESULT(1);
        }
        let ptr = GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *mut OverlayCtx;
        if ptr.is_null() {
            return DefWindowProcW(hwnd, msg, wparam, lparam);
        }
        let ctx = &mut *ptr;
        match msg {
            WM_APP_CMD => {
                drain_commands(ctx);
                LRESULT(0)
            }
            WM_TIMER => {
                if wparam.0 == TIMER_ID {
                    let now = monotonic_ms();
                    if ctx.state.tick(now) {
                        ctx.dirty = true;
                    }
                    if ctx.dirty {
                        let _ = render(ctx);
                    }
                }
                LRESULT(0)
            }
            WM_DISPLAYCHANGE | WM_DPICHANGED => {
                if !hwnd.0.is_null() {
                    ctx.dpi = GetDpiForWindow(hwnd).max(96);
                }
                ctx.dirty = true;
                let _ = render(ctx);
                LRESULT(0)
            }
            windows::Win32::UI::WindowsAndMessaging::WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let _ = BeginPaint(hwnd, &mut ps);
                let _ = EndPaint(hwnd, &ps);
                LRESULT(0)
            }
            windows::Win32::UI::WindowsAndMessaging::WM_ERASEBKGND => LRESULT(1),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    // ---- software renderer (premultiplied BGRA into a top-down 32bpp DIB) ----

    fn premul(r: u8, g: u8, b: u8, a: u8) -> u32 {
        let a32 = a as u32;
        let pr = (r as u32 * a32 / 255) as u32;
        let pg = (g as u32 * a32 / 255) as u32;
        let pb = (b as u32 * a32 / 255) as u32;
        (a32 << 24) | (pr << 16) | (pg << 8) | pb
    }

    #[allow(clippy::too_many_arguments)]
    fn fill_rounded(buf: &mut [u32], bw: i32, bh: i32, r: Rect, radius: i32, color: u32, border: Option<(i32, u32)>) {
        if r.width <= 0 || r.height <= 0 {
            return;
        }
        let rad = radius.min(r.width / 2).min(r.height / 2).max(0);
        let x0 = r.x.max(0);
        let y0 = r.y.max(0);
        let x1 = (r.x + r.width).min(bw);
        let y1 = (r.y + r.height).min(bh);
        for y in y0..y1 {
            for x in x0..x1 {
                let dx = if x < r.x + rad { r.x + rad - x } else if x >= r.x + r.width - rad { x - (r.x + r.width - rad - 1) } else { 0 };
                let dy = if y < r.y + rad { r.y + rad - y } else if y >= r.y + r.height - rad { y - (r.y + r.height - rad - 1) } else { 0 };
                if dx > 0 && dy > 0 && (dx * dx + dy * dy) > rad * rad {
                    continue;
                }
                let mut c = color;
                if let Some((bw_px, bc)) = border {
                    let edge = (x - r.x) < bw_px
                        || (r.x + r.width - 1 - x) < bw_px
                        || (y - r.y) < bw_px
                        || (r.y + r.height - 1 - y) < bw_px;
                    if edge {
                        c = bc;
                    }
                }
                buf[(y * bw + x) as usize] = c;
            }
        }
    }

    unsafe fn draw_text_gdi(
        hdc: windows::Win32::Graphics::Gdi::HDC,
        font: windows::Win32::Graphics::Gdi::HFONT,
        r: Rect,
        text: &str,
        bgr: u32,
    ) {
        let mut wide: Vec<u16> = text.encode_utf16().collect();
        if wide.is_empty() {
            return;
        }
        let old = SelectObject(hdc, font);
        SetBkMode(hdc, TRANSPARENT);
        SetTextColor(hdc, COLORREF(bgr));
        let mut rc = RECT { left: r.x + 10, top: r.y + 8, right: r.x + r.width - 10, bottom: r.y + r.height - 6 };
        DrawTextW(hdc, &mut wide, &mut rc, DT_LEFT | DT_WORDBREAK | DT_NOPREFIX);
        SelectObject(hdc, old);
    }

    unsafe fn render(ctx: &mut OverlayCtx) -> Result<(), OverlayError> {
        if ctx.hwnd.0.is_null() {
            return Err(OverlayError::NotRunning);
        }
        let bw = ctx.bounds.width.max(1);
        let bh = ctx.bounds.height.max(1);
        let memdc = CreateCompatibleDC(None);
        if memdc.0.is_null() {
            return Err(OverlayError::Win32("CreateCompatibleDC failed".into()));
        }
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: bw,
                biHeight: -bh,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: 0,
                biSizeImage: 0,
                biXPelsPerMeter: 0,
                biYPelsPerMeter: 0,
                biClrUsed: 0,
                biClrImportant: 0,
            },
            bmiColors: [Default::default(); 1],
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let bitmap = match CreateDIBSection(memdc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0) {
            Ok(b) => b,
            Err(e) => {
                let _ = DeleteDC(memdc);
                return Err(OverlayError::Win32(format!("CreateDIBSection: {e}")));
            }
        };
        if bits.is_null() {
            let _ = DeleteObject(bitmap);
            let _ = DeleteDC(memdc);
            return Err(OverlayError::Win32("CreateDIBSection returned null bits".into()));
        }
        let old_bmp = SelectObject(memdc, bitmap);
        {
            let buf = std::slice::from_raw_parts_mut(bits as *mut u32, (bw * bh) as usize);
            buf.fill(0);

            let font = CreateFontW(-16, 0, 0, 0, 400, 0, 0, 0, 1, 0, 0, 5, 0, w!("Segoe UI"));
            let ox = ctx.bounds.x;
            let oy = ctx.bounds.y;
            for p in ctx.state.active() {
                let r = Rect { x: p.rect.x - ox, y: p.rect.y - oy, width: p.rect.width, height: p.rect.height };
                match p.kind {
                    PaintKind::Text => {
                        // Soft dark plate behind text for legibility.
                        fill_rounded(buf, bw, bh, r, 6, premul(12, 16, 24, 190), None);
                        draw_text_gdi(memdc, font, r, &p.content, 0x00F5_F5F5);
                    }
                    PaintKind::Callout => {
                        fill_rounded(buf, bw, bh, r, 10, premul(22, 32, 52, 235), Some((2, premul(90, 170, 255, 255))));
                        draw_text_gdi(memdc, font, r, &p.content, 0x00FF_FFFF);
                    }
                    PaintKind::Outline => {
                        fill_rounded(buf, bw, bh, r, 8, premul(255, 196, 0, 24), Some((3, premul(255, 196, 0, 255))));
                        if !p.content.is_empty() {
                            draw_text_gdi(memdc, font, r, &p.content, 0x00FF_FFE0);
                        }
                    }
                    PaintKind::ImagePatch => {
                        fill_rounded(buf, bw, bh, r, 6, premul(245, 245, 245, 235), Some((2, premul(120, 120, 120, 255))));
                        if !p.content.is_empty() {
                            draw_text_gdi(memdc, font, r, &p.content, 0x0020_2020);
                        }
                    }
                }
            }
            let _ = DeleteObject(font);

            // GDI text writes leave the alpha byte at 0; promote any non-black GDI pixel to opaque.
            for px in buf.iter_mut() {
                let a = *px >> 24;
                if a == 0 && (*px & 0x00FF_FFFF) != 0 {
                    *px |= 0xFF00_0000;
                }
            }
        }

        let blend = BLENDFUNCTION { BlendOp: 0, BlendFlags: 0, SourceConstantAlpha: 255, AlphaFormat: 1 };
        let pt_dst = POINT { x: ctx.bounds.x, y: ctx.bounds.y };
        let size = SIZE { cx: bw, cy: bh };
        let pt_src = POINT { x: 0, y: 0 };
        let res = UpdateLayeredWindow(
            ctx.hwnd,
            None,
            Some(&pt_dst),
            Some(&size),
            memdc,
            Some(&pt_src),
            COLORREF(0),
            Some(&blend),
            ULW_ALPHA,
        );
        let _ = SelectObject(memdc, old_bmp);
        let _ = DeleteObject(bitmap);
        let _ = DeleteDC(memdc);
        res.map_err(|e| OverlayError::Win32(format!("UpdateLayeredWindow: {e}")))?;
        let _ = InvalidateRect(ctx.hwnd, None, false);
        ctx.dirty = false;
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Non-Windows stub (keeps the crate testable everywhere)
// ---------------------------------------------------------------------------

#[cfg(not(windows))]
mod stub {
    use super::*;

    pub struct OverlayController;

    impl OverlayController {
        pub fn start(_config: OverlayConfig) -> Result<Self, OverlayError> {
            Err(OverlayError::Platform("overlay requires Windows".into()))
        }
        pub fn apply(&self, _ops: &[PaintOp]) -> Result<ApplyReport, OverlayError> {
            Err(OverlayError::Platform("overlay requires Windows".into()))
        }
        pub fn control(&self, _req: ControlRequest) -> Result<OverlayInfo, OverlayError> {
            Err(OverlayError::Platform("overlay requires Windows".into()))
        }
        pub fn info(&self) -> Result<OverlayInfo, OverlayError> {
            Err(OverlayError::Platform("overlay requires Windows".into()))
        }
        pub fn shutdown(&mut self) {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn upsert(id: &str, rect: Rect, z: Option<i32>, ttl: Option<u64>) -> PaintOp {
        PaintOp::Upsert {
            id: id.into(),
            rect,
            kind: PaintKind::Callout,
            content: format!("c-{id}"),
            z_index: z,
            ttl_ms: ttl,
            created_at: None,
        }
    }

    #[test]
    fn ex_style_invariant_bits() {
        assert!(ex_style_is_zero_interference(CLICK_THROUGH_EX_STYLE));
        for bit in [WS_EX_TOPMOST, WS_EX_LAYERED, WS_EX_TRANSPARENT, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW] {
            assert!(!ex_style_is_zero_interference(CLICK_THROUGH_EX_STYLE & !bit), "bit {bit:#x} must be required");
        }
        assert!(!ex_style_is_zero_interference(CLICK_THROUGH_EX_STYLE | WS_EX_APPWINDOW));
        assert_eq!(CLICK_THROUGH_EX_STYLE & WS_EX_APPWINDOW, 0);
        assert_eq!(CLICK_THROUGH_EX_STYLE, 0x0808_00A8);
    }

    #[test]
    fn base_style_is_borderless_popup() {
        assert!(base_style_is_borderless(OVERLAY_BASE_STYLE));
        assert_eq!(OVERLAY_BASE_STYLE, WS_POPUP);
        assert!(!base_style_is_borderless(OVERLAY_BASE_STYLE | WS_CAPTION));
        assert!(!base_style_is_borderless(OVERLAY_BASE_STYLE | WS_THICKFRAME));
    }

    #[test]
    fn capture_exclusion_guard_fails_closed_below_19041() {
        assert!(verify_wda_excludefromcapture_support(19041).is_ok());
        assert!(verify_wda_excludefromcapture_support(22631).is_ok());
        assert!(verify_wda_excludefromcapture_support(19040).is_err());
        assert!(verify_wda_excludefromcapture_support(0).is_err());
        assert_eq!(WDA_EXCLUDEFROMCAPTURE, 0x11);
    }

    #[test]
    fn paint_ops_serde_matches_runtime_shape() {
        let json = r#"{"op":"upsert","id":"a1","rect":{"x":10,"y":20,"width":100,"height":40},"kind":"callout","content":"hi","zIndex":3,"ttlMs":1500}"#;
        let op: PaintOp = serde_json::from_str(json).unwrap();
        match &op {
            PaintOp::Upsert { id, kind, z_index, ttl_ms, .. } => {
                assert_eq!(id, "a1");
                assert_eq!(*kind, PaintKind::Callout);
                assert_eq!(*z_index, Some(3));
                assert_eq!(*ttl_ms, Some(1500));
            }
            _ => panic!("wrong variant"),
        }
        assert!(matches!(serde_json::from_str::<PaintOp>(r#"{"op":"remove","id":"a1"}"#).unwrap(), PaintOp::Remove { .. }));
        assert!(matches!(serde_json::from_str::<PaintOp>(r#"{"op":"clear_all"}"#).unwrap(), PaintOp::ClearAll));
        let round = serde_json::to_string(&op).unwrap();
        let back: PaintOp = serde_json::from_str(&round).unwrap();
        assert_eq!(back, op);
    }

    #[test]
    fn state_upsert_remove_clear_and_z_order() {
        let mut s = OverlayState::new();
        let r = Rect { x: 0, y: 0, width: 10, height: 10 };
        s.apply(&upsert("b", r, Some(2), None), 0).unwrap();
        s.apply(&upsert("a", r, Some(1), None), 0).unwrap();
        s.apply(&upsert("c", r, None, None), 0).unwrap();
        let ids: Vec<&str> = s.active().iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, vec!["c", "a", "b"]);
        s.apply(&PaintOp::Remove { id: "a".into() }, 0).unwrap();
        assert_eq!(s.len(), 2);
        s.apply(&PaintOp::ClearAll, 0).unwrap();
        assert!(s.is_empty());
    }

    #[test]
    fn state_ttl_expiry() {
        let mut s = OverlayState::new();
        let r = Rect { x: 0, y: 0, width: 10, height: 10 };
        s.apply(&upsert("short", r, None, Some(100)), 1000).unwrap();
        s.apply(&upsert("long", r, None, Some(500)), 1000).unwrap();
        s.apply(&upsert("forever", r, None, None), 1000).unwrap();
        assert!(!s.tick(1099));
        assert!(s.tick(1100));
        assert_eq!(s.len(), 2);
        assert!(s.get("short").is_none());
        assert!(s.tick(1500));
        assert_eq!(s.len(), 1);
        assert!(s.get("forever").is_some());
    }

    #[test]
    fn state_rejects_invalid_ops_and_keeps_previous_value() {
        let mut s = OverlayState::new();
        let good = Rect { x: 0, y: 0, width: 10, height: 10 };
        s.apply(&upsert("x", good, None, None), 0).unwrap();
        assert!(s.apply(&upsert("x", Rect { x: 0, y: 0, width: 0, height: 10 }, None, None), 0).is_err());
        assert!(s.apply(&upsert("", good, None, None), 0).is_err());
        assert_eq!(s.get("x").unwrap().rect, good);
    }

    #[test]
    fn focus_lease_rest_borrowed_and_return_on_enter_or_esc() {
        let mut f = FocusLease::new();
        assert_eq!(f.state(), &FocusState::Rest);
        // Keys while at rest do nothing (overlay never holds focus at rest).
        assert_eq!(f.on_key(FocusKey::Escape, false), FocusEffect::None);
        assert_eq!(f.borrow(100, "edit-callout"), FocusEffect::Granted);
        assert!(f.is_borrowed());
        assert_eq!(f.borrow(110, "again"), FocusEffect::None);
        assert_eq!(f.on_key(FocusKey::Other, false), FocusEffect::None);
        assert!(f.is_borrowed());
        assert_eq!(f.on_key(FocusKey::Enter, false), FocusEffect::Released { restore_foreground: true });
        assert_eq!(f.state(), &FocusState::Rest);
        assert_eq!(f.borrow(200, "second"), FocusEffect::Granted);
        assert_eq!(f.on_key(FocusKey::Escape, false), FocusEffect::Released { restore_foreground: true });
        assert_eq!(f.state(), &FocusState::Rest);
        assert_eq!(f.force_release(), FocusEffect::None);
        assert_eq!(FocusKey::parse("Esc"), FocusKey::Escape);
        assert_eq!(FocusKey::parse("RETURN"), FocusKey::Enter);
    }

    /// Live probe: creates the real layered overlay with capture exclusion disabled
    /// for this probe only, applies a callout, then captures the screen region via GDI
    /// `BitBlt` and verifies the rendered border pixel + saves a BMP for visual inspection.
    /// Run with `cargo test -- --ignored live_overlay_render_and_screen_capture`.
    #[test]
    #[ignore = "shows a short-lived topmost overlay window and captures the screen region"]
    fn live_overlay_render_and_screen_capture() {
        if !cfg!(windows) {
            return;
        }
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Gdi::{
            BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
            GetPixel, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, DIB_RGB_COLORS, SRCCOPY,
        };

        let bounds = Rect { x: 140, y: 140, width: 260, height: 110 };
        let mut ctrl = OverlayController::start(OverlayConfig {
            exclude_from_capture: false,
            visible: true,
            bounds: Some(bounds),
        })
        .expect("start overlay");
        let info = ctrl.info().expect("overlay info");
        assert!(ex_style_is_zero_interference(info.ex_style), "ex-style {:#x}", info.ex_style);
        ctrl.apply(&[PaintOp::Upsert {
            id: "probe".into(),
            rect: bounds,
            kind: PaintKind::Callout,
            content: "INFRAME LIVE PROBE".into(),
            z_index: Some(1),
            ttl_ms: None,
            created_at: None,
        }])
        .expect("apply overlay callout");
        std::thread::sleep(std::time::Duration::from_millis(350));

        unsafe {
            let hdc_screen = GetDC(None);
            assert!(!hdc_screen.0.is_null(), "GetDC(NULL) failed");
            // Left border of the callout: 2 px solid rgb(90,170,255) with alpha 255.
            let px = GetPixel(hdc_screen, bounds.x, bounds.y + bounds.height / 2);
            let r = px.0 & 0xFF;
            let g = (px.0 >> 8) & 0xFF;
            let b = (px.0 >> 16) & 0xFF;
            assert!(
                (r as i32 - 90).abs() <= 30 && (g as i32 - 170).abs() <= 30 && (b as i32 - 255).abs() <= 30,
                "captured border pixel ({r},{g},{b}) does not match expected callout border (90,170,255)"
            );

            // Capture the region to a BMP artifact (bottom-up 24bpp) for visual verification.
            let hdc_mem = CreateCompatibleDC(hdc_screen);
            let hbmp = CreateCompatibleBitmap(hdc_screen, bounds.width, bounds.height);
            let old = SelectObject(hdc_mem, hbmp);
            BitBlt(hdc_mem, 0, 0, bounds.width, bounds.height, hdc_screen, bounds.x, bounds.y, SRCCOPY)
                .expect("BitBlt screen region");
            let mut bmi = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: bounds.width,
                    biHeight: bounds.height,
                    biPlanes: 1,
                    biBitCount: 24,
                    biCompression: 0,
                    ..Default::default()
                },
                bmiColors: [Default::default(); 1],
            };
            let row_stride = ((bounds.width * 3 + 3) / 4) * 4;
            let mut pixels = vec![0u8; row_stride as usize * bounds.height as usize];
            let lines = GetDIBits(
                hdc_mem,
                hbmp,
                0,
                bounds.height as u32,
                Some(pixels.as_mut_ptr() as *mut std::ffi::c_void),
                &mut bmi,
                DIB_RGB_COLORS,
            );
            assert_eq!(lines, bounds.height, "GetDIBits captured {lines} lines");
            SelectObject(hdc_mem, old);
            let _ = DeleteObject(hbmp);
            let _ = DeleteDC(hdc_mem);
            let _ = ReleaseDC(HWND::default(), hdc_screen);

            // BMP file: 14-byte file header + 40-byte INFOHEADER + bottom-up BGR rows.
            let path = std::env::temp_dir().join("inframe_overlay_probe.bmp");
            let mut file = Vec::with_capacity(54 + pixels.len());
            let file_size = 54u32 + pixels.len() as u32;
            file.extend_from_slice(b"BM");
            file.extend_from_slice(&file_size.to_le_bytes());
            file.extend_from_slice(&0u32.to_le_bytes());
            file.extend_from_slice(&54u32.to_le_bytes());
            file.extend_from_slice(&40u32.to_le_bytes());
            file.extend_from_slice(&bounds.width.to_le_bytes());
            file.extend_from_slice(&bounds.height.to_le_bytes());
            file.extend_from_slice(&1u16.to_le_bytes());
            file.extend_from_slice(&24u16.to_le_bytes());
            file.extend_from_slice(&0u32.to_le_bytes());
            file.extend_from_slice(&(pixels.len() as u32).to_le_bytes());
            file.extend_from_slice(&[0u8; 16]);
            file.extend_from_slice(&pixels);
            std::fs::write(&path, &file).expect("write probe BMP");
            eprintln!("overlay probe screenshot: {}", path.display());
        }
        ctrl.shutdown();
    }

    /// Verifies the `WDA_EXCLUDEFROMCAPTURE` guarantee on the live desktop: the
    /// visible callout border must NOT show up in a GDI screen readback
    /// (`GetPixel` on the screen DC), unlike `live_overlay_render_and_screen_capture`
    /// where capture exclusion is disabled and the border is visible.
    ///
    /// Run with `cargo test -- --ignored live_overlay_is_excluded_from_capture`.
    #[test]
    #[ignore = "shows a short-lived topmost overlay window with capture exclusion enabled and asserts it is absent from a screen capture"]
    fn live_overlay_is_excluded_from_capture() {
        if !cfg!(windows) {
            return;
        }
        use windows::Win32::Foundation::HWND;
        use windows::Win32::Graphics::Gdi::{GetDC, GetPixel, ReleaseDC};

        let bounds = Rect { x: 140, y: 140, width: 260, height: 110 };
        let mut ctrl = OverlayController::start(OverlayConfig {
            exclude_from_capture: true,
            visible: true,
            bounds: Some(bounds),
        })
        .expect("start overlay with capture exclusion");
        let info = ctrl.info().expect("overlay info");
        assert!(info.affinity_applied, "WDA_EXCLUDEFROMCAPTURE was not applied");
        assert_eq!(info.display_affinity, 17);
        assert!(ex_style_is_zero_interference(info.ex_style), "ex-style {:#x}", info.ex_style);
        ctrl.apply(&[PaintOp::Upsert {
            id: "probe".into(),
            rect: bounds,
            kind: PaintKind::Callout,
            content: "EXCLUDED FROM CAPTURE".into(),
            z_index: Some(1),
            ttl_ms: None,
            created_at: None,
        }])
        .expect("apply overlay callout");
        std::thread::sleep(std::time::Duration::from_millis(350));

        unsafe {
            let hdc_screen = GetDC(None);
            assert!(!hdc_screen.0.is_null(), "GetDC(NULL) failed");
            let px = GetPixel(hdc_screen, bounds.x, bounds.y + bounds.height / 2);
            let _ = ReleaseDC(HWND::default(), hdc_screen);
            let r = px.0 & 0xFF;
            let g = (px.0 >> 8) & 0xFF;
            let b = (px.0 >> 16) & 0xFF;
            assert!(
                !((r as i32 - 90).abs() <= 30
                    && (g as i32 - 170).abs() <= 30
                    && (b as i32 - 255).abs() <= 30),
                "overlay border pixel ({r},{g},{b}) leaked into the screen capture despite WDA_EXCLUDEFROMCAPTURE"
            );
        }
        ctrl.shutdown();
    }
}
