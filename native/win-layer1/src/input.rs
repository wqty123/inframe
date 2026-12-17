//! Physical human-priority override & panic-stop detection.
//!
//! Semantics (Skydive safety):
//! - Synthetic agent input never triggers override: injected mouse moves are ignored
//!   (`LLMHF_INJECTED` / `enigo` `dwExtraInfo` tag) and injected Escape keys are ignored.
//! - Any *physical* mouse delta >= `pointer_threshold_px` yields a
//!   [`OverrideSignal::PhysicalPointerTakeover`].
//! - Two physical Escape key-downs within `double_esc_window_ms` yield a
//!   [`OverrideSignal::DoubleEscPanicStop`].
//!
//! The [`PhysicalOverrideDetector`] is pure logic tested on every platform. On Windows,
//! [`InputMonitor`] installs `WH_MOUSE_LL` + `WH_KEYBOARD_LL` hooks on a dedicated thread
//! that runs a `GetMessageW` pump and pushes signals into a shared queue drained by
//! `input/poll`.

use serde::{Deserialize, Serialize};
use std::sync::{Mutex, OnceLock};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverrideSignal {
    None,
    PhysicalPointerTakeover { dx: i32, dy: i32 },
    DoubleEscPanicStop { interval_ms: u64 },
}

impl OverrideSignal {
    pub fn into_record(self) -> Option<SignalRecord> {
        match self {
            OverrideSignal::None => None,
            OverrideSignal::PhysicalPointerTakeover { dx, dy } => Some(SignalRecord::PhysicalPointerTakeover { dx, dy }),
            OverrideSignal::DoubleEscPanicStop { interval_ms } => Some(SignalRecord::DoubleEscPanicStop { interval_ms }),
        }
    }
}

/// Wire shape of an override signal (camelCase, tagged by `type`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum SignalRecord {
    PhysicalPointerTakeover { dx: i32, dy: i32 },
    DoubleEscPanicStop {
        #[serde(rename = "intervalMs")]
        interval_ms: u64,
    },
}

pub struct PhysicalOverrideDetector {
    pub pointer_threshold_px: i32,
    pub double_esc_window_ms: u64,
    last_esc_ts_ms: Option<u64>,
}

impl Default for PhysicalOverrideDetector {
    fn default() -> Self {
        Self { pointer_threshold_px: 6, double_esc_window_ms: 300, last_esc_ts_ms: None }
    }
}

impl PhysicalOverrideDetector {
    pub fn new(pointer_threshold_px: i32, double_esc_window_ms: u64) -> Self {
        Self {
            pointer_threshold_px: pointer_threshold_px.max(1),
            double_esc_window_ms,
            last_esc_ts_ms: None,
        }
    }

    pub fn on_pointer_move(&self, dx: i32, dy: i32, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if dx.abs() >= self.pointer_threshold_px || dy.abs() >= self.pointer_threshold_px {
            OverrideSignal::PhysicalPointerTakeover { dx, dy }
        } else {
            OverrideSignal::None
        }
    }

    pub fn on_esc_keydown(&mut self, ts_ms: u64, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if let Some(prev) = self.last_esc_ts_ms {
            let delta = ts_ms.saturating_sub(prev);
            if delta <= self.double_esc_window_ms {
                self.last_esc_ts_ms = None;
                return OverrideSignal::DoubleEscPanicStop { interval_ms: delta };
            }
        }
        self.last_esc_ts_ms = Some(ts_ms);
        OverrideSignal::None
    }
}

/// Any recorded physical activity resets a pending first Escape? No: only Esc timing matters;
/// pointer activity is reported independently so the runtime can preempt on either.
pub const POINTER_TAKEOVER_THRESHOLD_PX: i32 = 6;
pub const DOUBLE_ESC_WINDOW_MS: u64 = 300;

// ---------------------------------------------------------------------------
// Windows low-level hook thread
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod hook {
    use super::*;
    use std::sync::mpsc;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, GetMessageW, PostThreadMessageW, SetWindowsHookExW, UnhookWindowsHookEx, HHOOK,
        KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_MOUSEMOVE, WM_QUIT,
        WM_SYSKEYDOWN,
    };

    struct HookState {
        detector: PhysicalOverrideDetector,
        last_pt: Option<(i32, i32)>,
        queue: Vec<SignalRecord>,
    }

    fn state() -> &'static Mutex<HookState> {
        static STATE: OnceLock<Mutex<HookState>> = OnceLock::new();
        STATE.get_or_init(|| {
            Mutex::new(HookState {
                detector: PhysicalOverrideDetector::new(POINTER_TAKEOVER_THRESHOLD_PX, DOUBLE_ESC_WINDOW_MS),
                last_pt: None,
                queue: Vec::new(),
            })
        })
    }

    const LLMHF_INJECTED: u32 = 0x0000_0001;
    const LLKHF_INJECTED: u32 = 0x0000_0010;
    const VK_ESCAPE: u32 = 0x1B;
    const MAX_QUEUE: usize = 256;

    pub fn drain_queue() -> Vec<SignalRecord> {
        let mut st = state().lock().unwrap();
        std::mem::take(&mut st.queue)
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && wparam.0 as u32 == WM_MOUSEMOVE {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let injected = (info.flags & LLMHF_INJECTED) != 0;
            let mut st = state().lock().unwrap();
            let (dx, dy) = match st.last_pt {
                Some((lx, ly)) => (info.pt.x - lx, info.pt.y - ly),
                None => (0, 0),
            };
            st.last_pt = Some((info.pt.x, info.pt.y));
            if let Some(rec) = st.detector.on_pointer_move(dx, dy, injected).into_record() {
                if st.queue.len() < MAX_QUEUE {
                    st.queue.push(rec);
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        let msg = wparam.0 as u32;
        if code >= 0 && (msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN) {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            if info.vkCode == VK_ESCAPE {
                let injected = (info.flags.0 & LLKHF_INJECTED) != 0 || info.dwExtraInfo == crate::act::INFRAME_INJECT_TAG;
                let now_ms = windows::Win32::System::SystemInformation::GetTickCount64();
                let mut st = state().lock().unwrap();
                let sig = st.detector.on_esc_keydown(now_ms, injected);
                if let Some(rec) = sig.into_record() {
                    if st.queue.len() < MAX_QUEUE {
                        st.queue.push(rec);
                    }
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    pub struct HookHandle {
        thread_id: u32,
        thread: Option<std::thread::JoinHandle<()>>,
    }

    impl HookHandle {
        pub fn start() -> Result<Self, String> {
            let (tx, rx) = mpsc::channel::<Result<u32, String>>();
            let thread = std::thread::Builder::new()
                .name("inframe-input-hook".into())
                .spawn(move || unsafe {
                    let mouse: Result<HHOOK, _> = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0);
                    let mouse = match mouse {
                        Ok(h) => h,
                        Err(e) => {
                            let _ = tx.send(Err(format!("SetWindowsHookExW(WH_MOUSE_LL): {e}")));
                            return;
                        }
                    };
                    let keyboard: Result<HHOOK, _> = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0);
                    let keyboard = match keyboard {
                        Ok(h) => h,
                        Err(e) => {
                            let _ = UnhookWindowsHookEx(mouse);
                            let _ = tx.send(Err(format!("SetWindowsHookExW(WH_KEYBOARD_LL): {e}")));
                            return;
                        }
                    };
                    let tid = GetCurrentThreadId();
                    let _ = tx.send(Ok(tid));
                    // Message pump required for low-level hooks to be delivered.
                    let mut msg = MSG::default();
                    while GetMessageW(&mut msg, None, 0, 0).as_bool() {
                        // Low-level hooks run inside GetMessageW; nothing to dispatch.
                    }
                    let _ = UnhookWindowsHookEx(mouse);
                    let _ = UnhookWindowsHookEx(keyboard);
                })
                .map_err(|e| format!("spawn input hook thread: {e}"))?;
            match rx.recv() {
                Ok(Ok(thread_id)) => Ok(Self { thread_id, thread: Some(thread) }),
                Ok(Err(e)) => {
                    let _ = thread.join();
                    Err(e)
                }
                Err(_) => Err("input hook thread exited before installing hooks".into()),
            }
        }

        pub fn stop(&mut self) {
            if let Some(t) = self.thread.take() {
                unsafe {
                    let _ = PostThreadMessageW(self.thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
                let _ = t.join();
            }
        }
    }

    impl Drop for HookHandle {
        fn drop(&mut self) {
            self.stop();
        }
    }
}

/// Owns the low-level hook thread and exposes a non-blocking signal drain.
pub struct InputMonitor {
    #[cfg(windows)]
    handle: Option<hook::HookHandle>,
    #[cfg(windows)]
    start_error: Option<String>,
    #[cfg(not(windows))]
    _priv: (),
    /// Test-only per-monitor queue so unit tests never touch the process-wide
    /// low-level hook queue (which parallel tests may drain).
    #[cfg(test)]
    test_queue: Mutex<Vec<SignalRecord>>,
}

impl InputMonitor {
    /// Starts the hooks. On failure the monitor is still returned in a disabled state so
    /// `input/poll` reports a typed `INPUT_HOOK_UNAVAILABLE` error instead of panicking.
    pub fn start() -> Self {
        #[cfg(windows)]
        {
            match hook::HookHandle::start() {
                Ok(h) => Self {
                    handle: Some(h),
                    start_error: None,
                    #[cfg(test)]
                    test_queue: Mutex::new(Vec::new()),
                },
                Err(e) => Self {
                    handle: None,
                    start_error: Some(e),
                    #[cfg(test)]
                    test_queue: Mutex::new(Vec::new()),
                },
            }
        }
        #[cfg(not(windows))]
        {
            Self {
                _priv: (),
                #[cfg(test)]
                test_queue: Mutex::new(Vec::new()),
            }
        }
    }

    #[cfg(test)]
    pub fn test_push_signal(&self, rec: SignalRecord) {
        self.test_queue.lock().unwrap().push(rec);
    }

    pub fn is_active(&self) -> bool {
        #[cfg(windows)]
        {
            self.handle.is_some()
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    pub fn start_error(&self) -> Option<String> {
        #[cfg(windows)]
        {
            self.start_error.clone()
        }
        #[cfg(not(windows))]
        {
            Some("input hooks require Windows".into())
        }
    }

    /// Drains queued override signals. Returns `Err(code, message)` when the hook is down.
    pub fn poll(&self) -> Result<Vec<SignalRecord>, (String, String)> {
        #[cfg(test)]
        {
            let mut q = self.test_queue.lock().unwrap();
            if !q.is_empty() {
                return Ok(std::mem::take(&mut *q));
            }
        }
        #[cfg(windows)]
        {
            if self.handle.is_none() {
                return Err((
                    "INPUT_HOOK_UNAVAILABLE".into(),
                    self.start_error.clone().unwrap_or_else(|| "input hook not started".into()),
                ));
            }
            Ok(hook::drain_queue())
        }
        #[cfg(not(windows))]
        {
            Err(("INPUT_HOOK_UNAVAILABLE".into(), "input hooks require Windows".into()))
        }
    }

    pub fn stop(&mut self) {
        #[cfg(windows)]
        {
            if let Some(mut h) = self.handle.take() {
                h.stop();
            }
        }
    }
}

impl Drop for InputMonitor {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn injected_pointer_never_triggers_override() {
        let d = PhysicalOverrideDetector::default();
        assert_eq!(d.on_pointer_move(500, -500, true), OverrideSignal::None);
    }

    #[test]
    fn physical_pointer_threshold() {
        let d = PhysicalOverrideDetector::default();
        assert_eq!(d.on_pointer_move(5, -5, false), OverrideSignal::None);
        assert_eq!(d.on_pointer_move(6, 0, false), OverrideSignal::PhysicalPointerTakeover { dx: 6, dy: 0 });
        assert_eq!(d.on_pointer_move(0, -7, false), OverrideSignal::PhysicalPointerTakeover { dx: 0, dy: -7 });
        assert_eq!(d.on_pointer_move(-6, 1, false), OverrideSignal::PhysicalPointerTakeover { dx: -6, dy: 1 });
    }

    #[test]
    fn double_esc_within_window_triggers_panic_stop() {
        let mut d = PhysicalOverrideDetector::default();
        assert_eq!(d.on_esc_keydown(1000, false), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(1200, false), OverrideSignal::DoubleEscPanicStop { interval_ms: 200 });
        // State resets: a third Esc starts a new pair.
        assert_eq!(d.on_esc_keydown(1210, false), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(1211, false), OverrideSignal::DoubleEscPanicStop { interval_ms: 1 });
    }

    #[test]
    fn double_esc_outside_window_or_injected_does_not_trigger() {
        let mut d = PhysicalOverrideDetector::default();
        assert_eq!(d.on_esc_keydown(1000, true), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(1010, true), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(2000, false), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(2301, false), OverrideSignal::None); // 301ms > 300ms
        assert_eq!(d.on_esc_keydown(2302, true), OverrideSignal::None); // injected ignored
        assert_eq!(d.on_esc_keydown(2303, false), OverrideSignal::DoubleEscPanicStop { interval_ms: 2 });
    }

    #[test]
    fn exact_window_boundary_triggers() {
        let mut d = PhysicalOverrideDetector::new(3, 300);
        assert_eq!(d.on_esc_keydown(0, false), OverrideSignal::None);
        assert_eq!(d.on_esc_keydown(300, false), OverrideSignal::DoubleEscPanicStop { interval_ms: 300 });
    }

    #[test]
    fn signal_records_serde() {
        let r = OverrideSignal::PhysicalPointerTakeover { dx: 9, dy: -2 }.into_record().unwrap();
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["type"], "physical_pointer_takeover");
        assert_eq!(v["dx"], 9);
        let r = OverrideSignal::DoubleEscPanicStop { interval_ms: 150 }.into_record().unwrap();
        let v = serde_json::to_value(&r).unwrap();
        assert_eq!(v["type"], "double_esc_panic_stop");
        assert_eq!(v["intervalMs"], 150);
        assert!(OverrideSignal::None.into_record().is_none());
    }
}
