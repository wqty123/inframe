//! Focused-text-selection probing for high-precision attention fallback.
//!
//! UIA selection queries are cross-process COM calls and may hang on unresponsive
//! applications, so they are isolated on a single resident COM MTA worker thread
//! (issues #103/#104) that owns the UIAutomation instance for its lifetime. The
//! realtime IPC path only reads the last completed snapshot; a 3s watchdog clears
//! `pending` and abandons/respawns a wedged worker so a hung far-end call can never
//! starve selection sensing forever (issue #127).
//!
//! Issue #139: the worker now constructs `IUIAutomation` once and reuses it for every
//! query (instead of a fresh `CoCreateInstance` on each 300ms poll), and abandoned
//! workers are capped. Once the cap is reached the gate trips an exponentially backed
//! off breaker, so a provider that never returns cannot make the daemon spawn a new
//! MTA thread every watchdog tick.

use std::time::{Duration, Instant};

#[derive(Debug, Clone, Default)]
pub struct TextSelectionState {
    pub text: Option<String>,
    /// Screen-space bounding rectangles of the selection ranges (issue #75
    /// upgrade B): `(x, y, w, h)` per UIA text range — drives margin anchors
    /// directly instead of fuzzy-matching selected text against OCR word boxes.
    pub rects: Vec<(i32, i32, i32, i32)>,
    pub ts_ms: u64,
}

/// Hard cap on worker threads that have been abandoned (their `Sender` dropped)
/// but are still blocked inside a cross-process UIA call. The currently active
/// worker is not counted, so at most `MAX_ABANDONED_WORKERS + 1` selection threads
/// can be alive at once (issue #139).
const MAX_ABANDONED_WORKERS: usize = 2;
/// First breaker window after the abandoned-worker cap is reached. Each further
/// capped abandonment episode doubles it until [`BREAKER_BACKOFF_MAX_MS`].
const BREAKER_BACKOFF_BASE_MS: u64 = 3_000;
const BREAKER_BACKOFF_MAX_MS: u64 = 60_000;

/// Exponential breaker window for consecutive capped abandonment episodes.
fn breaker_backoff_ms(consecutive_trips: u32) -> u64 {
    let shift = consecutive_trips.min(16);
    BREAKER_BACKOFF_BASE_MS
        .saturating_mul(1u64 << shift)
        .min(BREAKER_BACKOFF_MAX_MS)
}

/// Pure state machine for the UIA worker pool (issue #139). It knows nothing about
/// COM or threads so the cap and breaker behaviour can be unit-tested against a
/// synthetic clock: every `now` value is supplied by the caller.
#[derive(Debug, Default)]
struct SelectionWorkerGate {
    /// Worker ids that were abandoned while still blocked.
    abandoned_workers: Vec<u64>,
    /// An open breaker rejects new workers until this instant.
    breaker_until: Option<Instant>,
    /// Consecutive capped abandonment episodes (backoff exponent).
    consecutive_trips: u32,
}

impl SelectionWorkerGate {
    fn abandoned_count(&self) -> usize {
        self.abandoned_workers.len()
    }

    /// Whether a new worker may be started now. An open breaker and the hard
    /// abandoned-worker cap both veto a spawn.
    fn can_spawn(&self, now: Instant) -> bool {
        !self.breaker_until.is_some_and(|until| now < until)
            && self.abandoned_count() < MAX_ABANDONED_WORKERS
    }

    /// Record that `worker_id` was abandoned. Returns true while a replacement may
    /// be spawned immediately; at the cap it trips the breaker and returns false.
    fn on_abandon(&mut self, now: Instant, worker_id: u64) -> bool {
        if !self.abandoned_workers.contains(&worker_id) {
            self.abandoned_workers.push(worker_id);
        }
        if self.abandoned_count() < MAX_ABANDONED_WORKERS {
            return true;
        }
        self.trip(now);
        false
    }

    /// The thread owning `worker_id` finally returned and exited, freeing its slot.
    fn on_exit(&mut self, worker_id: u64) {
        self.abandoned_workers.retain(|id| *id != worker_id);
    }

    /// A fresh selection result arrived: reset the breaker and its backoff (the
    /// hard abandoned-thread count stays in place).
    fn on_success(&mut self) {
        self.breaker_until = None;
        self.consecutive_trips = 0;
    }

    fn trip(&mut self, now: Instant) {
        let backoff = Duration::from_millis(breaker_backoff_ms(self.consecutive_trips));
        self.breaker_until = Some(now + backoff);
        self.consecutive_trips = self.consecutive_trips.saturating_add(1);
    }
}

#[cfg(windows)]
mod win {
    use super::{SelectionWorkerGate, TextSelectionState};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, MutexGuard, OnceLock};
    use std::time::{Duration, Instant};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation};

    struct WorkerHandle {
        id: u64,
        tx: Sender<u64>,
    }

    #[derive(Default)]
    struct SelectionCache {
        state: Option<(Instant, TextSelectionState)>,
        pending: bool,
        /// Watchdog for hung cross-process UIA calls (issue #75): a wedged PDF reader or
        /// busy Electron main thread can suspend `get_selection()` indefinitely, and
        /// without a timeout `pending` would stay true for the daemon's whole lifetime,
        /// permanently killing selection sensing. After 3s the query is declared lost.
        pending_since: Option<Instant>,
        /// Monotonic generation counter (issue #79): a wedged thread that wakes after
        /// the watchdog fired must never overwrite fresher state nor clear the pending
        /// flag of its replacement query.
        pending_gen: u64,
    }

    static CACHE: OnceLock<Mutex<SelectionCache>> = OnceLock::new();
    static WORKER: OnceLock<Mutex<Option<WorkerHandle>>> = OnceLock::new();
    static GATE: OnceLock<Mutex<SelectionWorkerGate>> = OnceLock::new();
    static NEXT_WORKER_ID: AtomicU64 = AtomicU64::new(1);

    fn cache() -> &'static Mutex<SelectionCache> {
        CACHE.get_or_init(|| Mutex::new(SelectionCache::default()))
    }

    fn worker_slot() -> &'static Mutex<Option<WorkerHandle>> {
        WORKER.get_or_init(|| Mutex::new(None))
    }

    fn gate() -> &'static Mutex<SelectionWorkerGate> {
        GATE.get_or_init(|| Mutex::new(SelectionWorkerGate::default()))
    }

    fn lock_gate() -> MutexGuard<'static, SelectionWorkerGate> {
        gate()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Frees the worker's abandoned slot even if the thread panics.
    struct WorkerExitGuard(u64);
    impl Drop for WorkerExitGuard {
        fn drop(&mut self) {
            lock_gate().on_exit(self.0);
        }
    }

    fn store_result(generation: u64, text: Option<String>, rects: Vec<(i32, i32, i32, i32)>) {
        let state = TextSelectionState {
            text,
            rects,
            ts_ms: crate::input_preemption::now_ms(),
        };
        let accepted = if let Ok(mut cache) = cache().lock() {
            // Generation guard (issue #79): only the latest query may write back.
            if cache.pending_gen == generation {
                cache.state = Some((Instant::now(), state));
                cache.pending = false;
                cache.pending_since = None;
                true
            } else {
                false
            }
        } else {
            false
        };
        if accepted {
            lock_gate().on_success();
        }
    }

    /// Hands `generation` to the resident COM MTA worker, spawning it on first use.
    /// Returns false when the worker could not be started, the abandoned-thread cap
    /// is full, or the breaker is cooling down (issue #139).
    fn dispatch(generation: u64) -> bool {
        let mut slot = match worker_slot().lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(handle) = slot.as_ref() {
            if handle.tx.send(generation).is_ok() {
                return true;
            }
            // Receiver is gone (worker exited); fall through and respawn.
            *slot = None;
        }
        // Lock order is worker slot -> gate everywhere (see text_selection_async),
        // so the worker's exit guard cannot race the cap check.
        let can_spawn = {
            let gate = lock_gate();
            gate.can_spawn(Instant::now())
        };
        if !can_spawn {
            return false;
        }
        let worker_id = NEXT_WORKER_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel::<u64>();
        let spawned = std::thread::Builder::new()
            .name("inframe-selection-uia".into())
            .spawn(move || {
                let _exit = WorkerExitGuard(worker_id);
                // One COM apartment for the worker's whole lifetime (issues #103/#104).
                let initialized =
                    unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).is_ok() };
                // Issue #139: create UIAutomation once on this MTA thread and reuse
                // it for every query instead of a per-poll CoCreateInstance.
                let automation: Option<IUIAutomation> = if initialized {
                    unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL).ok() }
                } else {
                    None
                };
                while let Ok(generation) = rx.recv() {
                    let (text, rects) = match automation.as_ref() {
                        Some(automation) => super::query_text_selection_now(automation),
                        None => (None, Vec::new()),
                    };
                    store_result(generation, text, rects);
                }
                drop(automation);
                if initialized {
                    unsafe { CoUninitialize(); }
                }
            });
        match spawned {
            Ok(_) => {
                let _ = tx.send(generation);
                *slot = Some(WorkerHandle { id: worker_id, tx });
                true
            }
            Err(_) => false,
        }
    }

    pub fn text_selection_async() -> TextSelectionState {
        let mut should_refresh = false;
        let mut should_refresh_gen = 0_u64;
        let mut abandon_worker = false;
        let cached = if let Ok(mut cache) = cache().lock() {
            let stale = cache
                .state
                .as_ref()
                .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(300))
                .unwrap_or(true);
            // Self-healing watchdog: a pending query older than 3s is presumed wedged in
            // the remote process; clear the flag so fresh queries can be queued instead
            // of starving selection sensing forever.
            if cache.pending
                && cache
                    .pending_since
                    .is_some_and(|since| since.elapsed() >= Duration::from_millis(3_000))
            {
                cache.pending = false;
                cache.pending_since = None;
                // Abandon the wedged worker (issue #127): dropping its sender lets the
                // thread exit once the cross-process call finally returns, while the next
                // dispatch spawns a fresh COM MTA worker instead of queueing behind it.
                abandon_worker = true;
            }
            if stale && !cache.pending {
                cache.pending = true;
                cache.pending_since = Some(Instant::now());
                cache.pending_gen = cache.pending_gen.wrapping_add(1);
                should_refresh = true;
                should_refresh_gen = cache.pending_gen;
            }
            cache.state.as_ref().map(|(_, state)| state.clone())
        } else {
            None
        };
        if abandon_worker {
            // Take the handle and record the abandonment while holding the slot lock:
            // the worker's exit guard (which frees this id from the gate) runs only
            // after the dropped Sender is observed, so the id cannot be lost.
            let mut slot = match worker_slot().lock() {
                Ok(slot) => slot,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Some(handle) = slot.take() {
                lock_gate().on_abandon(Instant::now(), handle.id);
                // `handle` drops here, dropping its Sender.
            }
        }
        if should_refresh && !dispatch(should_refresh_gen) {
            if let Ok(mut cache) = cache().lock() {
                if cache.pending_gen == should_refresh_gen {
                    cache.pending = false;
                    cache.pending_since = None;
                }
            }
        }
        cached.unwrap_or_default()
    }
}

#[cfg(windows)]
fn query_text_selection_now(
    automation: &windows::Win32::UI::Accessibility::IUIAutomation,
) -> (Option<String>, Vec<(i32, i32, i32, i32)>) {
    use windows::Win32::System::Com::SAFEARRAY;
    use windows::Win32::System::Ole::{
        SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
        SafeArrayUnaccessData,
    };
    use windows::Win32::UI::Accessibility::{IUIAutomationTextPattern, UIA_TextPatternId};

    /// RAII guard for UIA's bounding-rectangle SAFEARRAY (issue #103): every returned
    /// array must be released with `SafeArrayDestroy`. The previous code never destroyed
    /// it, leaking one array per selection range on every 300ms refresh.
    struct SafeArrayGuard(*mut SAFEARRAY);
    impl Drop for SafeArrayGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                // SAFETY: the pointer came from `IUIAutomationTextRange::GetBoundingRectangles`
                // and is destroyed exactly once, after any access data is released.
                unsafe {
                    let _ = SafeArrayDestroy(self.0);
                }
            }
        }
    }

    unsafe {
        let result = (|| -> Option<(Option<String>, Vec<(i32, i32, i32, i32)>)> {
            let focused = automation.GetFocusedElement().ok()?;
            // Password-field guard (issues #103/#104): never exfiltrate the selection of a
            // protected input. Fail closed when the property query fails.
            if focused
                .CurrentIsPassword()
                .map(|flag| flag.as_bool())
                .unwrap_or(true)
            {
                return Some((None, Vec::new()));
            }
            let pattern = focused.GetCurrentPattern(UIA_TextPatternId).ok()?;
            use windows::core::Interface;
            let text_pattern: IUIAutomationTextPattern = Interface::cast(&pattern).ok()?;
            let ranges = text_pattern.GetSelection().ok()?;
            let count = ranges.Length().unwrap_or(0).min(8);
            let mut parts: Vec<String> = Vec::new();
            let mut rects: Vec<(i32, i32, i32, i32)> = Vec::new();
            for index in 0..count {
                let Ok(range) = ranges.GetElement(index) else { continue };
                if let Ok(bstr) = range.GetText(1_024) {
                    let text = String::from_utf16_lossy(&bstr);
                    let trimmed = text.trim();
                    if !trimmed.is_empty() {
                        parts.push(trimmed.to_string());
                    }
                }
                // GetBoundingRectangles → SAFEARRAY of doubles packed
                // [x, y, w, h] per rect (issue #75 upgrade B).
                if let Ok(array) = range.GetBoundingRectangles() {
                    // Guard is created before any early branch so the array is always freed.
                    let guard = SafeArrayGuard(array);
                    if !guard.0.is_null() {
                        let lbound = SafeArrayGetLBound(guard.0, 1).unwrap_or(0);
                        let ubound = SafeArrayGetUBound(guard.0, 1).unwrap_or(-1);
                        let len = (ubound - lbound + 1).max(0) as usize;
                        if len >= 4 {
                            let mut data = std::ptr::null_mut();
                            if SafeArrayAccessData(guard.0, &mut data).is_ok() {
                                let doubles = std::slice::from_raw_parts(data as *const f64, len);
                                for chunk in doubles.chunks_exact(4).take(16) {
                                    rects.push((
                                        chunk[0].round() as i32,
                                        chunk[1].round() as i32,
                                        chunk[2].round() as i32,
                                        chunk[3].round() as i32,
                                    ));
                                }
                                let _ = SafeArrayUnaccessData(guard.0);
                            }
                        }
                    }
                    // guard drops here → SafeArrayDestroy
                }
            }
            let text = if parts.is_empty() {
                None
            } else {
                Some(parts.join(" ").chars().take(1_024).collect())
            };
            Some((text, rects))
        })();
        result.unwrap_or((None, Vec::new()))
    }
}

#[cfg(windows)]
pub fn text_selection_async() -> TextSelectionState {
    win::text_selection_async()
}

#[cfg(not(windows))]
pub fn text_selection_async() -> TextSelectionState {
    TextSelectionState::default()
}

#[cfg(test)]
mod tests {
    use super::{breaker_backoff_ms, SelectionWorkerGate};
    use std::time::{Duration, Instant};

    #[test]
    fn worker_gate_caps_abandoned_workers_and_honours_the_breaker() {
        let t0 = Instant::now();
        let mut gate = SelectionWorkerGate::default();
        assert_eq!(gate.abandoned_count(), 0);
        assert!(gate.can_spawn(t0));

        // First abandoned worker: a replacement is allowed immediately.
        assert!(gate.on_abandon(t0, 1));
        assert_eq!(gate.abandoned_count(), 1);
        assert!(gate.can_spawn(t0));

        // The same worker is only counted once.
        assert!(gate.on_abandon(t0, 1));
        assert_eq!(gate.abandoned_count(), 1);

        // Second abandoned worker reaches the hard cap and trips the breaker.
        assert!(!gate.on_abandon(t0, 2));
        assert_eq!(gate.abandoned_count(), 2);
        assert!(!gate.can_spawn(t0));

        // After the 3s breaker window the cap still blocks a third spawn.
        assert!(!gate.can_spawn(t0 + Duration::from_secs(10)));

        // Only an abandoned thread actually exiting frees a slot; an unrelated
        // exit does not manipulate the count.
        gate.on_exit(99);
        assert_eq!(gate.abandoned_count(), 2);
        gate.on_exit(2);
        assert_eq!(gate.abandoned_count(), 1);
        assert!(!gate.can_spawn(t0));
        assert!(gate.can_spawn(t0 + Duration::from_secs(3)));
    }

    #[test]
    fn worker_gate_breaker_backoff_grows_with_repeated_abandon_episodes() {
        let t0 = Instant::now();
        let mut gate = SelectionWorkerGate::default();
        assert!(gate.on_abandon(t0, 1));
        assert!(!gate.on_abandon(t0, 2));
        gate.on_exit(2);
        // First trip: 3s window.
        assert!(!gate.can_spawn(t0 + Duration::from_millis(2_999)));
        assert!(gate.can_spawn(t0 + Duration::from_millis(3_000)));

        let t1 = t0 + Duration::from_millis(3_000);
        assert!(!gate.on_abandon(t1, 3));
        assert!(!gate.can_spawn(t1 + Duration::from_millis(5_999)));
        gate.on_exit(3);
        assert!(gate.can_spawn(t1 + Duration::from_millis(6_000)));

        let t2 = t1 + Duration::from_millis(6_000);
        assert!(!gate.on_abandon(t2, 4));
        assert!(!gate.can_spawn(t2 + Duration::from_millis(11_999)));
        gate.on_exit(4);
        assert!(gate.can_spawn(t2 + Duration::from_millis(12_000)));
    }

    #[test]
    fn breaker_backoff_sequence_is_bounded_exponential() {
        assert_eq!(breaker_backoff_ms(0), 3_000);
        assert_eq!(breaker_backoff_ms(1), 6_000);
        assert_eq!(breaker_backoff_ms(2), 12_000);
        assert_eq!(breaker_backoff_ms(3), 24_000);
        assert_eq!(breaker_backoff_ms(4), 48_000);
        assert_eq!(breaker_backoff_ms(5), 60_000);
        assert_eq!(breaker_backoff_ms(u32::MAX), 60_000);
    }

    #[test]
    fn success_resets_breaker_and_backoff_but_not_the_hard_cap() {
        let t0 = Instant::now();
        let mut gate = SelectionWorkerGate::default();
        assert!(gate.on_abandon(t0, 1));
        assert!(!gate.on_abandon(t0, 2));
        gate.on_exit(2);
        gate.on_success();
        // Breaker cleared early; only worker 1 is still abandoned.
        assert_eq!(gate.abandoned_count(), 1);
        assert!(gate.can_spawn(t0));

        // Backoff restarts from its base window for the new episode.
        assert!(!gate.on_abandon(t0, 3));
        assert_eq!(gate.abandoned_count(), 2);
        assert!(!gate.can_spawn(t0 + Duration::from_millis(2_999)));
        gate.on_exit(3);
        assert!(gate.can_spawn(t0 + Duration::from_millis(3_000)));
    }

    #[test]
    fn abandoned_worker_ids_are_idempotent() {
        let now = Instant::now();
        let mut gate = SelectionWorkerGate::default();
        assert!(gate.on_abandon(now, 7));
        assert!(gate.on_abandon(now, 7));
        assert_eq!(gate.abandoned_count(), 1);
        gate.on_exit(7);
        assert_eq!(gate.abandoned_count(), 0);
    }
}
