use crate::protocol::{OverlayPatch, OverlayPatchKind, PaintOperation, Rect};

pub const CLICK_THROUGH_EX_STYLE: u32 = 0x0000_0008 // WS_EX_TOPMOST
    | 0x0008_0000 // WS_EX_LAYERED
    | 0x0000_0020 // WS_EX_TRANSPARENT
    | 0x0800_0000; // WS_EX_NOACTIVATE

pub fn patch_from_upsert(
    id: String,
    rect: Rect,
    kind: OverlayPatchKind,
    content: String,
    z_index: Option<i32>,
    ttl_ms: Option<u64>,
    created_at: Option<u64>,
) -> OverlayPatch {
    OverlayPatch {
        id,
        rect,
        kind,
        content,
        z_index: z_index.unwrap_or(0),
        ttl_ms,
        created_at: created_at.unwrap_or_else(now_ms),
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
        } => {
            patches.retain(|patch| patch.id != id);
            patches.push(patch_from_upsert(
                id, rect, kind, content, z_index, ttl_ms, created_at,
            ));
            patches.sort_by_key(|patch| patch.z_index);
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

#[cfg(test)]
mod tests {
    use super::*;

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
            },
        );
        assert_eq!(patches.len(), 1);
        assert_eq!(patches[0].content, "two");
        apply_patch_operation(&mut patches, PaintOperation::ClearAll);
        assert!(patches.is_empty());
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
        BeginPaint, CreateSolidBrush, DeleteObject, EndPaint, FillRect, FrameRect, InvalidateRect,
        SetBkMode, SetTextColor, TextOutW, PAINTSTRUCT, TRANSPARENT,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::HiDpi::{
        SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CreateWindowExW, DefWindowProcW, DestroyWindow, DispatchMessageW, GetMessageW,
        GetSystemMetrics, GetWindowLongPtrW, PostThreadMessageW, RegisterClassW,
        SetLayeredWindowAttributes, SetProcessDPIAware, SetWindowDisplayAffinity,
        SetWindowLongPtrW, SetWindowPos, ShowWindow, TranslateMessage, CREATESTRUCTW,
        GWLP_USERDATA, HWND_TOPMOST, LWA_ALPHA, MSG, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN,
        SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_NOACTIVATE, SW_SHOWNOACTIVATE,
        WDA_EXCLUDEFROMCAPTURE, WINDOW_EX_STYLE, WM_APP, WM_DESTROY, WM_NCCREATE, WM_PAINT,
        WNDCLASSW, WS_POPUP,
    };

    const WM_INFRAME_COMMAND: u32 = WM_APP + 41;

    struct OverlayWindowState {
        patches: Mutex<Vec<OverlayPatch>>,
    }

    pub enum OverlayCommand {
        Apply(PaintOperation),
        Shutdown,
    }

    pub struct OverlayHandle {
        tx: mpsc::Sender<OverlayCommand>,
        thread_id: Arc<AtomicU32>,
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
                    tx,
                    thread_id,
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
            self.tx
                .send(OverlayCommand::Apply(op))
                .map_err(|_| "overlay thread is stopped".to_string())?;
            self.poke();
            Ok(())
        }

        pub fn shutdown(mut self) -> Result<(), String> {
            let _ = self.tx.send(OverlayCommand::Shutdown);
            self.poke();
            if let Some(join) = self.join.take() {
                join.join()
                    .map_err(|_| "overlay thread panicked".to_string())??;
            }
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

    impl Drop for OverlayHandle {
        fn drop(&mut self) {
            if self.join.is_some() {
                let _ = self.tx.send(OverlayCommand::Shutdown);
                self.poke();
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

        thread_id.store(
            unsafe { windows::Win32::System::Threading::GetCurrentThreadId() },
            Ordering::SeqCst,
        );
        let _ = ready_tx.send(Ok(()));

        let mut should_quit = false;
        let mut message = MSG::default();
        while !should_quit {
            let result = unsafe { GetMessageW(&mut message, None, 0, 0) }.0;
            if result <= 0 {
                break;
            }
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
            while let Ok(command) = rx.try_recv() {
                match command {
                    OverlayCommand::Apply(op) => {
                        if let Some(state) = unsafe { state_ptr.as_ref() } {
                            let mut patches = state
                                .patches
                                .lock()
                                .map_err(|_| "overlay patch mutex poisoned".to_string())?;
                            apply_patch_operation(&mut patches, op);
                            prune_expired(&mut patches, now_ms());
                        }
                        unsafe {
                            let _ = InvalidateRect(Some(hwnd), None, true);
                        }
                    }
                    OverlayCommand::Shutdown => should_quit = true,
                }
            }
        }

        unsafe {
            let _ = DestroyWindow(hwnd);
            drop(Box::from_raw(state_ptr));
        }
        thread_id.store(0, Ordering::SeqCst);
        Ok(())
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
                WS_POPUP,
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

            SetLayeredWindowAttributes(hwnd, COLORREF(0), 235, LWA_ALPHA)
                .map_err(|err| format!("SetLayeredWindowAttributes failed: {err}"))?;
            SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)
                .map_err(|err| format!("WDA_EXCLUDEFROMCAPTURE failed closed: {err}"))?;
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

    fn draw_patch(
        hdc: windows::Win32::Graphics::Gdi::HDC,
        patch: &OverlayPatch,
        origin_x: i32,
        origin_y: i32,
    ) {
        let rect = RECT {
            left: patch.rect.x - origin_x,
            top: patch.rect.y - origin_y,
            right: patch.rect.x - origin_x + patch.rect.width,
            bottom: patch.rect.y - origin_y + patch.rect.height,
        };
        unsafe {
            let color = match patch.kind {
                OverlayPatchKind::Text => COLORREF(0x0000_00ff),
                OverlayPatchKind::Callout => COLORREF(0x0000_aaff),
                OverlayPatchKind::Outline => COLORREF(0x00ff_aa00),
                OverlayPatchKind::ImagePatch => COLORREF(0x00aa00ff),
            };
            let brush = CreateSolidBrush(color);
            match patch.kind {
                OverlayPatchKind::Outline => {
                    FrameRect(hdc, &rect, brush);
                }
                OverlayPatchKind::Text
                | OverlayPatchKind::Callout
                | OverlayPatchKind::ImagePatch => {
                    FillRect(hdc, &rect, brush);
                    SetBkMode(hdc, TRANSPARENT);
                    SetTextColor(hdc, COLORREF(0x00ff_ffff));
                    let text: Vec<u16> = patch.content.encode_utf16().collect();
                    if !text.is_empty() {
                        let _ = TextOutW(hdc, rect.left + 4, rect.top + 4, &text);
                    }
                }
            }
            let _ = DeleteObject(brush.into());
        }
    }
}

#[cfg(windows)]
pub use platform::{OverlayCommand, OverlayHandle};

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
