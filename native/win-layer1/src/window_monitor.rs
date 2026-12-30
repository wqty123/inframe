//! Issue #114 Phase 2: lightweight 30s WindowInputMonitor.
//!
//! After `observe` (and, when wired by the daemon, after `act` touch a target) the
//! monitor arms for 30 seconds. While armed a tiny worker compares the foreground
//! HWND, the physical-input sequence, and pointer-over-target; any external activity
//! touching the targeted window is recorded as `{hwnd, reason}` and drained into the
//! next `observe` result.
//!
//! Issue #141 proposal 20: the worker parks on a Condvar with no timeout while
//! disarmed (no 5 Hz busy polling), wakes immediately on arm/disarm/shutdown, and is
//! nudged while armed by OUTOFCONTEXT WinEvent hooks for foreground changes, target
//! destruction and restore-from-minimize. The hooks only read Win32 state and signal
//! the Condvar; foreground/cursor sampling still uses the on-demand
//! `physical_input_seq` + `GetWindowRect`/`GetCursorPos` path. The pure
//! `WindowInputMonitorCore` owns all decisions so tests never sleep or touch real
//! windows.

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

    /// Explicitly disarm; the worker then re-parks on the timeout-free Condvar wait.
    pub fn disarm(&mut self) {
        self.armed = false;
        self.target_hwnd = 0;
    }

    /// Absolute TTL deadline in the sample clock (0 when disarmed).
    pub fn deadline_ms(&self) -> u64 {
        if self.armed {
            self.expires_at_ms
        } else {
            0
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

/// How the monitor worker should wait after looking at its shared state.
///
/// Deliberately pure (no clock, no Win32): tests exercise this state machine over
/// arbitrary timestamps without sleeping. `Parked` carries no timeout, which is how
/// the disarmed path guarantees zero periodic wakeups.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MonitorWaitPlan {
    Stop,
    Parked,
    SampleNow,
    WaitMs(u64),
}

/// Choose the worker's next wait from an explicit sample of the shared state.
pub fn plan_monitor_wait(
    stop: bool,
    armed: bool,
    wake_pending: bool,
    now_ms: u64,
    deadline_ms: u64,
    poll_interval_ms: u64,
) -> MonitorWaitPlan {
    if stop {
        return MonitorWaitPlan::Stop;
    }
    if !armed {
        // No timer at all while disarmed: only an arm/disarm/stop notification or
        // a relevant WinEvent can wake the Condvar.
        return MonitorWaitPlan::Parked;
    }
    if wake_pending {
        return MonitorWaitPlan::SampleNow;
    }
    let remaining = deadline_ms.saturating_sub(now_ms);
    if remaining == 0 {
        return MonitorWaitPlan::SampleNow;
    }
    MonitorWaitPlan::WaitMs(remaining.min(poll_interval_ms.max(1)))
}

#[cfg(windows)]
mod platform {
    use super::*;
    use std::cell::Cell;
    use std::sync::atomic::{AtomicU32, Ordering};
    use std::sync::mpsc;
    use std::sync::{Arc, Condvar, Mutex, MutexGuard};
    use std::thread::{self, JoinHandle};
    use std::time::Duration;
    use windows::Win32::Foundation::{HWND, LPARAM, POINT, RECT, WPARAM};
    use windows::Win32::System::Threading::GetCurrentThreadId;
    use windows::Win32::UI::Accessibility::{SetWinEventHook, UnhookWinEvent, HWINEVENTHOOK};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, GetCursorPos, GetForegroundWindow, GetMessageW, GetWindowRect,
        IsWindow, PeekMessageW, PostThreadMessageW, TranslateMessage, EVENT_OBJECT_DESTROY,
        EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, MSG, PM_NOREMOVE,
        WINEVENT_OUTOFCONTEXT, WM_QUIT,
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

    /// State shared by the worker, the WinEvent hook thread and the public facade.
    #[derive(Default)]
    struct MonitorShared {
        state: Mutex<MonitorState>,
        wake: Condvar,
    }

    #[derive(Default)]
    struct MonitorState {
        core: WindowInputMonitorCore,
        stop: bool,
        /// Bumped by arm/disarm/shutdown and relevant WinEvents; the worker
        /// remembers the epoch it last sampled.
        epoch: u64,
        sampled_epoch: u64,
        /// Worker is blocked in the timeout-free (disarmed) Condvar wait.
        parked: bool,
        /// Meaningful wakes from blocking waits (samples after a poll/event or a
        /// stop/arm transition). Spurious Condvar wakeups do not increment it.
        wakeups: u64,
    }

    fn lock_state(shared: &MonitorShared) -> MutexGuard<'_, MonitorState> {
        shared
            .state
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    thread_local! {
        /// OUTOFCONTEXT WinEvent callbacks run on the hook thread; this points at
        /// this monitor instance's shared state for the lifetime of that thread.
        static WIN_EVENT_SHARED: Cell<*const MonitorShared> =
            const { Cell::new(std::ptr::null()) };
    }

    /// True when a WinEvent can change what WindowInputMonitorCore::tick sees for
    /// the target. Pure, so tests can cover it without generating real events.
    pub(super) fn window_event_matches_target(
        event: u32,
        hwnd: isize,
        target: isize,
        id_object: i32,
        id_child: i32,
    ) -> bool {
        match event {
            // Any foreground change may enter or leave the target.
            EVENT_SYSTEM_FOREGROUND => true,
            // EVENT_OBJECT_DESTROY also fires for child controls and other
            // non-window objects. Only OBJID_WINDOW (0) + CHILDID_SELF (0)
            // is the target top-level window's own destruction.
            EVENT_OBJECT_DESTROY => {
                hwnd == target && id_object == 0 && id_child == 0
            }
            // Restore-from-minimize for the target is always its own window event.
            EVENT_SYSTEM_MINIMIZEEND => hwnd == target,
            _ => false,
        }
    }

    unsafe extern "system" fn window_event_proc(
        _hook: HWINEVENTHOOK,
        event: u32,
        hwnd: HWND,
        id_object: i32,
        id_child: i32,
        _id_event_thread: u32,
        _dwm_event_time: u32,
    ) {
        let shared = WIN_EVENT_SHARED.with(|cell| cell.get());
        if shared.is_null() {
            return;
        }
        // SAFETY: hook_thread_main installs this pointer from its own Arc and
        // clears it before that thread drops the Arc.
        let shared = unsafe { &*shared };
        let mut state = lock_state(shared);
        if state.stop {
            return;
        }
        let Some(target) = state.core.armed_target() else {
            // Disarmed: never wake the worker (it must stay parked with zero
            // wakeups until an explicit arm transition).
            return;
        };
        if !window_event_matches_target(event, hwnd.0 as isize, target, id_object, id_child) {
            return;
        }
        state.epoch = state.epoch.wrapping_add(1);
        drop(state);
        shared.wake.notify_all();
    }

    fn hook_thread_main(
        shared: Arc<MonitorShared>,
        thread_id: Arc<AtomicU32>,
        ready: mpsc::Sender<()>,
    ) {
        // Force-create this thread's message queue before publishing its id so
        // shutdown's PostThreadMessageW(WM_QUIT) can never be dropped.
        let mut queue_probe = MSG::default();
        unsafe {
            let _ = PeekMessageW(&mut queue_probe, None, 0, 0, PM_NOREMOVE);
            thread_id.store(GetCurrentThreadId(), Ordering::Release);
        }
        WIN_EVENT_SHARED.with(|slot| slot.set(Arc::as_ptr(&shared)));
        let hooks = unsafe {
            [
                SetWinEventHook(
                    EVENT_SYSTEM_FOREGROUND,
                    EVENT_SYSTEM_FOREGROUND,
                    None,
                    Some(window_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_OBJECT_DESTROY,
                    EVENT_OBJECT_DESTROY,
                    None,
                    Some(window_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
                SetWinEventHook(
                    EVENT_SYSTEM_MINIMIZEEND,
                    EVENT_SYSTEM_MINIMIZEEND,
                    None,
                    Some(window_event_proc),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT,
                ),
            ]
        };
        let _ = ready.send(());
        let mut message = MSG::default();
        // A shutdown that raced thread start (ready timed out) sets stop before
        // the id is published; checking stop here prevents a stranded pump.
        while !lock_state(&shared).stop && unsafe { GetMessageW(&mut message, None, 0, 0) }.0 > 0 {
            unsafe {
                let _ = TranslateMessage(&message);
                DispatchMessageW(&message);
            }
        }
        for hook in hooks {
            if !hook.0.is_null() {
                unsafe {
                    let _ = UnhookWinEvent(hook);
                }
            }
        }
        WIN_EVENT_SHARED.with(|slot| slot.set(std::ptr::null()));
        thread_id.store(0, Ordering::Release);
    }

    fn monitor_loop(shared: Arc<MonitorShared>) {
        loop {
            let sample_target = {
                let mut state = lock_state(&shared);
                let plan = plan_monitor_wait(
                    state.stop,
                    state.core.is_armed(),
                    state.epoch != state.sampled_epoch,
                    crate::input_preemption::now_ms(),
                    state.core.deadline_ms(),
                    WINDOW_INPUT_MONITOR_POLL_INTERVAL_MS,
                );
                match plan {
                    MonitorWaitPlan::Stop => return,
                    MonitorWaitPlan::Parked => {
                        let parked_epoch = state.epoch;
                        state.parked = true;
                        state = shared
                            .wake
                            .wait(state)
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        state.parked = false;
                        if state.stop || state.core.is_armed() || state.epoch != parked_epoch {
                            state.wakeups = state.wakeups.saturating_add(1);
                        }
                        continue;
                    }
                    MonitorWaitPlan::SampleNow => {
                        state.sampled_epoch = state.epoch;
                        state.core.armed_target()
                    }
                    MonitorWaitPlan::WaitMs(wait_ms) => {
                        let (guard, timeout) = shared
                            .wake
                            .wait_timeout(state, Duration::from_millis(wait_ms))
                            .unwrap_or_else(|poisoned| poisoned.into_inner());
                        state = guard;
                        state.wakeups = state.wakeups.saturating_add(1);
                        if timeout.timed_out() {
                            // Poll tick: on-demand physical_input_seq +
                            // GetWindowRect/GetCursorPos sample.
                            state.sampled_epoch = state.epoch;
                            state.core.armed_target()
                        } else {
                            // Arm/disarm/stop or a relevant WinEvent: re-plan
                            // immediately (SampleNow when the epoch advanced).
                            continue;
                        }
                    }
                }
            };
            if let Some(target) = sample_target {
                let sample = sample_for(target);
                let mut state = lock_state(&shared);
                if !state.stop {
                    state.core.tick(&sample);
                }
            }
        }
    }

    /// Background 30s activity monitor. `arm_hwnd`/`arm_foreground` record the
    /// target; `drain` returns and clears at most eight compact activity records.
    pub struct WindowInputMonitor {
        shared: Arc<MonitorShared>,
        hook_thread_id: Arc<AtomicU32>,
        worker: Mutex<Option<JoinHandle<()>>>,
        hook: Mutex<Option<JoinHandle<()>>>,
    }

    impl WindowInputMonitor {
        pub fn start() -> Self {
            let shared = Arc::new(MonitorShared::default());
            let hook_thread_id = Arc::new(AtomicU32::new(0));
            let (ready_tx, ready_rx) = mpsc::channel();
            let hook_shared = shared.clone();
            let hook_id = hook_thread_id.clone();
            let hook = thread::Builder::new()
                .name("window-monitor-hook".into())
                .spawn(move || hook_thread_main(hook_shared, hook_id, ready_tx))
                .expect("spawn window monitor event thread");
            // Wait for the hook thread's message queue + hooks before returning so
            // an immediate shutdown notify/PostThreadMessageW always lands.
            let _ = ready_rx.recv_timeout(Duration::from_secs(2));
            let worker_shared = shared.clone();
            let worker = thread::Builder::new()
                .name("window-monitor".into())
                .spawn(move || monitor_loop(worker_shared))
                .expect("spawn window monitor thread");
            Self {
                shared,
                hook_thread_id,
                worker: Mutex::new(Some(worker)),
                hook: Mutex::new(Some(hook)),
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
            {
                let mut state = lock_state(&self.shared);
                state.core.arm(hwnd, &sample, WINDOW_INPUT_MONITOR_TTL_MS);
                state.epoch = state.epoch.wrapping_add(1);
            }
            self.shared.wake.notify_all();
        }

        /// Explicitly disarm and wake the worker so it parks on the Condvar
        /// without a timer.
        pub fn disarm(&self) {
            {
                let mut state = lock_state(&self.shared);
                state.core.disarm();
                state.epoch = state.epoch.wrapping_add(1);
            }
            self.shared.wake.notify_all();
        }

        pub fn is_armed(&self) -> bool {
            lock_state(&self.shared).core.is_armed()
        }

        pub fn armed_target(&self) -> Option<isize> {
            lock_state(&self.shared).core.armed_target()
        }

        pub fn drain(&self) -> Vec<ExternalWindowActivity> {
            lock_state(&self.shared).core.drain()
        }

        pub fn shutdown(&self) {
            {
                let mut state = lock_state(&self.shared);
                state.stop = true;
                state.epoch = state.epoch.wrapping_add(1);
            }
            self.shared.wake.notify_all();
            let thread_id = self.hook_thread_id.load(Ordering::Acquire);
            if thread_id != 0 {
                unsafe {
                    let _ = PostThreadMessageW(thread_id, WM_QUIT, WPARAM(0), LPARAM(0));
                }
            }
            if let Ok(mut join) = self.worker.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
            if let Ok(mut join) = self.hook.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
        }

        #[cfg(test)]
        pub(super) fn test_parked(&self) -> bool {
            lock_state(&self.shared).parked
        }

        #[cfg(test)]
        pub(super) fn test_wakeups(&self) -> u64 {
            lock_state(&self.shared).wakeups
        }
    }

    impl Drop for WindowInputMonitor {
        fn drop(&mut self) {
            self.shutdown();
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
        pub fn disarm(&self) {}
        pub fn is_armed(&self) -> bool {
            false
        }
        pub fn armed_target(&self) -> Option<isize> {
            None
        }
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
    #[cfg(windows)]
    use std::time::Duration;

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

    // ---- issue #141 proposal 20: Condvar parking + WinEvent wakeups ----

    #[test]
    fn disarmed_plan_parks_without_a_timer_at_any_timestamp() {
        // A disarmed monitor must never schedule a poll wakeup, no matter how much
        // time passes: this is the pure form of the no-5Hz-busy-polling contract.
        for now_ms in (0..60_000).step_by(WINDOW_INPUT_MONITOR_POLL_INTERVAL_MS as usize) {
            assert_eq!(
                plan_monitor_wait(false, false, false, now_ms, 0, WINDOW_INPUT_MONITOR_POLL_INTERVAL_MS),
                MonitorWaitPlan::Parked,
            );
        }
        // A pending wake while disarmed still parks: only explicit arm() can make
        // the worker sample.
        assert_eq!(
            plan_monitor_wait(false, false, true, 123, 456, 200),
            MonitorWaitPlan::Parked,
        );
    }

    #[test]
    fn armed_plan_is_bounded_by_poll_interval_and_ttl() {
        assert_eq!(
            plan_monitor_wait(false, true, false, 1_000, 31_000, 200),
            MonitorWaitPlan::WaitMs(200),
        );
        assert_eq!(
            plan_monitor_wait(false, true, false, 30_950, 31_000, 200),
            MonitorWaitPlan::WaitMs(50),
        );
        assert_eq!(
            plan_monitor_wait(false, true, false, 31_000, 31_000, 200),
            MonitorWaitPlan::SampleNow,
        );
        assert_eq!(
            plan_monitor_wait(false, true, true, 1_000, 31_000, 200),
            MonitorWaitPlan::SampleNow,
        );
        assert_eq!(
            plan_monitor_wait(true, true, false, 1_000, 31_000, 200),
            MonitorWaitPlan::Stop,
        );
    }

    #[cfg(windows)]
    #[test]
    fn winevent_filter_only_wakes_for_target_relevant_events() {
        use windows::Win32::UI::WindowsAndMessaging::{
            EVENT_OBJECT_DESTROY, EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND,
            EVENT_SYSTEM_MINIMIZESTART,
        };
        assert!(platform::window_event_matches_target(EVENT_SYSTEM_FOREGROUND, 999, 42, 0, 0));
        assert!(platform::window_event_matches_target(EVENT_OBJECT_DESTROY, 42, 42, 0, 0));
        assert!(!platform::window_event_matches_target(EVENT_OBJECT_DESTROY, 41, 42, 0, 0));
        assert!(platform::window_event_matches_target(EVENT_SYSTEM_MINIMIZEEND, 42, 42, 0, 0));
        assert!(!platform::window_event_matches_target(EVENT_SYSTEM_MINIMIZEEND, 41, 42, 0, 0));
        assert!(!platform::window_event_matches_target(EVENT_SYSTEM_MINIMIZESTART, 42, 42, 0, 0));
    }

    #[cfg(windows)]
    #[test]
    fn winevent_destroy_requires_objid_window_and_childid_self() {
        use windows::Win32::UI::WindowsAndMessaging::EVENT_OBJECT_DESTROY;
        // Top-level target destruction: id_object == OBJID_WINDOW (0),
        // id_child == CHILDID_SELF (0).
        assert!(platform::window_event_matches_target(EVENT_OBJECT_DESTROY, 42, 42, 0, 0));
        // Child controls / other accessible objects on the same top-level hwnd
        // must not pretend that the top-level window itself was destroyed.
        for (id_object, id_child) in [(1_i32, 0_i32), (-4, 0), (0, 1), (0, -2), (1, 1)] {
            assert!(
                !platform::window_event_matches_target(
                    EVENT_OBJECT_DESTROY, 42, 42, id_object, id_child,
                ),
                "destroy ids ({id_object}, {id_child}) must be ignored"
            );
        }
        // A true top-level destroy for a different hwnd stays irrelevant too.
        assert!(!platform::window_event_matches_target(EVENT_OBJECT_DESTROY, 41, 42, 0, 0));
    }

    #[cfg(windows)]
    fn wait_until(timeout: std::time::Duration, mut ready: impl FnMut() -> bool) -> bool {
        let started = std::time::Instant::now();
        while started.elapsed() < timeout {
            if ready() {
                return true;
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        ready()
    }

    #[cfg(windows)]
    fn desktop_window_hwnd() -> isize {
        let hwnd = unsafe { windows::Win32::UI::WindowsAndMessaging::GetDesktopWindow() };
        assert!(!hwnd.0.is_null());
        hwnd.0 as isize
    }

    #[cfg(windows)]
    #[test]
    fn disarmed_monitor_sleeps_on_condvar_with_zero_wakeups() {
        let monitor = WindowInputMonitor::start();
        assert!(wait_until(Duration::from_secs(2), || monitor.test_parked()));
        let wakes = monitor.test_wakeups();
        std::thread::sleep(Duration::from_millis(450));
        assert_eq!(
            monitor.test_wakeups(),
            wakes,
            "disarmed monitor must not poll at 5 Hz"
        );
        assert!(monitor.test_parked());
        assert!(!monitor.is_armed());
        monitor.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn arm_and_disarm_transitions_wake_a_parked_monitor() {
        let monitor = WindowInputMonitor::start();
        assert!(wait_until(Duration::from_secs(2), || monitor.test_parked()));
        let target = desktop_window_hwnd();
        let before = monitor.test_wakeups();

        let started = std::time::Instant::now();
        monitor.arm_hwnd(target);
        assert!(wait_until(Duration::from_secs(2), || monitor.test_wakeups() > before));
        let arm_wake = started.elapsed();
        assert!(monitor.is_armed());
        assert_eq!(monitor.armed_target(), Some(target));
        eprintln!("monitor arm wake latency: {arm_wake:?}");
        assert!(arm_wake < Duration::from_millis(100), "arm wake took {arm_wake:?}");

        let started = std::time::Instant::now();
        monitor.disarm();
        assert!(!monitor.is_armed());
        assert!(wait_until(Duration::from_secs(2), || monitor.test_parked()));
        let disarm_wake = started.elapsed();
        eprintln!("monitor disarm wake latency: {disarm_wake:?}");
        assert!(
            disarm_wake < Duration::from_millis(100),
            "disarm wake took {disarm_wake:?}"
        );

        // Once disarmed the worker is parked again: no timed wakeups while idle.
        let after_disarm = monitor.test_wakeups();
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(monitor.test_wakeups(), after_disarm);
        monitor.shutdown();
    }

    #[cfg(windows)]
    #[test]
    fn shutdown_wakes_parked_and_armed_monitors_immediately() {
        let parked = WindowInputMonitor::start();
        assert!(wait_until(Duration::from_secs(2), || parked.test_parked()));
        let started = std::time::Instant::now();
        parked.shutdown();
        let parked_exit = started.elapsed();
        eprintln!("monitor parked shutdown latency: {parked_exit:?}");
        assert!(
            parked_exit < Duration::from_millis(100),
            "parked shutdown took {parked_exit:?}"
        );

        let armed = WindowInputMonitor::start();
        let target = desktop_window_hwnd();
        armed.arm_hwnd(target);
        assert!(wait_until(Duration::from_secs(2), || armed.test_wakeups() > 0));
        let started = std::time::Instant::now();
        armed.shutdown();
        let armed_exit = started.elapsed();
        eprintln!("monitor armed shutdown latency: {armed_exit:?}");
        assert!(
            armed_exit < Duration::from_millis(100),
            "armed shutdown took {armed_exit:?}"
        );
    }
}
