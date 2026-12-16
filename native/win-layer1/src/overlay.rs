use crate::protocol::{
    OverlayPatch, OverlayPatchKind, OverlayStyle, PaintAnchor, PaintOperation, Rect,
};

pub const CLICK_THROUGH_EX_STYLE: u32 = 0x0000_0008 // WS_EX_TOPMOST
    | 0x0008_0000 // WS_EX_LAYERED
    | 0x0000_0020 // WS_EX_TRANSPARENT
    | 0x0000_0080 // WS_EX_TOOLWINDOW: no taskbar/Alt+Tab shell chrome
    | 0x0800_0000; // WS_EX_NOACTIVATE
/// Borderless popup-only window style: intentionally excludes WS_BORDER,
/// WS_DLGFRAME, WS_CAPTION and WS_THICKFRAME so annotations have no shell chrome.
pub const OVERLAY_WINDOW_STYLE: u32 = 0x8000_0000; // WS_POPUP

#[allow(clippy::too_many_arguments)]
pub fn patch_from_upsert(
    id: String,
    rect: Rect,
    kind: OverlayPatchKind,
    content: String,
    z_index: Option<i32>,
    ttl_ms: Option<u64>,
    created_at: Option<u64>,
    anchor: Option<PaintAnchor>,
    style: Option<OverlayStyle>,
) -> OverlayPatch {
    OverlayPatch {
        id,
        rect,
        kind,
        content,
        z_index: z_index.unwrap_or(0),
        ttl_ms,
        created_at: created_at.unwrap_or_else(now_ms),
        anchor,
        style,
        ephemeral: false,
    }
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

pub fn apply_patch_operation(patches: &mut Vec<OverlayPatch>, op: PaintOperation) {
    match op {
        PaintOperation::Upsert {
            id,
            rect,
            kind,
            content,
            z_index,
            ttl_ms,
            created_at,
            anchor,
            style,
        } => {
            patches.retain(|patch| patch.id != id);
            patches.push(patch_from_upsert(
                id, rect, kind, content, z_index, ttl_ms, created_at, anchor, style,
            ));
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Begin {
            stream_id,
            rect,
            kind,
            content,
            z_index,
            ttl_ms,
            anchor,
            style,
        } => {
            patches.retain(|patch| patch.id != stream_id);
            let mut patch = patch_from_upsert(
                stream_id, rect, kind, content, z_index, ttl_ms, None, anchor, style,
            );
            patch.ephemeral = true;
            patches.push(patch);
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Delta {
            stream_id,
            rect,
            kind,
            content,
            content_delta,
            z_index,
            anchor,
            style,
        } => {
            if let Some(patch) = patches.iter_mut().find(|patch| patch.id == stream_id) {
                if let Some(rect) = rect {
                    patch.rect = rect;
                }
                if let Some(kind) = kind {
                    patch.kind = kind;
                }
                if let Some(content) = content {
                    patch.content = content;
                }
                if let Some(delta) = content_delta {
                    patch.content.push_str(&delta);
                }
                if let Some(z_index) = z_index {
                    patch.z_index = z_index;
                }
                if anchor.is_some() {
                    patch.anchor = anchor;
                }
                if style.is_some() {
                    patch.style = style;
                }
            }
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Ready {
            stream_id,
            rect,
            kind,
            content,
            content_delta,
            z_index,
            ttl_ms,
            anchor,
            style,
        } => {
            if let Some(patch) = patches.iter_mut().find(|patch| patch.id == stream_id) {
                if let Some(rect) = rect {
                    patch.rect = rect;
                }
                if let Some(kind) = kind {
                    patch.kind = kind;
                }
                if let Some(content) = content {
                    patch.content = content;
                }
                if let Some(delta) = content_delta {
                    patch.content.push_str(&delta);
                }
                if let Some(z_index) = z_index {
                    patch.z_index = z_index;
                }
                if let Some(ttl_ms) = ttl_ms {
                    patch.ttl_ms = Some(ttl_ms);
                    patch.created_at = now_ms();
                }
                if anchor.is_some() {
                    patch.anchor = anchor;
                }
                if style.is_some() {
                    patch.style = style;
                }
                patch.ephemeral = false;
            }
            patches.sort_by_key(|patch| patch.z_index);
        }
        PaintOperation::Cancelled { stream_id } => {
            patches.retain(|patch| patch.id != stream_id);
        }
        PaintOperation::Remove { id } => patches.retain(|patch| patch.id != id),
        PaintOperation::ClearAll => patches.clear(),
    }
}

pub fn prune_expired(patches: &mut Vec<OverlayPatch>, now: u64) {
    patches.retain(|patch| {
        patch
            .ttl_ms
            .is_none_or(|ttl| now.saturating_sub(patch.created_at) < ttl)
    });
}

pub fn intersect_rect(a: Rect, b: Rect) -> Option<Rect> {
    let x = a.x.max(b.x);
    let y = a.y.max(b.y);
    let right = (a.x + a.width).min(b.x + b.width);
    let bottom = (a.y + a.height).min(b.y + b.height);
    if right > x && bottom > y {
        Some(Rect {
            x,
            y,
            width: right - x,
            height: bottom - y,
        })
    } else {
        None
    }
}

/// Subtract one rectangle from another, returning up to four non-overlapping rectangles.
pub fn subtract_rect(base: Rect, cut: Rect) -> Vec<Rect> {
    let Some(intersection) = intersect_rect(base, cut) else {
        return vec![base];
    };
    let mut out = Vec::with_capacity(4);
    let base_right = base.x + base.width;
    let base_bottom = base.y + base.height;
    let cut_right = intersection.x + intersection.width;
    let cut_bottom = intersection.y + intersection.height;
    if intersection.y > base.y {
        out.push(Rect {
            x: base.x,
            y: base.y,
            width: base.width,
            height: intersection.y - base.y,
        });
    }
    if cut_bottom < base_bottom {
        out.push(Rect {
            x: base.x,
            y: cut_bottom,
            width: base.width,
            height: base_bottom - cut_bottom,
        });
    }
    if intersection.x > base.x {
        out.push(Rect {
            x: base.x,
            y: intersection.y,
            width: intersection.x - base.x,
            height: intersection.height,
        });
    }
    if cut_right < base_right {
        out.push(Rect {
            x: cut_right,
            y: intersection.y,
            width: base_right - cut_right,
            height: intersection.height,
        });
    }
    out
}

/// Convert an anchor/current scroll ratio pair into approximate content pixels moved.
/// UIA exposes the scroll position as a 0..100 percentage of the scrollable range and
/// the view size as a percentage of the full content extent.
pub fn scroll_delta_px(
    anchor_ratio: f32,
    current_ratio: f32,
    view_size_percent: f32,
    viewport_px: u32,
) -> f32 {
    if !anchor_ratio.is_finite()
        || !current_ratio.is_finite()
        || !view_size_percent.is_finite()
        || view_size_percent <= 0.0
        || view_size_percent >= 100.0
    {
        return 0.0;
    }
    let viewport = viewport_px as f32;
    let content_px = viewport * 100.0 / view_size_percent;
    let scrollable_px = (content_px - viewport).max(0.0);
    (current_ratio - anchor_ratio) * scrollable_px
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overlay_window_is_popup_only_without_shell_border_bits() {
        assert_ne!(CLICK_THROUGH_EX_STYLE & 0x0000_0080, 0); // WS_EX_TOOLWINDOW
        assert_ne!(CLICK_THROUGH_EX_STYLE & 0x0800_0000, 0); // WS_EX_NOACTIVATE
        assert_ne!(OVERLAY_WINDOW_STYLE & 0x8000_0000, 0); // WS_POPUP
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0080_0000, 0); // WS_BORDER
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0040_0000, 0); // WS_DLGFRAME
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x00c0_0000, 0); // WS_CAPTION
        assert_eq!(OVERLAY_WINDOW_STYLE & 0x0004_0000, 0); // WS_THICKFRAME
    }

    #[test]
    fn upsert_replaces_by_id_and_clear_all_empties() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        apply_patch_operation(
            &mut patches,
            PaintOperation::Upsert {
                id: "a".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "one".into(),
                z_index: None,
                ttl_ms: None,
                created_at: Some(1),
                anchor: None,
                style: None,
            },
        );
        apply_patch_operation(
            &mut patches,
            PaintOperation::Upsert {
                id: "a".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "two".into(),
                z_index: None,
                ttl_ms: None,
                created_at: Some(2),
                anchor: None,
                style: None,
            },
        );
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].content, "two");
        apply_patch_operation(&mut patches, PaintOperation::ClearAll);
        assert!(patches.is_empty());
    }

    #[test]
    fn streaming_begin_delta_ready_cancel_updates_surface_incrementally() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 1,
            y: 2,
            width: 30,
            height: 40,
        };
        apply_patch_operation(
            &mut patches,
            PaintOperation::Begin {
                stream_id: "s".into(),
                rect,
                kind: OverlayPatchKind::Text,
                content: "a".into(),
                z_index: None,
                ttl_ms: None,
                anchor: None,
                style: None,
            },
        );
        apply_patch_operation(
            &mut patches,
            PaintOperation::Delta {
                stream_id: "s".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("+b".into()),
                z_index: None,
                anchor: None,
                style: None,
            },
        );
        assert_eq!(patches[0].content, "a+b");
        assert!(patches[0].ephemeral);
        apply_patch_operation(
            &mut patches,
            PaintOperation::Ready {
                stream_id: "s".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("+c".into()),
                z_index: None,
                ttl_ms: Some(50),
                anchor: None,
                style: None,
            },
        );
        assert_eq!(patches[0].content, "a+b+c");
        assert_eq!(patches[0].ttl_ms, Some(50));
        assert!(!patches[0].ephemeral);
        apply_patch_operation(
            &mut patches,
            PaintOperation::Cancelled {
                stream_id: "s".into(),
            },
        );
        assert!(patches.is_empty());
    }

    #[test]
    fn scroll_delta_uses_view_size_to_estimate_content_travel() {
        // 50% view means content is 2x viewport, so the full scrollable range is viewport px.
        assert_eq!(scroll_delta_px(0.25, 0.75, 50.0, 600), 300.0);
        assert_eq!(scroll_delta_px(0.0, 1.0, 100.0, 600), 0.0);
    }

    #[test]
    fn rect_subtraction_splits_top_bottom_left_right() {
        let base = Rect {
            x: 0,
            y: 0,
            width: 10,
            height: 10,
        };
        let cut = Rect {
            x: 3,
            y: 2,
            width: 4,
            height: 5,
        };
        let parts = subtract_rect(base, cut);
        let area: i32 = parts.iter().map(|rect| rect.width * rect.height).sum();
        assert_eq!(area, 80);
        assert!(parts
            .iter()
            .all(|rect| intersect_rect(*rect, cut).is_none()));
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::{mpsc, Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::{Duration, Instant};
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, ClientToScreen, CombineRgn, CreatePen, CreateRectRgn, CreateSolidBrush,
        DeleteObject, EndPaint, FillRect, FrameRect, GetStockObject, InvalidateRect, RoundRect,
        SelectObject, SetBkMode, SetTextColor, SetWindowRgn, TextOutW, UpdateWindow, BLACK_BRUSH,
        HBRUSH, HRGN, PAINTSTRUCT, PS_SOLID, RGN_OR, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetAncestor,
        GetClientRect, GetForegroundWindow, GetMessageW, GetSystemMetrics, GetTopWindow, GetWindow,
        GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible, PostThreadMessageW,
        RegisterClassW, SetLayeredWindowAttributes, SetProcessDPIAware, SetWindowDisplayAffinity,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, CREATESTRUCTW,
        EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
        EVENT_SYSTEM_MINIMIZESTART, GA_ROOT, GWLP_USERDATA, GW_HWNDNEXT, HWND_TOPMOST, LWA_ALPHA,
        LWA_COLORKEY, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE,
        WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WM_APP, WM_DESTROY, WM_NCCREATE,
        WM_PAINT, WNDCLASSW,
    };

    use uiautomation::patterns::UIScrollPattern;
    use uiautomation::types::Handle as UiaHandle;
    use uiautomation::UIAutomation;

    const WM_INFRAME_COMMAND: u32 = WM_APP + 41;
    const WM_INFRAME_REGION: u32 = WM_APP + 42;
    static OVERLAY_THREAD_ID: AtomicU32 = AtomicU32::new(0);

    struct OverlayWindowState {
        patches: Mutex<Vec<OverlayPatch>>,
    }

    pub enum OverlayCommand {
        Apply(PaintOperation, Option<mpsc::Sender<()>>),
        CancelEphemeral,
        Shutdown,
    }

    #[derive(Clone)]
    pub struct OverlayCommandSender {
        tx: mpsc::Sender<OverlayCommand>,
        thread_id: Arc<AtomicU32>,
    }

    impl OverlayCommandSender {
        pub fn send(&self, command: OverlayCommand) -> Result<(), String> {
            self.tx
                .send(command)
                .map_err(|_| "overlay thread is stopped".to_string())?;
            self.poke();
            Ok(())
        }

        fn poke(&self) {
            let tid = self.thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    let _ = PostThreadMessageW(tid, WM_INFRAME_COMMAND, WPARAM(0), LPARAM(0));
                }
            }
        }
    }

    pub struct OverlayHandle {
        sender: OverlayCommandSender,
        join: Option<JoinHandle<Result<(), String>>>,
    }

    impl OverlayHandle {
        pub fn spawn() -> Result<Self, String> {
            let (tx, rx) = mpsc::channel::<OverlayCommand>();
            let (ready_tx, ready_rx) = mpsc::channel::<Result<(), String>>();
            let thread_id = Arc::new(AtomicU32::new(0));
            let thread_id_clone = thread_id.clone();
            let join = thread::spawn(move || overlay_thread(rx, ready_tx, thread_id_clone));
            match ready_rx.recv_timeout(Duration::from_secs(5)) {
                Ok(Ok(())) => Ok(Self {
                    sender: OverlayCommandSender { tx, thread_id },
                    join: Some(join),
                }),
                Ok(Err(err)) => {
                    let _ = join.join();
                    Err(err)
                }
                Err(_) => Err("timed out waiting for overlay window creation".into()),
            }
        }

        pub fn apply(&self, op: PaintOperation) -> Result<(), String> {
            let (ack_tx, ack_rx) = mpsc::channel();
            self.sender.send(OverlayCommand::Apply(op, Some(ack_tx)))?;
            ack_rx
                .recv_timeout(Duration::from_millis(200))
                .map_err(|_| "overlay thread did not apply paint within 200ms".to_string())
        }

        pub fn cancel_ephemeral(&self) -> Result<(), String> {
            self.sender.send(OverlayCommand::CancelEphemeral)
        }

        pub fn command_sender(&self) -> OverlayCommandSender {
            self.sender.clone()
        }

        pub fn shutdown(mut self) -> Result<(), String> {
            let _ = self.sender.send(OverlayCommand::Shutdown);
            if let Some(join) = self.join.take() {
                join.join()
                    .map_err(|_| "overlay thread panicked".to_string())??;
            }
            Ok(())
        }
    }

    impl Drop for OverlayHandle {
        fn drop(&mut self) {
            if self.join.is_some() {
                let _ = self.sender.send(OverlayCommand::Shutdown);
                if let Some(join) = self.join.take() {
                    let _ = join.join();
                }
            }
        }
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn overlay_thread(
        rx: mpsc::Receiver<OverlayCommand>,
        ready_tx: mpsc::Sender<Result<(), String>>,
        thread_id: Arc<AtomicU32>,
    ) -> Result<(), String> {
        unsafe {
            let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
            let _ = SetProcessDPIAware();
        }

        let state = Box::new(OverlayWindowState {
            patches: Mutex::new(Vec::new()),
        });
        let state_ptr = Box::into_raw(state);
        let hwnd = match create_overlay_window(state_ptr) {
            Ok(hwnd) => hwnd,
            Err(err) => {
                unsafe { drop(Box::from_raw(state_ptr)) };
                let _ = ready_tx.send(Err(err.clone()));
                return Err(err);
            }
        };

        let current_thread_id = unsafe { windows::Win32::System::Threading::GetCurrentThreadId() };
        thread_id.store(current_thread_id, Ordering::SeqCst);
        OVERLAY_THREAD_ID.store(current_thread_id, Ordering::SeqCst);
        let event_hooks = unsafe {
            [
                SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_OBJECT_LOCATIONCHANGE,
                    EVENT_OBJECT_LOCATIONCHANGE,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_SYSTEM_MINIMIZESTART,
                    EVENT_SYSTEM_MINIMIZEEND,
                    None,
                    Some(overlay_win_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
            ]
        };
        refresh_overlay_region(hwnd, state_ptr);
        let _ = ready_tx.send(Ok(()));

        let mut should_quit = false;
        let mut region_dirty = false;
        let mut message = MSG::default();
        while !should_quit {
            let result = unsafe { GetMessageW(&mut message, None, 0, 0) }.0;
            if result <= 0 {
                break;
            }
            if message.message == WM_INFRAME_REGION {
                region_dirty = true;
            }
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            let mut paint_acks = Vec::new();
            while let Ok(command) = rx.try_recv() {
                match command {
                    OverlayCommand::Apply(op, ack) => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            apply_patch_operation(&mut patches, op);
                            prune_expired(&mut patches, now_ms());
                        }
                        if let Some(ack) = ack {
                            paint_acks.push(ack);
                        }
                        region_dirty = true;
                    }
                    OverlayCommand::CancelEphemeral => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            patches.retain(|patch| !patch.ephemeral);
                        }
                        region_dirty = true;
                    }
                    OverlayCommand::Shutdown => should_quit = true,
                }
            }
            if region_dirty {
                refresh_overlay_region(hwnd, state_ptr);
                region_dirty = false;
            }
            for ack in paint_acks {
                let _ = ack.send(());
            }
        }

        unsafe {
            for hook in event_hooks {
                if !hook.is_invalid() {
                    let _ = UnhookWinEvent(hook);
                }
            }
            let _ = DestroyWindow(hwnd);
            drop(Box::from_raw(state_ptr));
        }
        thread_id.store(0, Ordering::SeqCst);
        OVERLAY_THREAD_ID.store(0, Ordering::SeqCst);
        Ok(())
    }

    unsafe extern "system" fn overlay_win_event_proc(
        _hook: HWINEVENTHOOK,
        _event: u32,
        _hwnd: HWND,
        _id_object: i32,
        _id_child: i32,
        _event_thread: u32,
        _event_time: u32,
    ) {
        let tid = OVERLAY_THREAD_ID.load(Ordering::SeqCst);
        if tid != 0 {
            unsafe {
                let _ = PostThreadMessageW(tid, WM_INFRAME_REGION, WPARAM(0), LPARAM(0));
            }
        }
    }

    fn create_overlay_window(state: *mut OverlayWindowState) -> Result<HWND, String> {
        let class_name = wide("inframe.layer1.overlay");
        let window_name = wide("inframe layer1 overlay");
        unsafe {
            let module = GetModuleHandleW(PCWSTR::null()).map_err(|err| err.to_string())?;
            let class = WNDCLASSW {
                lpfnWndProc: Some(overlay_wndproc),
                hInstance: windows::Win32::Foundation::HINSTANCE(module.0),
                lpszClassName: PCWSTR::from_raw(class_name.as_ptr()),
                ..Default::default()
            };
            if RegisterClassW(&class) == 0 {
                let err = std::io::Error::last_os_error();
                if err.raw_os_error() != Some(1410) {
                    return Err(format!("RegisterClassW failed: {err}"));
                }
            }

            let x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            let hwnd = CreateWindowExW(
                WINDOW_EX_STYLE(CLICK_THROUGH_EX_STYLE),
                PCWSTR::from_raw(class_name.as_ptr()),
                PCWSTR::from_raw(window_name.as_ptr()),
                WINDOW_STYLE(OVERLAY_WINDOW_STYLE),
                x,
                y,
                width,
                height,
                None,
                None,
                Some(windows::Win32::Foundation::HINSTANCE(module.0)),
                Some(state.cast()),
            )
            .map_err(|err| format!("CreateWindowExW failed: {err}"))?;

            // Black is the transparent color key. The window region is already clipped to
            // active patches; color-keying additionally makes the interior of outline/glint
            // patches and rounded callout corners truly transparent instead of dimming the
            // desktop with a translucent black rectangle.
            SetLayeredWindowAttributes(hwnd, COLORREF(0), 235, LWA_ALPHA | LWA_COLORKEY)
                .map_err(|err| format!("SetLayeredWindowAttributes failed: {err}"))?;
            let capture_visible = std::env::var("INFRAME_OVERLAY_CAPTURE_VISIBLE")
                .ok()
                .is_some_and(|value| {
                    matches!(
                        value.trim().to_ascii_lowercase().as_str(),
                        "1" | "true" | "yes" | "on"
                    )
                });
            if !capture_visible {
                SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
                    .map_err(|err| format!("WDA_EXCLUDEFROMCAPTURE failed closed: {err}"))?;
            }
            SetWindowPos(
                hwnd,
                Some(HWND_TOPMOST),
                x,
                y,
                width,
                height,
                SWP_NOACTIVATE,
            )
            .map_err(|err| format!("SetWindowPos failed: {err}"))?;
            let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
            Ok(hwnd)
        }
    }

    unsafe extern "system" fn overlay_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        match msg {
            WM_NCCREATE => {
                let create = &*(lparam.0 as *const CREATESTRUCTW);
                SetWindowLongPtrW(hwnd, GWLP_USERDATA, create.lpCreateParams as isize);
                DefWindowProcW(hwnd, msg, wparam, lparam)
            }
            WM_PAINT => {
                let mut paint = PAINTSTRUCT::default();
                let hdc = BeginPaint(hwnd, &mut paint);
                if let Some(state) =
                    (GetWindowLongPtrW(hwnd, GWLP_USERDATA) as *const OverlayWindowState).as_ref()
                {
                    let transparent = GetStockObject(BLACK_BRUSH);
                    FillRect(hdc, &paint.rcPaint, HBRUSH(transparent.0));
                    if let Ok(mut patches) = state.patches.lock() {
                        prune_expired(&mut patches, now_ms());
                        let origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
                        let origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
                        for patch in patches.iter() {
                            draw_patch(hdc, patch, origin_x, origin_y);
                        }
                    }
                }
                let _ = EndPaint(hwnd, &paint);
                LRESULT(0)
            }
            WM_DESTROY => LRESULT(0),
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    fn hwnd_from_isize(value: isize) -> HWND {
        HWND(value as *mut core::ffi::c_void)
    }

    fn host_client_screen_rect(hwnd_value: isize) -> Option<Rect> {
        if hwnd_value == 0 {
            return None;
        }
        let hwnd = hwnd_from_isize(hwnd_value);
        unsafe {
            if !IsWindowVisible(hwnd).as_bool() {
                return None;
            }
            let mut client = RECT::default();
            GetClientRect(hwnd, &mut client).ok()?;
            let mut origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
            if !ClientToScreen(hwnd, &mut origin).as_bool() {
                return None;
            }
            Some(Rect {
                x: origin.x,
                y: origin.y,
                width: client.right - client.left,
                height: client.bottom - client.top,
            })
        }
    }

    #[derive(Debug, Clone, Copy)]
    struct LiveScrollState {
        x_ratio: Option<f32>,
        y_ratio: Option<f32>,
        x_view_percent: f32,
        y_view_percent: f32,
    }

    fn query_uia_scroll_state(hwnd_value: isize) -> Option<LiveScrollState> {
        let automation = UIAutomation::new().ok()?;
        let element = automation
            .element_from_handle(UiaHandle::from(hwnd_value))
            .ok()?;
        let pattern = element.get_pattern::<UIScrollPattern>().ok()?;
        let ratio = |percent: f64| {
            if percent.is_finite() && percent >= 0.0 {
                Some((percent / 100.0) as f32)
            } else {
                None
            }
        };
        let x_ratio = pattern.get_horizontal_scroll_percent().ok().and_then(ratio);
        let y_ratio = pattern.get_vertical_scroll_percent().ok().and_then(ratio);
        if x_ratio.is_none() && y_ratio.is_none() {
            return None;
        }
        Some(LiveScrollState {
            x_ratio,
            y_ratio,
            x_view_percent: pattern.get_horizontal_view_size().unwrap_or(100.0) as f32,
            y_view_percent: pattern.get_vertical_view_size().unwrap_or(100.0) as f32,
        })
    }

    fn live_scroll_state(hwnd_value: isize) -> Option<LiveScrollState> {
        #[derive(Default)]
        struct ScrollCache {
            entries: std::collections::HashMap<isize, (Instant, Option<LiveScrollState>)>,
            pending: std::collections::HashSet<isize>,
        }

        static CACHE: std::sync::OnceLock<Mutex<ScrollCache>> = std::sync::OnceLock::new();
        let cache = CACHE.get_or_init(|| Mutex::new(ScrollCache::default()));
        let mut should_refresh = false;
        let cached = if let Ok(mut cache) = cache.lock() {
            let cached = cache.entries.get(&hwnd_value).copied();
            let stale = cached
                .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(100))
                .unwrap_or(true);
            if stale && cache.pending.insert(hwnd_value) {
                should_refresh = true;
            }
            cached.and_then(|(_, state)| state)
        } else {
            None
        };
        if should_refresh {
            // UIA scroll-pattern lookup crosses into the host process and may block on an
            // unresponsive app. Never run it on the overlay render thread; use the last
            // known value until the worker publishes a fresh one.
            thread::spawn(move || {
                let state = query_uia_scroll_state(hwnd_value);
                if let Some(cache) = CACHE.get() {
                    if let Ok(mut cache) = cache.lock() {
                        cache.entries.insert(hwnd_value, (Instant::now(), state));
                        cache.pending.remove(&hwnd_value);
                    }
                }
            });
        }
        cached
    }

    fn resolved_patch_rect(patch: &OverlayPatch) -> Rect {
        let Some(anchor) = patch.anchor else {
            return patch.rect;
        };
        let Some(client) = host_client_screen_rect(anchor.hwnd) else {
            return Rect {
                x: patch.rect.x,
                y: patch.rect.y,
                width: 0,
                height: 0,
            };
        };
        let (x, y, width, height) = match anchor.coordinate_space {
            crate::protocol::AnchorCoordinateSpace::ClientPixels => (
                anchor.rect.x,
                anchor.rect.y,
                anchor.rect.width,
                anchor.rect.height,
            ),
            crate::protocol::AnchorCoordinateSpace::ClientNormalized => (
                anchor.rect.x * client.width as f32,
                anchor.rect.y * client.height as f32,
                anchor.rect.width * client.width as f32,
                anchor.rect.height * client.height as f32,
            ),
        };
        let mut x = x;
        let mut y = y;
        if anchor.scroll_x_ratio.is_some() || anchor.scroll_y_ratio.is_some() {
            if let Some(scroll) = live_scroll_state(anchor.hwnd) {
                if let (Some(anchor_ratio), Some(current_ratio)) =
                    (anchor.scroll_x_ratio, scroll.x_ratio)
                {
                    x -= scroll_delta_px(
                        anchor_ratio,
                        current_ratio,
                        scroll.x_view_percent,
                        client.width.max(0) as u32,
                    );
                }
                if let (Some(anchor_ratio), Some(current_ratio)) =
                    (anchor.scroll_y_ratio, scroll.y_ratio)
                {
                    y -= scroll_delta_px(
                        anchor_ratio,
                        current_ratio,
                        scroll.y_view_percent,
                        client.height.max(0) as u32,
                    );
                }
            }
        }
        Rect {
            x: client.x + x.round() as i32,
            y: client.y + y.round() as i32,
            width: width.round().max(0.0) as i32,
            height: height.round().max(0.0) as i32,
        }
    }

    fn visible_window_frame_rect(hwnd: HWND) -> Option<Rect> {
        let mut raw = RECT::default();
        let dwm_ok = unsafe {
            windows::Win32::Graphics::Dwm::DwmGetWindowAttribute(
                hwnd,
                windows::Win32::Graphics::Dwm::DWMWA_EXTENDED_FRAME_BOUNDS,
                (&mut raw as *mut RECT).cast(),
                std::mem::size_of::<RECT>() as u32,
            )
        }
        .is_ok();
        if !dwm_ok && unsafe { GetWindowRect(hwnd, &mut raw) }.is_err() {
            return None;
        }
        let rect = Rect {
            x: raw.left,
            y: raw.top,
            width: raw.right - raw.left,
            height: raw.bottom - raw.top,
        };
        (rect.width > 0 && rect.height > 0).then_some(rect)
    }

    fn top_level_occluders(target: HWND, overlay: HWND) -> Vec<Rect> {
        unsafe {
            let target_root = GetAncestor(target, GA_ROOT);
            if target_root.0.is_null() {
                return Vec::new();
            }
            let mut occluders = Vec::new();
            let mut current = GetTopWindow(None).unwrap_or(HWND(std::ptr::null_mut()));
            while !current.0.is_null() {
                if current == target_root {
                    break;
                }
                if current != overlay && IsWindowVisible(current).as_bool() {
                    if let Some(rect) = visible_window_frame_rect(current) {
                        occluders.push(rect);
                    }
                }
                current = GetWindow(current, GW_HWNDNEXT).unwrap_or(HWND(std::ptr::null_mut()));
            }
            occluders
        }
    }

    fn visible_host_rects(anchor: crate::protocol::PaintAnchor, overlay: HWND) -> Vec<Rect> {
        let target = hwnd_from_isize(anchor.hwnd);
        unsafe {
            if !IsWindowVisible(target).as_bool() || IsIconic(target).as_bool() {
                return Vec::new();
            }
        }
        let Some(base) = host_client_screen_rect(anchor.hwnd) else {
            return Vec::new();
        };
        // Surface-bound ink belongs to the host document rather than the global topmost
        // layer. Foreground switches hide it even when the new application does not overlap
        // the host geometrically; partial occlusion of the still-active host is handled by
        // the Z-order subtraction below. This is the v2 acceptance behavior for Alt+Tab.
        let target_root = unsafe { GetAncestor(target, GA_ROOT) };
        let foreground = unsafe { GetForegroundWindow() };
        if foreground.0.is_null() || unsafe { GetAncestor(foreground, GA_ROOT) } != target_root {
            return Vec::new();
        }
        let mut visible = vec![base];
        for occluder in top_level_occluders(target, overlay) {
            visible = visible
                .into_iter()
                .flat_map(|rect| subtract_rect(rect, occluder))
                .collect();
            if visible.is_empty() {
                break;
            }
        }
        visible
    }

    fn combine_rect_into_region(
        region: &mut Option<HRGN>,
        rect: Rect,
        origin_x: i32,
        origin_y: i32,
    ) {
        if rect.width <= 0 || rect.height <= 0 {
            return;
        }
        let part = unsafe {
            CreateRectRgn(
                rect.x - origin_x,
                rect.y - origin_y,
                rect.x - origin_x + rect.width,
                rect.y - origin_y + rect.height,
            )
        };
        if part.is_invalid() {
            return;
        }
        if let Some(existing) = *region {
            unsafe {
                let _ = CombineRgn(Some(existing), Some(existing), Some(part), RGN_OR);
                let _ = DeleteObject(part.into());
            }
        } else {
            *region = Some(part);
        }
    }

    fn refresh_overlay_region(hwnd: HWND, state_ptr: *const OverlayWindowState) {
        let Some(state) = (unsafe { state_ptr.as_ref() }) else {
            return;
        };
        let patches = {
            let mut patches = match state.patches.lock() {
                Ok(patches) => patches,
                Err(_) => return,
            };
            prune_expired(&mut patches, now_ms());
            // Never hold the patch mutex across UpdateWindow: WM_PAINT is synchronous and
            // the window procedure needs the same mutex while rasterizing the patches.
            patches.clone()
        };
        let origin_x = unsafe { GetSystemMetrics(SM_XVIRTUALSCREEN) };
        let origin_y = unsafe { GetSystemMetrics(SM_YVIRTUALSCREEN) };
        let mut region: Option<HRGN> = None;
        for patch in patches.iter() {
            let patch_rect = resolved_patch_rect(patch);
            if patch_rect.width <= 0 || patch_rect.height <= 0 {
                continue;
            }
            if let Some(anchor) = patch.anchor {
                for host_rect in visible_host_rects(anchor, hwnd) {
                    if let Some(part) = intersect_rect(patch_rect, host_rect) {
                        combine_rect_into_region(&mut region, part, origin_x, origin_y);
                    }
                }
            } else {
                combine_rect_into_region(&mut region, patch_rect, origin_x, origin_y);
            }
        }
        let region = region.unwrap_or_else(|| unsafe { CreateRectRgn(0, 0, 0, 0) });
        let result = unsafe { SetWindowRgn(hwnd, Some(region), true) };
        if result == 0 {
            unsafe {
                let _ = DeleteObject(region.into());
            }
        }
        unsafe {
            let _ = InvalidateRect(Some(hwnd), None, true);
            // Force the pending WM_PAINT synchronously before acknowledging a streaming delta.
            // Otherwise the IPC ack could complete while the ink is only queued for a later
            // message-loop turn, violating the first-delta-visible-within-one-frame contract.
            let _ = UpdateWindow(hwnd);
        }
    }

    fn draw_patch(
        hdc: windows::Win32::Graphics::Gdi::HDC,
        patch: &OverlayPatch,
        origin_x: i32,
        origin_y: i32,
    ) {
        let patch_rect = resolved_patch_rect(patch);
        let rect = RECT {
            left: patch_rect.x - origin_x,
            top: patch_rect.y - origin_y,
            right: patch_rect.x - origin_x + patch_rect.width,
            bottom: patch_rect.y - origin_y + patch_rect.height,
        };
        unsafe {
            let rgb = |value: [u8; 3]| {
                COLORREF(
                    u32::from(value[0]) | (u32::from(value[1]) << 8) | (u32::from(value[2]) << 16),
                )
            };
            let fallback = match patch.kind {
                OverlayPatchKind::Text => [255, 0, 0],
                OverlayPatchKind::Callout => [255, 170, 0],
                OverlayPatchKind::Outline => [0, 170, 255],
                OverlayPatchKind::ImagePatch => [255, 0, 170],
                OverlayPatchKind::Glint => [255, 235, 80],
            };
            match patch.kind {
                OverlayPatchKind::Outline | OverlayPatchKind::Glint => {
                    // Lines use the accent channel; background is reserved for filled surfaces.
                    let accent = rgb(patch
                        .style
                        .and_then(|style| style.accent_rgb)
                        .unwrap_or(fallback));
                    let brush = CreateSolidBrush(accent);
                    FrameRect(hdc, &rect, brush);
                    if patch.kind == OverlayPatchKind::Glint
                        && rect.right - rect.left > 8
                        && rect.bottom - rect.top > 8
                    {
                        let inner = RECT {
                            left: rect.left + 3,
                            top: rect.top + 3,
                            right: rect.right - 3,
                            bottom: rect.bottom - 3,
                        };
                        FrameRect(hdc, &inner, brush);
                    }
                    let _ = DeleteObject(brush.into());
                }
                OverlayPatchKind::Text
                | OverlayPatchKind::Callout
                | OverlayPatchKind::ImagePatch => {
                    let color = rgb(patch
                        .style
                        .and_then(|style| style.background_rgb)
                        .unwrap_or(fallback));
                    let brush = CreateSolidBrush(color);
                    let pen = CreatePen(PS_SOLID, 1, color);
                    let old_brush = SelectObject(hdc, brush.into());
                    let old_pen = SelectObject(hdc, pen.into());
                    // Rounded paper-like surfaces avoid the arbitrary rectangular system-card edge.
                    let radius = ((rect.bottom - rect.top).min(24)).max(8);
                    let _ = RoundRect(
                        hdc,
                        rect.left,
                        rect.top,
                        rect.right,
                        rect.bottom,
                        radius,
                        radius,
                    );
                    SelectObject(hdc, old_brush);
                    SelectObject(hdc, old_pen);
                    SetBkMode(hdc, TRANSPARENT);
                    let text_color = patch
                        .style
                        .and_then(|style| style.text_rgb)
                        .map(rgb)
                        .unwrap_or(COLORREF(0x00ff_ffff));
                    SetTextColor(hdc, text_color);
                    let text: Vec<u16> = patch.content.encode_utf16().collect();
                    if !text.is_empty() {
                        let inset_x = ((rect.right - rect.left) / 12).clamp(6, 14);
                        let inset_y = ((rect.bottom - rect.top) / 8).clamp(4, 10);
                        let _ = TextOutW(hdc, rect.left + inset_x, rect.top + inset_y, &text);
                    }
                    let _ = DeleteObject(brush.into());
                    let _ = DeleteObject(pen.into());
                }
            }
        }
    }
}

#[cfg(windows)]
pub use platform::{OverlayCommand, OverlayCommandSender, OverlayHandle};

#[cfg(not(windows))]
pub struct OverlayHandle;

#[cfg(not(windows))]
impl OverlayHandle {
    pub fn spawn() -> Result<Self, String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn apply(&self, _op: PaintOperation) -> Result<(), String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn shutdown(self) -> Result<(), String> {
        Ok(())
    }
}
