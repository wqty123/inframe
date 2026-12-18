//! Per-window WGC capture (issue #90 item 1): occlusion-immune off-screen frames.
//!
//! `GraphicsCaptureItem::CreateForWindow` taps the window's own DWM composition
//! surface — the target keeps rendering its pixels even when fully covered by
//! other windows on the main desktop (minimize still suspends it; that is a
//! Windows compositor invariant, not a bug). This is the same-session half of
//! the occluded-WeChat control architecture: AI can SEE the window without
//! foregrounding it, zero focus theft, zero cursor theft.

#[cfg(windows)]
mod platform {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};

    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    type BoxError = Box<dyn std::error::Error + Send + Sync>;

    pub struct WindowFrame {
        pub width: u32,
        pub height: u32,
        pub bgra: Arc<Vec<u8>>,
        pub frame_seq: u64,
        pub captured_at_ms: u64,
    }

    struct WindowCaptureHandler {
        state: Arc<WindowCaptureState>,
    }

    pub struct WindowCaptureState {
        pub hwnd: Mutex<isize>,
        pub latest: Mutex<Option<WindowFrame>>,
        pub frame_seq: AtomicU64,
    }

    impl GraphicsCaptureApiHandler for WindowCaptureHandler {
        type Flags = Arc<WindowCaptureState>;
        type Error = BoxError;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self { state: ctx.flags })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            _capture_control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            let width = frame.width();
            let height = frame.height();
            let buffer = frame.buffer()?;
            let mut padded = Vec::new();
            let bgra = buffer.as_nopadding_buffer(&mut padded);
            let seq = self.state.frame_seq.fetch_add(1, Ordering::Relaxed) + 1;
            if let Ok(mut latest) = self.state.latest.lock() {
                *latest = Some(WindowFrame {
                    width,
                    height,
                    bgra: Arc::new(bgra.to_vec()),
                    frame_seq: seq,
                    captured_at_ms: crate::overlay::now_ms(),
                });
            }
            Ok(())
        }
    }

    struct ActiveCapture {
        hwnd: isize,
        state: Arc<WindowCaptureState>,
        stop: Box<dyn FnOnce() + Send>,
    }

    static ACTIVE: std::sync::OnceLock<Mutex<Option<ActiveCapture>>> = std::sync::OnceLock::new();

    fn active_slot() -> &'static Mutex<Option<ActiveCapture>> {
        ACTIVE.get_or_init(|| Mutex::new(None))
    }

    fn window_title(hwnd: isize) -> Option<String> {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::GetWindowTextW;
        let mut buf = vec![0u16; 512];
        let len = unsafe { GetWindowTextW(HWND(hwnd as *mut core::ffi::c_void), &mut buf) };
        if len <= 0 {
            return None;
        }
        Some(String::from_utf16_lossy(&buf[..len as usize]))
    }

    /// Starts (or retargets) the occludable-window capture session. Only one
    /// window session runs at a time — the daemon's monitor-wide capture owns
    /// the general case; this is the targeted occlusion-immune channel.
    pub fn ensure_window_capture(hwnd: isize) -> Result<Arc<WindowCaptureState>, String> {
        let mut guard = active_slot()
            .lock()
            .map_err(|_| "window capture slot poisoned".to_string())?;
        if let Some(active) = guard.as_ref() {
            if active.hwnd == hwnd {
                return Ok(active.state.clone());
            }
        }
        // Retarget: stop the previous session.
        if let Some(active) = guard.take() {
            (active.stop)();
        }
        let title = window_title(hwnd)
            .ok_or_else(|| format!("window {hwnd:#x} has no readable title (WGC item lookup needs one)"))?;
        let window = Window::from_contains_name(&title)
            .map_err(|err| format!("window capture target lookup failed for \"{title}\": {err}"))?;
        let state = Arc::new(WindowCaptureState {
            hwnd: Mutex::new(hwnd),
            latest: Mutex::new(None),
            frame_seq: AtomicU64::new(0),
        });
        let settings = Settings::new(
            window,
            CursorCaptureSettings::WithoutCursor,
            DrawBorderSettings::WithoutBorder,
            SecondaryWindowSettings::Include,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::ReportOnly,
            ColorFormat::Bgra8,
            state.clone(),
        );
        let control = WindowCaptureHandler::start_free_threaded(settings)
            .map_err(|err| format!("window capture session failed to start: {err}"))?;
        *guard = Some(ActiveCapture {
            hwnd,
            state: state.clone(),
            stop: Box::new(move || {
                if let Err(err) = control.stop() {
                    tracing::warn!(error = ?err, "window capture stop failed");
                }
            }),
        });
        Ok(state)
    }

    /// Latest frame for the active window capture, if any.
    pub fn latest_window_frame(hwnd: isize) -> Result<Option<WindowFrame>, String> {
        let state = ensure_window_capture(hwnd)?;
        let latest = state
            .latest
            .lock()
            .map_err(|_| "window capture frame lock poisoned".to_string())?;
        Ok(latest.as_ref().map(|frame| WindowFrame {
            width: frame.width,
            height: frame.height,
            bgra: frame.bgra.clone(),
            frame_seq: frame.frame_seq,
            captured_at_ms: frame.captured_at_ms,
        }))
    }

    pub fn shutdown_window_capture() {
        if let Ok(mut guard) = active_slot().lock() {
            if let Some(active) = guard.take() {
                (active.stop)();
            }
        }
    }
}

#[cfg(windows)]
pub use platform::{latest_window_frame, shutdown_window_capture};

#[cfg(not(windows))]
pub fn latest_window_frame(
    _hwnd: isize,
) -> Result<Option<()>, String> {
    Err("window capture requires Windows".into())
}

#[cfg(not(windows))]
pub fn shutdown_window_capture() {}
