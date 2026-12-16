//! P3 surface anchoring for the Windows Layer 1 daemon (issue #35 §1).
//!
//! Anchored paint ops are bound to an OS window; they must never float above
//! an unrelated window. This module provides:
//! - pure Z-order occluder subtraction (`visible_rects`) with unit tests,
//! - a `SetWinEventHook` watcher (foreground / minimize / location changes)
//!   that feeds an event queue instead of polling window geometry every frame,
//! - `capture_snapshot()` for the live Windows Z-order, exposed over IPC as
//!   `anchor/snapshot`, `anchor/watch`, `anchor/poll`.
//!
//! The TypeScript runtime consumes the snapshot with `projectAnchoredPaintOps`
//! (`runtime/src/surface.ts`) to clip/hide anchored primitives within one frame.

use serde::Serialize;
use serde_json::{json, Value};

/// Integer screen rectangle (pixels).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RectI {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

impl RectI {
    pub fn area(self) -> i64 {
        (self.width.max(0) as i64) * (self.height.max(0) as i64)
    }

    fn right(self) -> i32 { self.x.saturating_add(self.width) }
    fn bottom(self) -> i32 { self.y.saturating_add(self.height) }
}

pub fn intersect(a: RectI, b: RectI) -> Option<RectI> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = a.right().min(b.right());
    let bottom = a.bottom().min(b.bottom());
    if right <= x || bottom <= y { return None; }
    Some(RectI { x, y, width: right - x, height: bottom - y })
}

/// Guillotine subtraction returning disjoint `a \ b` pieces.
pub fn subtract(a: RectI, b: RectI) -> Vec<RectI> {
    let Some(overlap) = intersect(a, b) else { return vec![a] };
    let mut out = Vec::with_capacity(4);
    let mut push = |r: RectI| { if r.width > 0 && r.height > 0 { out.push(r) } };
    push(RectI { x: a.x, y: a.y, width: overlap.x - a.x, height: a.height });
    push(RectI { x: overlap.right(), y: a.y, width: a.right() - overlap.right(), height: a.height });
    push(RectI { x: overlap.x, y: a.y, width: overlap.width, height: overlap.y - a.y });
    push(RectI { x: overlap.x, y: overlap.bottom(), width: overlap.width, height: a.bottom() - overlap.bottom() });
    out
}

/// Subtracts all Z-order occluders from a target rectangle.
pub fn visible_rects(target: RectI, occluders: &[RectI]) -> Vec<RectI> {
    let mut pieces = vec![target];
    for occluder in occluders {
        pieces = pieces.into_iter().flat_map(|p| subtract(p, *occluder)).collect();
    }
    pieces
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowSurface {
    pub hwnd: i64,
    /// 0 = topmost window in Z-order enumeration.
    pub z_order: usize,
    pub visible: bool,
    pub minimized: bool,
    pub client_rect: RectI,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceSnapshot {
    pub foreground_hwnd: i64,
    pub windows: Vec<WindowSurface>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VisibilityPolicy {
    /// Hide unless the target window is the foreground window (issue #35 AC1).
    OnForeground,
    /// Keep any unoccluded area (issue #35 AC2, always-on-top side panels).
    FollowSurface,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SurfaceVisibility {
    pub hwnd: i64,
    pub foreground: bool,
    pub minimized: bool,
    pub anchored_visible: bool,
    pub visible_rects: Vec<RectI>,
}

/// Computes the anchored window's visible geometry from a snapshot; no OS calls.
pub fn surface_visibility(
    hwnd: i64,
    snapshot: &SurfaceSnapshot,
    policy: VisibilityPolicy,
) -> SurfaceVisibility {
    let target = snapshot.windows.iter().find(|w| w.hwnd == hwnd);
    let foreground = snapshot.foreground_hwnd == hwnd;
    let Some(target) = target else {
        return SurfaceVisibility { hwnd, foreground, minimized: false, anchored_visible: false, visible_rects: vec![] };
    };
    let occluders: Vec<RectI> = snapshot
        .windows
        .iter()
        .filter(|w| w.z_order < target.z_order && w.visible && !w.minimized)
        .map(|w| w.client_rect)
        .collect();
    let rects = if target.visible && !target.minimized && target.client_rect.area() > 0 {
        visible_rects(target.client_rect, &occluders)
    } else {
        vec![]
    };
    let anchored_visible = !rects.is_empty()
        && (policy == VisibilityPolicy::FollowSurface || foreground);
    SurfaceVisibility {
        hwnd,
        foreground,
        minimized: target.minimized,
        anchored_visible,
        visible_rects: if anchored_visible { rects } else { vec![] },
    }
}

/// Event delivered by the WinEvent hook (consumed via `anchor/poll`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnchorEvent {
    pub kind: &'static str,
    pub hwnd: i64,
}

#[derive(Debug)]
pub struct WinEventWatcher {
    events: std::sync::Arc<std::sync::Mutex<Vec<AnchorEvent>>>,
    running: std::sync::Arc<std::sync::atomic::AtomicBool>,
    #[cfg(windows)]
    thread: Option<std::thread::JoinHandle<()>>,
    #[cfg(windows)]
    thread_id: std::sync::Arc<std::sync::atomic::AtomicU32>,
}

impl Default for WinEventWatcher {
    fn default() -> Self { Self::new() }
}

impl WinEventWatcher {
    pub fn new() -> Self {
        Self {
            events: std::sync::Arc::new(std::sync::Mutex::new(Vec::new())),
            running: std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false)),
            #[cfg(windows)]
            thread: None,
            #[cfg(windows)]
            thread_id: std::sync::Arc::new(std::sync::atomic::AtomicU32::new(0)),
        }
    }

    pub fn is_running(&self) -> bool {
        self.running.load(std::sync::atomic::Ordering::Acquire)
    }

    pub fn drain(&self) -> Vec<AnchorEvent> {
        let mut q = self.events.lock().unwrap_or_else(|e| e.into_inner());
        std::mem::take(&mut *q)
    }

    pub fn push_for_test(&self, kind: &'static str, hwnd: i64) {
        self.events.lock().unwrap_or_else(|e| e.into_inner()).push(AnchorEvent { kind, hwnd });
    }

    #[cfg(not(windows))]
    pub fn start(&mut self) -> Result<(), String> { Err("WinEventHook requires Windows".into()) }

    #[cfg(not(windows))]
    pub fn stop(&mut self) {}

    /// Registers an out-of-context hook on a dedicated message-pump thread.
    /// Windows calls the callback on the installing thread, which must pump
    /// messages — hence the thread. Stopping sets the atomic flag; the pump
    /// notices it and unhooks.
    #[cfg(windows)]
    pub fn start(&mut self) -> Result<(), String> {
        if self.is_running() { return Ok(()); }
        use windows::Win32::Foundation::{HMODULE, HWND};
        use windows::Win32::System::Threading::GetCurrentThreadId;
        use windows::Win32::UI::Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent};
        use windows::Win32::UI::WindowsAndMessaging::{
            GetMessageW, MSG, EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_FOREGROUND,
            EVENT_SYSTEM_MINIMIZESTART, EVENT_SYSTEM_MINIMIZEEND, WINEVENT_OUTOFCONTEXT,
        };

        let events = self.events.clone();
        let running = self.running.clone();
        let thread_id = self.thread_id.clone();
        running.store(true, std::sync::atomic::Ordering::Release);
        let thread = std::thread::spawn(move || {
            thread_id.store(unsafe { GetCurrentThreadId() }, std::sync::atomic::Ordering::Release);
            unsafe extern "system" fn callback(
                _hook: HWINEVENTHOOK,
                event: u32,
                hwnd: HWND,
                _id_object: i32,
                _id_child: i32,
                _event_thread: u32,
                _event_ms: u32,
            ) {
                // Captured via thread_local below (set before the hook is installed).
                if let Some(sender) = HOOK_EVENTS.with(|s| s.borrow().clone()) {
                    let kind = if event == EVENT_SYSTEM_FOREGROUND {
                        "foreground"
                    } else if event == EVENT_SYSTEM_MINIMIZESTART {
                        "minimize_start"
                    } else if event == EVENT_SYSTEM_MINIMIZEEND {
                        "minimize_end"
                    } else {
                        "location_change"
                    };
                    sender.lock().unwrap_or_else(|e| e.into_inner()).push(AnchorEvent { kind, hwnd: hwnd.0 as i64 });
                }
            }
            thread_local! {
                static HOOK_EVENTS: std::cell::RefCell<Option<std::sync::Arc<std::sync::Mutex<Vec<AnchorEvent>>>>> = std::cell::RefCell::new(None);
            }
            HOOK_EVENTS.with(|s| *s.borrow_mut() = Some(events.clone()));
            unsafe {
                // WinEvent ids live in two disjoint ranges (system: 0x0001..,
                // object: 0x8000..). Windows only delivers a range when the
                // hook stays inside one range, so use two hooks instead of one
                // spanning FOREGROUND..LOCATIONCHANGE.
                let system_hook = SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_MINIMIZEEND,
                    HMODULE::default(),
                    Some(callback),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                );
                let object_hook = SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_LOCATIONCHANGE,
                    HMODULE::default(),
                    Some(callback),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                );
                if system_hook.0.is_null() || object_hook.0.is_null() {
                    if !system_hook.0.is_null() { let _ = UnhookWinEvent(system_hook); }
                    if !object_hook.0.is_null() { let _ = UnhookWinEvent(object_hook); }
                    running.store(false, std::sync::atomic::Ordering::Release);
                    return;
                }
                let mut msg = MSG::default();
                while running.load(std::sync::atomic::Ordering::Acquire) {
                    // GetMessageW blocks; anchor/poll never polls geometry. The
                    // stop path posts WM_QUIT to this thread's queue.
                    let res = GetMessageW(&mut msg, HWND::default(), 0, 0);
                    if !res.as_bool() || msg.message == 0x0012 { break; } // WM_QUIT
                    let _ = windows::Win32::UI::WindowsAndMessaging::TranslateMessage(&msg);
                    let _ = windows::Win32::UI::WindowsAndMessaging::DispatchMessageW(&msg);
                }
                let _ = UnhookWinEvent(system_hook);
                let _ = UnhookWinEvent(object_hook);
            }
        });
        self.thread = Some(thread);
        Ok(())
    }

    #[cfg(windows)]
    pub fn stop(&mut self) {
        self.running.store(false, std::sync::atomic::Ordering::Release);
        if let Some(thread) = self.thread.take() {
            // WM_QUIT unblocks GetMessageW; wait briefly for the thread to publish its id.
            let mut tid = 0;
            for _ in 0..50 {
                tid = self.thread_id.load(std::sync::atomic::Ordering::Acquire);
                if tid != 0 { break; }
                std::thread::sleep(std::time::Duration::from_millis(10));
            }
            if tid != 0 {
                unsafe {
                    use windows::Win32::Foundation::{LPARAM, WPARAM};
                    use windows::Win32::UI::WindowsAndMessaging::PostThreadMessageW;
                    let _ = PostThreadMessageW(tid, 0x0012, WPARAM(0), LPARAM(0));
                }
            }
            let _ = thread.join();
            self.thread_id.store(0, std::sync::atomic::Ordering::Release);
        }
    }
}

/// Captures the live top-level Z-order snapshot (window rects; conservative for
/// layered windows). `EnumWindows` enumerates topmost-first, giving `z_order`.
#[cfg(windows)]
pub fn capture_snapshot() -> Result<SurfaceSnapshot, String> {
    use windows::Win32::Foundation::{HWND, LPARAM};
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    use windows::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetForegroundWindow, GetWindowRect, IsIconic, IsWindowVisible,
    };
    let mut windows = Vec::new();
    unsafe extern "system" fn enum_cb(
        hwnd: HWND,
        lparam: LPARAM,
    ) -> windows::Win32::Foundation::BOOL {
        let list = &mut *(lparam.0 as *mut Vec<WindowSurface>);
        if IsWindowVisible(hwnd).as_bool() {
            // DWM-cloaked windows (suspended UWP apps, shell/input helper
            // windows) are enumerated as visible but paint nothing and must
            // never count as occluders of the host surface.
            let mut cloaked: u32 = 0;
            if DwmGetWindowAttribute(
                hwnd,
                DWMWA_CLOAKED,
                &mut cloaked as *mut u32 as *mut std::ffi::c_void,
                4,
            )
            .is_ok()
                && cloaked != 0
            {
                return true.into();
            }
            let mut rect = windows::Win32::Foundation::RECT::default();
            if GetWindowRect(hwnd, &mut rect).is_ok() {
                let z_order = list.len();
                list.push(WindowSurface {
                    hwnd: hwnd.0 as i64,
                    z_order,
                    visible: true,
                    minimized: IsIconic(hwnd).as_bool(),
                    client_rect: RectI {
                        x: rect.left,
                        y: rect.top,
                        width: rect.right - rect.left,
                        height: rect.bottom - rect.top,
                    },
                });
            }
        }
        true.into()
    }
    unsafe {
        let foreground = GetForegroundWindow().0 as i64;
        EnumWindows(Some(enum_cb), LPARAM(&mut windows as *mut Vec<WindowSurface> as isize))
            .map_err(|e| format!("EnumWindows: {e}"))?;
        Ok(SurfaceSnapshot { foreground_hwnd: foreground, windows })
    }
}

#[cfg(not(windows))]
pub fn capture_snapshot() -> Result<SurfaceSnapshot, String> {
    Err("anchor snapshot requires Windows".into())
}

/// Returns a copy of the live snapshot with `excluded` HWNDs removed and
/// `z_order` re-indexed densely from 0. The daemon excludes its own topmost
/// click-through overlay so it never counts as an occluder of the host surface.
pub fn exclude_windows(snapshot: &SurfaceSnapshot, excluded: &[i64]) -> SurfaceSnapshot {
    let mut windows = Vec::with_capacity(snapshot.windows.len());
    for window in &snapshot.windows {
        if excluded.contains(&window.hwnd) {
            continue;
        }
        let mut copy = window.clone();
        copy.z_order = windows.len();
        windows.push(copy);
    }
    SurfaceSnapshot { foreground_hwnd: snapshot.foreground_hwnd, windows }
}

pub fn snapshot_json(snapshot: &SurfaceSnapshot, hwnd: i64, policy: VisibilityPolicy) -> Value {
    let visibility = surface_visibility(hwnd, snapshot, policy);
    let windows: Vec<Value> = snapshot
        .windows
        .iter()
        .map(|w| {
            json!({
                "hwnd": w.hwnd,
                "zOrder": w.z_order,
                "visible": w.visible,
                "minimized": w.minimized,
                "clientRect": {
                    "x": w.client_rect.x,
                    "y": w.client_rect.y,
                    "width": w.client_rect.width,
                    "height": w.client_rect.height,
                },
            })
        })
        .collect();
    json!({
        "foregroundHwnd": snapshot.foreground_hwnd,
        "windowCount": snapshot.windows.len(),
        "windows": windows,
        "target": visibility,
        "policy": match policy { VisibilityPolicy::OnForeground => "on_foreground", VisibilityPolicy::FollowSurface => "follow_surface" },
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn win(hwnd: i64, z: usize, x: i32, minimized: bool) -> WindowSurface {
        WindowSurface { hwnd, z_order: z, visible: true, minimized, client_rect: RectI { x, y: 0, width: 200, height: 600 } }
    }

    #[test]
    fn occluder_subtraction_handles_full_partial_and_multiple_windows() {
        let target = RectI { x: 0, y: 0, width: 100, height: 100 };
        assert_eq!(intersect(target, RectI { x: 120, y: 0, width: 10, height: 10 }), None);
        assert_eq!(subtract(target, target), Vec::<RectI>::new());
        assert_eq!(visible_rects(target, &[target]), Vec::<RectI>::new());
        let pieces = visible_rects(target, &[RectI { x: 25, y: 25, width: 50, height: 50 }]);
        assert_eq!(pieces.len(), 4);
        assert_eq!(pieces.iter().map(|r| r.area()).sum::<i64>(), 100 * 100 - 50 * 50);
    }

    #[test]
    fn anchored_visibility_follows_foreground_and_z_order() {
        let snapshot = SurfaceSnapshot { foreground_hwnd: 1, windows: vec![win(2, 0, 150, false), win(1, 1, 100, false)] };
        let on = surface_visibility(1, &snapshot, VisibilityPolicy::OnForeground);
        assert!(on.anchored_visible);
        assert!(on.foreground);
        assert_eq!(on.visible_rects.len(), 1, "partially covered window keeps its uncovered strip");
        assert_eq!(on.visible_rects[0], RectI { x: 100, y: 0, width: 50, height: 600 });

        let switched = SurfaceSnapshot { foreground_hwnd: 2, ..snapshot.clone() };
        assert!(!surface_visibility(1, &switched, VisibilityPolicy::OnForeground).anchored_visible,
            "Alt+Tab away hides the annotation in one frame");
        assert!(surface_visibility(1, &switched, VisibilityPolicy::FollowSurface).anchored_visible);

        let minimized = SurfaceSnapshot { windows: vec![win(2, 0, 150, false), win(1, 1, 100, true)], ..snapshot.clone() };
        let v = surface_visibility(1, &minimized, VisibilityPolicy::OnForeground);
        assert!(v.minimized);
        assert!(v.visible_rects.is_empty());

        let covered = SurfaceSnapshot { windows: vec![win(2, 0, 80, false), win(1, 1, 80, false)], ..snapshot };
        let v = surface_visibility(1, &covered, VisibilityPolicy::FollowSurface);
        assert!(v.visible_rects.is_empty(), "fully covered window has no visible region");
        assert!(!v.anchored_visible);
    }

    #[test]
    fn watcher_queue_drains_once() {
        let watcher = WinEventWatcher::new();
        watcher.push_for_test("foreground", 42);
        watcher.push_for_test("location_change", 42);
        assert_eq!(watcher.drain().len(), 2);
        assert!(watcher.drain().is_empty());
    }

    #[test]
    fn snapshot_json_reports_target_geometry() {
        let snapshot = SurfaceSnapshot { foreground_hwnd: 1, windows: vec![win(1, 0, 100, false)] };
        let json = snapshot_json(&snapshot, 1, VisibilityPolicy::OnForeground);
        assert_eq!(json["foregroundHwnd"], 1);
        assert_eq!(json["target"]["anchoredVisible"], true);
        assert_eq!(json["target"]["visibleRects"][0]["width"], 200);
        assert_eq!(json["windows"].as_array().unwrap().len(), 1);
        assert_eq!(json["windows"][0]["hwnd"], 1);
        assert_eq!(json["windows"][0]["zOrder"], 0);
        assert_eq!(json["windows"][0]["clientRect"]["x"], 100);
    }

    #[test]
    fn overlay_self_window_is_excluded_from_snapshot_and_z_order_compacted() {
        let snapshot = SurfaceSnapshot {
            foreground_hwnd: 1,
            windows: vec![win(900, 0, 0, false), win(1, 1, 100, false), win(2, 2, 300, false)],
        };
        let filtered = exclude_windows(&snapshot, &[900]);
        assert_eq!(filtered.windows.iter().map(|w| w.hwnd).collect::<Vec<_>>(), vec![1, 2]);
        assert_eq!(filtered.windows[0].z_order, 0);
        assert_eq!(filtered.windows[1].z_order, 1);
        let json = snapshot_json(&filtered, 1, VisibilityPolicy::OnForeground);
        assert_eq!(json["windows"].as_array().unwrap().len(), 2);
        assert_eq!(json["target"]["anchoredVisible"], true);
    }

    /// Live probe: installs real `SetWinEventHook`s, focuses an owned probe
    /// window, and asserts the hook delivered live events while the OS reports
    /// that window as foreground. It then captures the live Z-order and verifies
    /// the window is reported as an anchored-visible surface. Focus is restored
    /// and the window destroyed before assertions so failures never leak a
    /// topmost window into the interactive desktop.
    ///
    /// Run with `cargo test -- --ignored live_winevent_hook_and_zorder_snapshot`.
    #[test]
    #[ignore = "subscribes to live WinEvent foreground changes and briefly focuses an owned probe window"]
    fn live_winevent_hook_and_zorder_snapshot() {
        if !cfg!(windows) { return; }

        unsafe extern "system" fn anchor_probe_wnd_proc(
            hwnd: windows::Win32::Foundation::HWND,
            msg: u32,
            wparam: windows::Win32::Foundation::WPARAM,
            lparam: windows::Win32::Foundation::LPARAM,
        ) -> windows::Win32::Foundation::LRESULT {
            windows::Win32::UI::WindowsAndMessaging::DefWindowProcW(hwnd, msg, wparam, lparam)
        }

        use windows::core::{w, PCWSTR};
        use windows::Win32::Foundation::BOOL;
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            keybd_event, SetActiveWindow, SetFocus, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, VK_MENU,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            BringWindowToTop, CreateWindowExW, DestroyWindow, GetForegroundWindow,
            GetWindowThreadProcessId, RegisterClassW, SetForegroundWindow, ShowWindow, SW_SHOW,
            WNDCLASSW, WNDCLASS_STYLES, WS_EX_TOOLWINDOW, WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        };

        unsafe {
            let module = GetModuleHandleW(None).expect("GetModuleHandleW");
            let class_name = w!("InframeAnchorProbe");
            let wc = WNDCLASSW {
                style: WNDCLASS_STYLES(0),
                lpfnWndProc: Some(anchor_probe_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: module.into(),
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: class_name,
            };
            assert!(RegisterClassW(&wc) != 0, "RegisterClassW failed");
            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                class_name,
                w!("Inframe anchor probe"),
                WS_POPUP | WS_VISIBLE,
                40, 40, 180, 90,
                None, None, None, None,
            ).expect("CreateWindowExW failed");
            let _ = ShowWindow(hwnd, SW_SHOW);

            let previous = GetForegroundWindow();
            let mut watcher = WinEventWatcher::new();
            watcher.start().expect("start WinEvent watcher");
            std::thread::sleep(std::time::Duration::from_millis(120));
            let _ = watcher.drain();

            let previous_tid = if previous.0.is_null() { 0 } else { GetWindowThreadProcessId(previous, None) };
            let me = GetCurrentThreadId();
            let attached = previous_tid != 0
                && previous_tid != me
                && AttachThreadInput(me, previous_tid, BOOL::from(true)).as_bool();
            let _ = BringWindowToTop(hwnd);
            // Pulsing ALT is the standard way to satisfy Windows foreground-lock
            // rules when a background test process briefly takes focus.
            keybd_event(VK_MENU.0 as u8, 0, KEYBD_EVENT_FLAGS(0), 0);
            keybd_event(VK_MENU.0 as u8, 0, KEYEVENTF_KEYUP, 0);
            let set_foreground = SetForegroundWindow(hwnd);
            let _ = SetActiveWindow(hwnd);
            let _ = SetFocus(hwnd);
            std::thread::sleep(std::time::Duration::from_millis(300));
            let events = watcher.drain();
            watcher.stop();
            if attached {
                let _ = AttachThreadInput(me, previous_tid, BOOL::from(false));
            }

            let foreground = GetForegroundWindow();
            let hwnd_i = hwnd.0 as i64;
            let foreground_event_seen = events.iter().any(|e| e.kind == "foreground" && e.hwnd == hwnd_i);
            let location_events = events.iter().filter(|e| e.kind == "location_change").count();
            let snapshot = capture_snapshot().ok();
            let visibility = snapshot
                .as_ref()
                .map(|s| surface_visibility(hwnd_i, s, VisibilityPolicy::OnForeground));

            // Destroy the probe before asserting so a failed probe never leaks
            // a topmost window into the interactive desktop.
            let _ = DestroyWindow(hwnd);
            if !previous.0.is_null() { let _ = SetForegroundWindow(previous); }

            eprintln!(
                "probe hwnd={hwnd_i} foreground={} set_foreground={} attached={attached} events={} location_events={location_events} foreground_event_seen={foreground_event_seen}",
                foreground.0 as i64,
                set_foreground.as_bool(),
                events.len()
            );
            assert!(location_events > 0, "WinEvent hook delivered no live location events");
            assert_eq!(foreground, hwnd, "probe window did not become foreground");
            let snapshot = snapshot.expect("capture live Z-order");
            assert_eq!(snapshot.foreground_hwnd, hwnd_i);
            let visibility = visibility.expect("surface visibility");
            assert!(visibility.anchored_visible && !visibility.visible_rects.is_empty());
            assert!(visibility.visible_rects.iter().map(|r| r.area()).sum::<i64>() > 0);
        }
    }

    /// Live probe for issue #35 AC2/AC3: creates two owned topmost popup windows,
    /// overlaps the target with an occluder, and checks the live OS Z-order
    /// snapshot clips the target to the uncovered strip. It then moves the
    /// occluder to fully cover, moves the target to an uncovered area (follow)
    /// and minimizes the target (hide). All windows are destroyed before
    /// assertions so failures never leak a topmost window into the desktop.
    ///
    /// Run with `cargo test -- --ignored live_occlusion_clip_and_move_follow`.
    #[test]
    #[ignore = "shows two owned topmost windows briefly to probe live occlusion clipping, move follow and minimize hide"]
    fn live_occlusion_clip_and_move_follow() {
        if !cfg!(windows) { return; }

        unsafe extern "system" fn occlusion_probe_wnd_proc(
            hwnd: windows::Win32::Foundation::HWND,
            msg: u32,
            wparam: windows::Win32::Foundation::WPARAM,
            lparam: windows::Win32::Foundation::LPARAM,
        ) -> windows::Win32::Foundation::LRESULT {
            windows::Win32::UI::WindowsAndMessaging::DefWindowProcW(hwnd, msg, wparam, lparam)
        }

        use windows::core::{w, PCWSTR};
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::UI::WindowsAndMessaging::{
            BringWindowToTop, CreateWindowExW, DestroyWindow, RegisterClassW, SetWindowPos,
            ShowWindow, HWND_TOPMOST, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SW_RESTORE,
            SW_SHOW, SW_MINIMIZE, WNDCLASSW, WNDCLASS_STYLES, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
            WS_POPUP, WS_VISIBLE,
        };

        unsafe {
            let module = GetModuleHandleW(None).expect("GetModuleHandleW");
            let class_name = w!("InframeAnchorOcclusionProbe");
            let wc = WNDCLASSW {
                style: WNDCLASS_STYLES(0),
                lpfnWndProc: Some(occlusion_probe_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: module.into(),
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: class_name,
            };
            let _ = RegisterClassW(&wc);
            let target = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                class_name,
                w!("Inframe anchor target"),
                WS_POPUP | WS_VISIBLE,
                60, 60, 320, 200,
                None, None, None, None,
            ).expect("create target window");
            let occluder = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                class_name,
                w!("Inframe anchor occluder"),
                WS_POPUP | WS_VISIBLE,
                200, 140, 200, 200,
                None, None, None, None,
            ).expect("create occluder window");
            let _ = ShowWindow(occluder, SW_SHOW);
            let _ = BringWindowToTop(occluder);
            std::thread::sleep(std::time::Duration::from_millis(200));

            let target_i = target.0 as i64;
            let occluder_i = occluder.0 as i64;
            let snapshot = capture_snapshot().expect("capture live Z-order");
            let occluder_z = snapshot.windows.iter().find(|w| w.hwnd == occluder_i).map(|w| w.z_order);
            let partial = surface_visibility(target_i, &snapshot, VisibilityPolicy::FollowSurface);
            let partial_snapshot = snapshot.clone();

            // Move the occluder to fully cover the target.
            let _ = SetWindowPos(occluder, HWND_TOPMOST, 60, 60, 320, 200, SWP_NOACTIVATE);
            std::thread::sleep(std::time::Duration::from_millis(120));
            let covered_snapshot = capture_snapshot().expect("capture covered Z-order");
            let covered = surface_visibility(target_i, &covered_snapshot, VisibilityPolicy::FollowSurface);

            // Move the target away from the occluder: fully visible again (follow).
            let _ = SetWindowPos(target, HWND_TOPMOST, 420, 320, 320, 200, SWP_NOACTIVATE);
            std::thread::sleep(std::time::Duration::from_millis(120));
            let moved_snapshot = capture_snapshot().expect("capture moved Z-order");
            let moved = surface_visibility(target_i, &moved_snapshot, VisibilityPolicy::FollowSurface);

            // Minimize the target: hidden regardless of geometry.
            let _ = ShowWindow(target, SW_MINIMIZE);
            std::thread::sleep(std::time::Duration::from_millis(120));
            let minimized_snapshot = capture_snapshot().expect("capture minimized Z-order");
            let minimized = surface_visibility(target_i, &minimized_snapshot, VisibilityPolicy::FollowSurface);
            let _ = ShowWindow(target, SW_RESTORE);
            let _ = SetWindowPos(occluder, HWND_TOPMOST, 0, 0, 1, 1, SWP_NOACTIVATE | SWP_NOMOVE | SWP_NOSIZE);

            // Destroy the probes before asserting.
            let _ = DestroyWindow(occluder);
            let _ = DestroyWindow(target);

            let partial_area: i64 = partial.visible_rects.iter().map(|r| r.area()).sum();
            let covered_area: i64 = covered.visible_rects.iter().map(|r| r.area()).sum();
            let moved_area: i64 = moved.visible_rects.iter().map(|r| r.area()).sum();
            eprintln!(
                "occluder_z={occluder_z:?} target_z={:?} partial_area={partial_area} covered_area={covered_area} moved_area={moved_area} minimized_visible={} minimized_min={}",
                partial_snapshot.windows.iter().find(|w| w.hwnd == target_i).map(|w| w.z_order),
                minimized.anchored_visible,
                minimized.minimized
            );
            let occluder_z = occluder_z.expect("occluder present in live snapshot");
            let target_z = partial_snapshot.windows.iter().find(|w| w.hwnd == target_i).expect("target present").z_order;
            assert!(occluder_z < target_z, "occluder must be above target in live Z-order");
            assert_eq!(partial_area, 320 * 200 - 180 * 120, "occluded strip is clipped exactly");
            assert_eq!(covered_area, 0, "fully covered target has no visible region");
            assert!(!covered.anchored_visible);
            assert_eq!(moved_area, 320 * 200, "moved target is fully visible");
            assert!(moved.anchored_visible);
            assert!(minimized.minimized);
            assert!(!minimized.anchored_visible);
            assert!(minimized.visible_rects.is_empty());
        }
    }
}
