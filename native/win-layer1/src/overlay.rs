use crate::protocol::{
    ImagePayload, LeaderPoint, OverlayPatch, OverlayPatchKind, OverlayStyle, PaintAnchor,
    PaintOperation, Rect,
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
    leader_to: Option<LeaderPoint>,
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
        leader_to,
        image_pixels: None,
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
    apply_patch_operation_with_image(patches, op, None);
}

pub fn apply_patch_operation_with_image(
    patches: &mut Vec<OverlayPatch>,
    op: PaintOperation,
    image_payload: Option<ImagePayload>,
) {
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
            leader_to,
        } => {
            patches.retain(|patch| patch.id != id);
            let mut patch = patch_from_upsert(
                id, rect, kind, content, z_index, ttl_ms, created_at, anchor, style, leader_to,
            );
            patch.image_pixels = image_payload;
            patches.push(patch);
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
            leader_to,
        } => {
            patches.retain(|patch| patch.id != stream_id);
            let mut patch = patch_from_upsert(
                stream_id, rect, kind, content, z_index, ttl_ms, None, anchor, style, leader_to,
            );
            patch.image_pixels = image_payload;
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
            leader_to,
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
                if leader_to.is_some() {
                    patch.leader_to = leader_to;
                }
                if image_payload.is_some() {
                    patch.image_pixels = image_payload;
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
            leader_to,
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
                if leader_to.is_some() {
                    patch.leader_to = leader_to;
                }
                if image_payload.is_some() {
                    patch.image_pixels = image_payload;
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
                leader_to: None,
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
                leader_to: None,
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
                leader_to: Some(LeaderPoint { x: 40.0, y: 2.0 }),
            },
        );
        assert_eq!(patches[0].leader_to, Some(LeaderPoint { x: 40.0, y: 2.0 }));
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
                leader_to: None,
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
                leader_to: None,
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
    fn image_patch_pixels_are_applied_and_preserved_across_stream_updates() {
        let mut patches = Vec::new();
        let rect = Rect {
            x: 1,
            y: 2,
            width: 2,
            height: 2,
        };
        let image = ImagePayload {
            width: 1,
            height: 1,
            bgra: vec![4, 3, 2, 255],
        };
        apply_patch_operation_with_image(
            &mut patches,
            PaintOperation::Begin {
                stream_id: "img".into(),
                rect,
                kind: OverlayPatchKind::ImagePatch,
                content: String::new(),
                z_index: None,
                ttl_ms: None,
                anchor: None,
                style: None,
                leader_to: None,
            },
            Some(image.clone()),
        );
        assert_eq!(patches[0].image_pixels, Some(image.clone()));
        apply_patch_operation(
            &mut patches,
            PaintOperation::Delta {
                stream_id: "img".into(),
                rect: None,
                kind: None,
                content: None,
                content_delta: Some("x".into()),
                z_index: None,
                anchor: None,
                style: None,
                leader_to: None,
            },
        );
        assert_eq!(patches[0].image_pixels, Some(image));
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
    use std::time::Duration;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{COLORREF, HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::Graphics::Gdi::{
        BeginPaint, ClientToScreen, CombineRgn, CreatePen, CreateRectRgn, CreateSolidBrush,
        DeleteObject, EndPaint, FrameRect, LineTo,
        MoveToEx, RoundRect, SelectObject, SetBkMode, SetTextColor, SetWindowRgn, StretchDIBits,
        TextOutW, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        HRGN, PAINTSTRUCT, PS_SOLID, RGN_OR, SRCCOPY, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetAncestor,
        GetClientRect, GetForegroundWindow, GetMessageW, GetSystemMetrics, GetTopWindow, GetWindow,
        GetWindowRect, IsIconic, IsWindowVisible, PostThreadMessageW,
        RegisterClassW, SetLayeredWindowAttributes, SetProcessDPIAware, SetWindowDisplayAffinity,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, CREATESTRUCTW,
        EVENT_OBJECT_LOCATIONCHANGE, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
        EVENT_SYSTEM_MINIMIZESTART, GA_ROOT, GWLP_USERDATA, GW_HWNDNEXT, HWND_TOPMOST, LWA_ALPHA,
        LWA_COLORKEY, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE,
        WINDOW_EX_STYLE, WINDOW_STYLE, WINEVENT_OUTOFCONTEXT, WM_APP, WM_DESTROY, WM_NCCREATE,
        WM_PAINT, WNDCLASSW,
    };

    const WM_INFRAME_COMMAND: u32 = WM_APP + 41;
    const WM_INFRAME_REGION: u32 = WM_APP + 42;
    static OVERLAY_THREAD_ID: AtomicU32 = AtomicU32::new(0);

    struct OverlayWindowState {
        patches: Mutex<Vec<OverlayPatch>>,
        // Persistent full-virtual-screen backbuffer for atomic UpdateLayeredWindow presents.
        // Color-keyed layered windows repaint-composite continuously, so rasterizing directly
        // in WM_PAINT visibly flickers (black key flash between frames); composing offscreen
        // and presenting atomically eliminates it.
        backbuffer: Mutex<Option<OverlayBackbuffer>>,
    }

    struct OverlayBackbuffer {
        memdc: windows::Win32::Graphics::Gdi::HDC,
        bitmap: windows::Win32::Graphics::Gdi::HBITMAP,
        width: i32,
        height: i32,
    }

    unsafe impl Send for OverlayBackbuffer {}

    impl Drop for OverlayBackbuffer {
        fn drop(&mut self) {
            unsafe {
                let _ = windows::Win32::Graphics::Gdi::DeleteObject(self.bitmap.into());
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(self.memdc);
            }
        }
    }

    fn ensure_backbuffer(
        state: &OverlayWindowState,
        width: i32,
        height: i32,
    ) -> bool {
        use windows::Win32::Graphics::Gdi::{
            BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CreateCompatibleDC, CreateDIBSection,
            DIB_RGB_COLORS, SelectObject,
        };
        let mut slot = match state.backbuffer.lock() {
            Ok(slot) => slot,
            Err(_) => return false,
        };
        if let Some(existing) = slot.as_ref() {
            if existing.width == width && existing.height == height {
                return true;
            }
            *slot = None;
        }
        unsafe {
            let memdc = CreateCompatibleDC(None);
            if memdc.is_invalid() {
                return false;
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    // Negative height keeps the buffer top-down like the screen.
                    biHeight: -height,
                    biPlanes: 1,
                    // 24bpp has no alpha channel: GDI text/pen rasterization leaves alpha
                    // zero in 32bpp buffers, and color-keyed UpdateLayeredWindow treats
                    // zero-alpha pixels as fully transparent — nothing would be visible.
                    biBitCount: 24,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(Some(memdc), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
                Ok(bitmap) => bitmap,
                Err(_) => {
                    let _ = windows::Win32::Graphics::Gdi::DeleteDC(memdc);
                    return false;
                }
            };
            if bitmap.is_invalid() || bits.is_null() {
                let _ = windows::Win32::Graphics::Gdi::DeleteDC(memdc);
                return false;
            }
            SelectObject(memdc, bitmap.into());
            *slot = Some(OverlayBackbuffer {
                memdc,
                bitmap,
                width,
                height,
            });
        }
        true
    }

    /// Compose all patches into the offscreen backbuffer and present atomically. Black is the
    /// color key, exactly as in the legacy WM_PAINT path, so patch rasterization is unchanged.
    fn present_frame(hwnd: HWND, state: &OverlayWindowState, patches: &[OverlayPatch]) {
        use windows::Win32::Foundation::{COLORREF, POINT};
        use windows::Win32::Graphics::Gdi::{
            FillRect, GetStockObject, BLACK_BRUSH, HBRUSH,
        };
        use windows::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, UpdateLayeredWindow, ULW_COLORKEY,
        };
        use windows::Win32::Foundation::SIZE;
        unsafe {
            let width = GetSystemMetrics(SM_CXVIRTUALSCREEN);
            let height = GetSystemMetrics(SM_CYVIRTUALSCREEN);
            if width <= 0 || height <= 0 || !ensure_backbuffer(state, width, height) {
                return;
            }
            let origin_x = GetSystemMetrics(SM_XVIRTUALSCREEN);
            let origin_y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            let slot = match state.backbuffer.lock() {
                Ok(slot) => slot,
                Err(_) => return,
            };
            let Some(backbuffer) = slot.as_ref() else {
                return;
            };
            let transparent = GetStockObject(BLACK_BRUSH);
            let full = windows::Win32::Foundation::RECT {
                left: 0,
                top: 0,
                right: width,
                bottom: height,
            };
            FillRect(backbuffer.memdc, &full, HBRUSH(transparent.0));
            for patch in patches.iter() {
                draw_patch(backbuffer.memdc, patch, origin_x, origin_y);
            }
            let dst_point = POINT { x: origin_x, y: origin_y };
            let size = SIZE { cx: width, cy: height };
            let src_point = POINT { x: 0, y: 0 };
            static PROBED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
            if std::env::var("INFRAME_ULW_PROBE").is_ok() && !PROBED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                use windows::Win32::Graphics::Gdi::GetDC;
                // Variant matrix to isolate the ERROR_INVALID_PARAMETER cause.
                let screen_dc = GetDC(None);
                let v_baseline = UpdateLayeredWindow(hwnd, None, Some(&dst_point), Some(&size), Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] baseline( hdcDst=None ): {:?}", v_baseline.is_ok());
                let v_screendc = UpdateLayeredWindow(hwnd, Some(screen_dc), Some(&dst_point), Some(&size), Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] hdcDst=screen: {:?}", v_screendc.is_ok());
                let v_nopos = UpdateLayeredWindow(hwnd, None, None, Some(&size), Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] pptDst=None: {:?}", v_nopos.is_ok());
                let v_nosize = UpdateLayeredWindow(hwnd, None, Some(&dst_point), None, Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] size=None: {:?}", v_nosize.is_ok());
                // small-source variant: same dc but only 64x64
                let small_size = SIZE { cx: 64, cy: 64 };
                let small_dst = POINT { x: 1200, y: 700 };
                let v_small = UpdateLayeredWindow(hwnd, None, Some(&small_dst), Some(&small_size), Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] small 64x64: {:?}", v_small.is_ok());
                let pos_zero = POINT { x: 0, y: 0 };
                let v_zero = UpdateLayeredWindow(hwnd, None, Some(&pos_zero), Some(&size), Some(backbuffer.memdc), Some(&src_point), COLORREF(0), None, ULW_COLORKEY);
                eprintln!("[ulw-probe] dst=(0,0) fullsize: {:?}", v_zero.is_ok());
            }
            let ok = UpdateLayeredWindow(
                hwnd,
                None,
                Some(&dst_point),
                Some(&size),
                Some(backbuffer.memdc),
                Some(&src_point),
                COLORREF(0),
                None,
                ULW_COLORKEY,
            );
            if let Err(err) = ok {
                eprintln!("[overlay] UpdateLayeredWindow failed: {err}");
            }
        }
    }

    pub enum OverlayCommand {
        Apply(
            Box<PaintOperation>,
            Option<ImagePayload>,
            Option<mpsc::Sender<()>>,
        ),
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
            self.apply_with_image(op, None)
        }

        pub fn apply_with_image(
            &self,
            op: PaintOperation,
            image_payload: Option<ImagePayload>,
        ) -> Result<(), String> {
            let (ack_tx, ack_rx) = mpsc::channel();
            self.sender.send(OverlayCommand::Apply(
                Box::new(op),
                image_payload,
                Some(ack_tx),
            ))?;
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
            backbuffer: Mutex::new(None),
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
                    OverlayCommand::Apply(op, image_payload, ack) => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            apply_patch_operation_with_image(&mut patches, *op, image_payload);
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
                // Frames are presented atomically through UpdateLayeredWindow; painting here
                // would composite non-atomically and flicker, so this handler only validates
                // the window region if the system ever sends a legacy paint request.
                let mut paint = PAINTSTRUCT::default();
                let _ = BeginPaint(hwnd, &mut paint);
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

    fn live_scroll_state(hwnd_value: isize) -> Option<LiveScrollState> {
        crate::scroll::scroll_state_async(hwnd_value).map(|state| LiveScrollState {
            x_ratio: state.x_ratio,
            y_ratio: state.y_ratio,
            x_view_percent: state.x_view_percent,
            y_view_percent: state.y_view_percent,
        })
    }

    fn scroll_baseline_ratios(
        patch: &OverlayPatch,
        scroll: LiveScrollState,
    ) -> (Option<f32>, Option<f32>) {
        let anchor = patch
            .anchor
            .expect("scroll baseline requires an anchored patch");
        if anchor.scroll_x_ratio.is_some() && anchor.scroll_y_ratio.is_some() {
            return (anchor.scroll_x_ratio, anchor.scroll_y_ratio);
        }
        type ScrollBaselines = Mutex<std::collections::HashMap<String, (Option<f32>, Option<f32>)>>;
        static BASELINES: std::sync::OnceLock<ScrollBaselines> = std::sync::OnceLock::new();
        let cache = BASELINES.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
        if let Ok(mut cache) = cache.lock() {
            if cache.len() > 512 {
                cache.clear();
            }
            let key = format!("{}:{}", patch.id, anchor.hwnd);
            let entry = cache.entry(key).or_insert((scroll.x_ratio, scroll.y_ratio));
            (
                anchor.scroll_x_ratio.or(entry.0),
                anchor.scroll_y_ratio.or(entry.1),
            )
        } else {
            (
                anchor.scroll_x_ratio.or(scroll.x_ratio),
                anchor.scroll_y_ratio.or(scroll.y_ratio),
            )
        }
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
        // Even when the caller did not know the host's initial scroll position, treat the
        // first asynchronously observed position as the baseline. This keeps first paint fast
        // while still making document ink track subsequent scrolling without model refreshes.
        {
            if let Some(scroll) = live_scroll_state(anchor.hwnd) {
                let (anchor_x_ratio, anchor_y_ratio) = scroll_baseline_ratios(patch, scroll);
                if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_x_ratio, scroll.x_ratio)
                {
                    x -= scroll_delta_px(
                        anchor_ratio,
                        current_ratio,
                        scroll.x_view_percent,
                        client.width.max(0) as u32,
                    );
                }
                if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_y_ratio, scroll.y_ratio)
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

    fn resolved_leader_point(patch: &OverlayPatch, target: LeaderPoint) -> Option<(i32, i32)> {
        let Some(anchor) = patch.anchor else {
            return Some((target.x.round() as i32, target.y.round() as i32));
        };
        let client = host_client_screen_rect(anchor.hwnd)?;
        let (mut x, mut y) = match anchor.coordinate_space {
            crate::protocol::AnchorCoordinateSpace::ClientPixels => (target.x, target.y),
            crate::protocol::AnchorCoordinateSpace::ClientNormalized => (
                target.x * client.width as f32,
                target.y * client.height as f32,
            ),
        };
        if let Some(scroll) = live_scroll_state(anchor.hwnd) {
            let (anchor_x_ratio, anchor_y_ratio) = scroll_baseline_ratios(patch, scroll);
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_x_ratio, scroll.x_ratio) {
                x -= scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.x_view_percent,
                    client.width.max(0) as u32,
                );
            }
            if let (Some(anchor_ratio), Some(current_ratio)) = (anchor_y_ratio, scroll.y_ratio) {
                y -= scroll_delta_px(
                    anchor_ratio,
                    current_ratio,
                    scroll.y_view_percent,
                    client.height.max(0) as u32,
                );
            }
        }
        Some((client.x + x.round() as i32, client.y + y.round() as i32))
    }

    fn union_rect(a: Rect, b: Rect) -> Rect {
        let left = a.x.min(b.x);
        let top = a.y.min(b.y);
        let right = (a.x + a.width).max(b.x + b.width);
        let bottom = (a.y + a.height).max(b.y + b.height);
        Rect {
            x: left,
            y: top,
            width: right - left,
            height: bottom - top,
        }
    }

    fn leader_aware_patch_bounds(patch: &OverlayPatch) -> Rect {
        let patch_rect = resolved_patch_rect(patch);
        let Some(target) = patch.leader_to else {
            return patch_rect;
        };
        let Some((target_x, target_y)) = resolved_leader_point(patch, target) else {
            return patch_rect;
        };
        // A diagonal leader needs its conservative bounding box inside the window region.
        // The empty pixels remain black/color-keyed transparent, while the 1px stroke is visible.
        let start_x = patch_rect.x + patch_rect.width / 2;
        let start_y = patch_rect.y + patch_rect.height / 2;
        let line_bounds = Rect {
            x: start_x.min(target_x),
            y: start_y.min(target_y),
            width: (start_x - target_x).abs() + 2,
            height: (start_y - target_y).abs() + 2,
        };
        union_rect(patch_rect, line_bounds)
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
            let patch_rect = leader_aware_patch_bounds(patch);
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
        // Present synchronously before acknowledging the paint: the layered bitmap swap is
        // atomic, so there is no black-key flash between frames, and the first streaming
        // delta is still visible within one frame because the IPC ack only completes after
        // UpdateLayeredWindow has already handed the composed frame to the compositor.
        if let Some(state) = unsafe { state_ptr.as_ref() } {
            present_frame(hwnd, state, &patches);
        }
    }

    fn draw_image_payload(
        hdc: windows::Win32::Graphics::Gdi::HDC,
        rect: &RECT,
        pixels: &ImagePayload,
    ) -> bool {
        if pixels.width == 0
            || pixels.height == 0
            || pixels.bgra.len() != pixels.width as usize * pixels.height as usize * 4
        {
            return false;
        }
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: pixels.width as i32,
                // Negative height marks the capture bytes as top-down rather than bottom-up.
                biHeight: -(pixels.height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                biSizeImage: pixels.bgra.len() as u32,
                ..Default::default()
            },
            ..Default::default()
        };
        let written = unsafe {
            StretchDIBits(
                hdc,
                rect.left,
                rect.top,
                rect.right - rect.left,
                rect.bottom - rect.top,
                0,
                0,
                pixels.width as i32,
                pixels.height as i32,
                Some(pixels.bgra.as_ptr().cast()),
                &info,
                DIB_RGB_COLORS,
                SRCCOPY,
            )
        };
        written != 0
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
        if patch.kind == OverlayPatchKind::ImagePatch {
            if let Some(pixels) = &patch.image_pixels {
                if draw_image_payload(hdc, &rect, pixels) {
                    return;
                }
            }
        }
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
            if let Some(target) = patch.leader_to {
                if let Some((target_x, target_y)) = resolved_leader_point(patch, target) {
                    let accent = rgb(patch
                        .style
                        .and_then(|style| style.accent_rgb)
                        .unwrap_or(fallback));
                    let leader_pen = CreatePen(PS_SOLID, 1, accent);
                    let old_leader_pen = SelectObject(hdc, leader_pen.into());
                    let start_x = patch_rect.x + patch_rect.width / 2 - origin_x;
                    let start_y = patch_rect.y + patch_rect.height / 2 - origin_y;
                    let _ = MoveToEx(hdc, start_x, start_y, None);
                    let _ = LineTo(hdc, target_x - origin_x, target_y - origin_y);
                    SelectObject(hdc, old_leader_pen);
                    let _ = DeleteObject(leader_pen.into());
                }
            }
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
                    let radius = (rect.bottom - rect.top).clamp(8, 24);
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

    pub fn apply_with_image(
        &self,
        _op: PaintOperation,
        _image_payload: Option<ImagePayload>,
    ) -> Result<(), String> {
        Err("win-layer1 overlay is only available on Windows".into())
    }

    pub fn shutdown(self) -> Result<(), String> {
        Ok(())
    }
}
