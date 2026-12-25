//! Issue #114 Phase 2: lightweight 30s WindowInputMonitor.
//!
//! After `observe` (and, when wired by the daemon, after `act` touch a target) the
//! monitor arms for 30 seconds. A tiny polling thread compares the foreground HWND,
//! the physical-input sequence, and pointer-over-target; any external activity
//! touching the targeted window is recorded as `{hwnd, reason}` and drained into the
//! next `observe` result. The pure `WindowInputMonitorCore` owns all decisions so
//! tests never sleep or touch real windows.

use crate::protocol::ExternalWindowActivity;

pub const WINDOW_INPUT_MONITOR_TTL_MS: u64 = 30_000;
pub const WINDOW_INPUT_MONITOR_POLL_INTERVAL_MS: u64 = 200;
pub const WINDOW_INPUT_MONITOR_MAX_PENDING: usize = 8;

pub const REASON_FOREGROUND_CHANGED: &str = "foreground_changed";
pub const REASON_FOREGROUND_LOST: &str = "foreground_lost";
pub const REASON_PHYSICAL_INPUT: &str = "physical_input";
pub const REASON_POINTER_ENTERED: &str = "pointer_entered";
pub const REASON_WINDOW_CLOSED: &str = "window_closed";

/// One cheap platform sample consumed by the pure monitor core.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct WindowMonitorSample {
    pub now_ms: u64,
    pub foreground_hwnd: isize,
    pub input_seq: u64,
    pub target_exists: bool,
    pub pointer_over_target: bool,
}

/// Pure state machine for the 30s monitor. All transitions are explicit timestamps;
/// no wall-clock or Win32 access happens here.
#[derive(Debug, Clone, Default)]
pub struct WindowInputMonitorCore {
    armed: bool,
    target_hwnd: isize,
    expires_at_ms: u64,
    last_foreground_hwnd: isize,
    last_input_seq: u64,
    last_pointer_over_target: bool,
    last_target_exists: bool,
    pending: Vec<ExternalWindowActivity>,
}

impl WindowInputMonitorCore {
    pub fn arm(
        &mut self,
        target_hwnd: isize,
        sample: &WindowMonitorSample,
        ttl_ms: u64,
    ) {
        if target_hwnd == 0 {
            self.armed = false;
            self.target_hwnd = 0;
            return;
        }
        self.armed = true;
        self.target_hwnd = target_hwnd;
        self.expires_at_ms = sample.now_ms.saturating_add(ttl_ms);
        self.last_foreground_hwnd = sample.foreground_hwnd;
        self.last_input_seq = sample.input_seq;
        self.last_pointer_over_target = sample.pointer_over_target;
        self.last_target_exists = sample.target_exists;
        if !sample.target_exists {
            self.record(target_hwnd, REASON_WINDOW_CLOSED);
            self.armed = false;
        }
    }

    pub fn tick(&mut self, sample: &WindowMonitorSample) -> bool {
        if !self.armed {
            return false;
        }
        if sample.now_ms >= self.expires_at_ms {
            self.armed = false;
            return false;
        }
        if !sample.target_exists {
            if self.last_target_exists {
                self.record(self.target_hwnd, REASON_WINDOW_CLOSED);
            }
            self.last_target_exists = false;
            self.armed = false;
            return true;
        }
        self.last_target_exists = true;
        let mut recorded = false;
        if sample.foreground_hwnd != self.last_foreground_hwnd {
            if sample.foreground_hwnd == self.target_hwnd {
                recorded |= self.record(self.target_hwnd, REASON_FOREGROUND_CHANGED);
            } else if self.last_foreground_hwnd == self.target_hwnd {
                recorded |= self.record(self.target_hwnd, REASON_FOREGROUND_LOST);
            }
            self.last_foreground_hwnd = sample.foreground_hwnd;
        }
        if sample.input_seq != self.last_input_seq {
            let pointer_entered =
                sample.pointer_over_target && !self.last_pointer_over_target;
            if pointer_entered {
                recorded |= self.record(self.target_hwnd, REASON_POINTER_ENTERED);
            }
            if sample.foreground_hwnd == self.target_hwnd || sample.pointer_over_target {
                recorded |= self.record(self.target_hwnd, REASON_PHYSICAL_INPUT);
            }
            self.last_input_seq = sample.input_seq;
        }
        self.last_pointer_over_target = sample.pointer_over_target;
        recorded
    }

    fn record(&mut self, hwnd: isize, reason: &str) -> bool {
        if self
            .pending
            .iter()
            .any(|event| event.hwnd == hwnd && event.reason == reason)
        {
            return false;
        }
        if self.pending.len() >= WINDOW_INPUT_MONITOR_MAX_PENDING {
            return false;
        }
        self.pending.push(ExternalWindowActivity {
            hwnd,
            reason: reason.to_string(),
        });
        true
    }

    pub fn drain(&mut self) -> Vec<ExternalWindowActivity> {
        std::mem::take(&mut self.pending)
    }

    pub fn armed_target(&self) -> Option<isize> {
        self.armed.then_some(self.target_hwnd)
    }

    pub fn is_armed(&self) -> bool {
        self.armed
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use windows::Win32::Foundation::{HWND, POINT, RECT};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetCursorPos, GetForegroundWindow, GetWindowRect, IsWindow,
    };

    fn hwnd_from_isize(value: isize) -> HWND {
        HWND(value as *mut core::ffi::c_void)
    }

    pub(super) fn sample_for(target_hwnd: isize) -> WindowMonitorSample {
        let foreground = unsafe { GetForegroundWindow() };
        let foreground_hwnd = if foreground.0.is_null() {
            0
        } else {
            foreground.0 as isize
        };
        let mut target_exists = false;
        let mut pointer_over_target = false;
        if target_hwnd != 0 {
            let target = hwnd_from_isize(target_hwnd);
            target_exists = unsafe { IsWindow(Some(target)).as_bool() };
            if target_exists {
                let mut rect = RECT::default();
                let mut point = POINT::default();
                if unsafe { GetWindowRect(target, &mut rect) }.is_ok()
                    && unsafe { GetCursorPos(&mut point) }.is_ok()
                {
                    pointer_over_target = point.x >= rect.left
                        && point.x < rect.right
                        && point.y >= rect.top
                        && point.y < rect.bottom;
                }
            }
        }
        WindowMonitorSample {
            now_ms: crate::input_preemption::now_ms(),
            foreground_hwnd,
            input_seq: crate::input_preemption::physical_input_seq(),
            target_exists,
            pointer_over_target,
        }
    }

    pub fn current_foreground_hwnd() -> isize {
        let foreground = unsafe { GetForegroundWindow() };
        if foreground.0.is_null() {
            0
        } else {
            foreground.0 as isize
        }
    }

    fn monitor_loop(shared: Arc<Mutex<WindowInputMonitorCore>>, stop: Arc<AtomicBool>) {
        while !stop.load(Ordering::Relaxed) {
            let target = {
                shared
                    .lock()
                    .ok()
                    .and_then(|core| core.armed_target())
                    .unwrap_or(0)
            };
            if target != 0 {
                let sample = sample_for(target);
                if let Ok(mut core) = shared.lock() {
                    core.tick(&sample);
                }
            }
            thread::sleep(Duration::from_millis(WINDOW_INPUT_MONITOR_POLL_INTERVAL_MS));
        }
    }

    /// Background 30s activity monitor. `arm_hwnd`/`arm_foreground` record the
    /// target; `drain` returns and clears at most eight compact activity records.
    pub struct WindowInputMonitor {
        shared: Arc<Mutex<WindowInputMonitorCore>>,
        stop: Arc<AtomicBool>,
        join: Mutex<Option<JoinHandle<()>>>,
    }

    impl WindowInputMonitor {
        pub fn start() -> Self {
            let shared = Arc::new(Mutex::new(WindowInputMonitorCore::default()));
            let stop = Arc::new(AtomicBool::new(false));
            let thread_shared = shared.clone();
            let thread_stop = stop.clone();
            let join = thread::spawn(move || monitor_loop(thread_shared, thread_stop));
            Self {
                shared,
                stop,
                join: Mutex::new(Some(join)),
            }
        }

        pub fn arm_foreground(&self) {
            let hwnd = current_foreground_hwnd();
            if hwnd != 0 {
                self.arm_hwnd(hwnd);
            }
        }

        pub fn arm_hwnd(&self, hwnd: isize) {
            if hwnd == 0 {
                return;
            }
            let sample = sample_for(hwnd);
            if let Ok(mut core) = self.shared.lock() {
                core.arm(hwnd, &sample, WINDOW_INPUT_MONITOR_TTL_MS);
            }
        }

        pub fn drain(&self) -> Vec<ExternalWindowActivity> {
            self.shared
                .lock()
                .map(|mut core| core.drain())
                .unwrap_or_default()
        }

        pub fn shutdown(&self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Ok(mut join) = self.join.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
        }
    }

    impl Drop for WindowInputMonitor {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Ok(mut join) = self.join.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
        }
    }
}

#[cfg(not(windows))]
mod platform {
    use super::*;
    use std::sync::Mutex;

    pub fn current_foreground_hwnd() -> isize {
        0
    }

    /// Non-Windows fallback: the pure core still exists for cross-platform unit
    /// tests, but the daemon never arms a Win32 monitor here.
    #[derive(Default)]
    pub struct WindowInputMonitor {
        core: Mutex<WindowInputMonitorCore>,
    }

    impl WindowInputMonitor {
        pub fn start() -> Self {
            Self::default()
        }
        pub fn arm_foreground(&self) {}
        pub fn arm_hwnd(&self, _hwnd: isize) {}
        pub fn drain(&self) -> Vec<ExternalWindowActivity> {
            self.core
                .lock()
                .map(|mut core| core.drain())
                .unwrap_or_default()
        }
        pub fn shutdown(&self) {}
    }
}

pub use platform::{current_foreground_hwnd, WindowInputMonitor};

#[cfg(test)]
mod tests {
    use super::*;

    fn sample(now: u64, foreground: isize, seq: u64) -> WindowMonitorSample {
        WindowMonitorSample {
            now_ms: now,
            foreground_hwnd: foreground,
            input_seq: seq,
            target_exists: true,
            pointer_over_target: false,
        }
    }

    #[test]
    fn expires_after_thirty_seconds_without_sleeping() {
        let mut core = WindowInputMonitorCore::default();
        core.arm(42, &sample(1_000, 42, 5), WINDOW_INPUT_MONITOR_TTL_MS);
        assert!(core.is_armed());
        assert_eq!(core.armed_target(), Some(42));
        core.tick(&sample(30_999, 77, 5));
        assert_eq!(core.drain(), vec![ExternalWindowActivity {
            hwnd: 42,
            reason: REASON_FOREGROUND_LOST.to_string(),
        }]);
        assert!(core.is_armed());
        core.tick(&sample(31_000, 42, 5));
        assert!(!core.is_armed());
        assert!(core.drain().is_empty());
    }

    #[test]
    fn target_activity_is_reported_compact_and_deduplicated() {
        let mut core = WindowInputMonitorCore::default();
        core.arm(42, &sample(0, 42, 5), WINDOW_INPUT_MONITOR_TTL_MS);
        let mut moved_away = sample(100, 77, 5);
        assert!(core.tick(&moved_away));
        moved_away.now_ms = 200;
        assert!(!core.tick(&moved_away));
        // Physical input while the target is not foreground and the pointer is elsewhere
        // is unrelated user activity and must not be reported.
        let elsewhere = WindowMonitorSample { input_seq: 6, ..sample(300, 77, 6) };
        assert!(!core.tick(&elsewhere));
        // Coming back to the target records foreground_changed exactly once.
        assert!(core.tick(&sample(400, 42, 6)));
        assert!(!core.tick(&sample(500, 42, 6)));
        assert!(core.tick(&sample(600, 42, 7)));
        let events = core.drain();
        assert_eq!(events.iter().map(|e| e.reason.as_str()).collect::<Vec<_>>(), vec![
            REASON_FOREGROUND_LOST,
            REASON_FOREGROUND_CHANGED,
            REASON_PHYSICAL_INPUT,
        ]);
        assert!(events.iter().all(|event| event.hwnd == 42));
        assert!(core.drain().is_empty());
    }

    #[test]
    fn pointer_entry_requires_physical_input_and_is_bounded() {
        let mut core = WindowInputMonitorCore::default();
        core.arm(7, &sample(0, 7, 10), WINDOW_INPUT_MONITOR_TTL_MS);
        let mut hover = sample(100, 7, 10);
        hover.pointer_over_target = true;
        assert!(!core.tick(&hover));
        assert!(core.drain().is_empty());
        // A later physical input with the pointer already over the target reports
        // ordinary physical_input; re-arm then expect a fresh pointer transition.
        hover.now_ms = 200;
        hover.input_seq = 11;
        assert!(core.tick(&hover));
        assert_eq!(core.drain(), vec![
            ExternalWindowActivity { hwnd: 7, reason: REASON_PHYSICAL_INPUT.to_string() },
        ]);
        core.arm(7, &sample(300, 7, 11), WINDOW_INPUT_MONITOR_TTL_MS);
        let mut entered = sample(400, 7, 12);
        entered.pointer_over_target = true;
        assert!(core.tick(&entered));
        assert_eq!(core.drain(), vec![
            ExternalWindowActivity { hwnd: 7, reason: REASON_POINTER_ENTERED.to_string() },
            ExternalWindowActivity { hwnd: 7, reason: REASON_PHYSICAL_INPUT.to_string() },
        ]);
        // Re-arming resets the 30s deadline and the sampled baseline, but preserves
        // nothing that was already drained.
        core.arm(7, &sample(1_000, 7, 11), WINDOW_INPUT_MONITOR_TTL_MS);
        assert!(core.is_armed());
        core.tick(&sample(30_999, 7, 11));
        assert!(core.is_armed());
    }

    #[test]
    fn window_close_is_reported_and_disarms() {
        let mut core = WindowInputMonitorCore::default();
        core.arm(9, &sample(0, 9, 0), WINDOW_INPUT_MONITOR_TTL_MS);
        let gone = WindowMonitorSample { target_exists: false, ..sample(100, 9, 0) };
        assert!(core.tick(&gone));
        assert!(!core.is_armed());
        assert_eq!(core.drain(), vec![ExternalWindowActivity {
            hwnd: 9,
            reason: REASON_WINDOW_CLOSED.to_string(),
        }]);
        assert!(!core.tick(&sample(200, 9, 1)));
        assert!(core.drain().is_empty());
    }
}
