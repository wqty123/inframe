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

use std::sync::{Arc, OnceLock};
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

/// Shared empty snapshot returned before the first worker result exists. Reusing
/// it keeps the hot read path allocation-free until there is a real result.
fn empty_selection_snapshot() -> Arc<TextSelectionState> {
    static EMPTY: OnceLock<Arc<TextSelectionState>> = OnceLock::new();
    Arc::clone(EMPTY.get_or_init(|| Arc::new(TextSelectionState::default())))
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
    use super::{empty_selection_snapshot, SelectionWorkerGate, TextSelectionState};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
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
        /// Immutable snapshot shared by hot-path readers. Publishing a result
        /// allocates the `Arc` once; reads clone only the pointer (no text/rect
        /// deep copy while the cache mutex is held).
        state: Option<(Instant, Arc<TextSelectionState>)>,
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

    impl SelectionCache {
        /// Cheap reader handle to the last completed selection snapshot.
        fn snapshot(&self) -> Option<Arc<TextSelectionState>> {
            self.state.as_ref().map(|(_, state)| Arc::clone(state))
        }

        /// Publish a worker result when it is still the newest generation.
        /// Returns false for a stale generation so it can neither overwrite
        /// fresher state nor clear the pending flag of its replacement query.
        fn accept_result(
            &mut self,
            generation: u64,
            state: TextSelectionState,
            completed_at: Instant,
        ) -> bool {
            if self.pending_gen != generation {
                return false;
            }
            self.state = Some((completed_at, Arc::new(state)));
            self.pending = false;
            self.pending_since = None;
            true
        }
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
        let accepted = match cache().lock() {
            // Generation guard (issue #79): only the latest query may write back.
            Ok(mut cache) => cache.accept_result(generation, state, Instant::now()),
            Err(_) => false,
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

    pub fn text_selection_async_shared() -> Arc<TextSelectionState> {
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
            cache.snapshot()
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
        cached.unwrap_or_else(empty_selection_snapshot)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn sample(text: &str) -> TextSelectionState {
            TextSelectionState {
                text: Some(text.to_string()),
                rects: vec![(10, 20, 30, 40), (50, 60, 70, 80)],
                ts_ms: 1_234,
            }
        }

        #[test]
        fn published_snapshots_are_shared_and_generation_guarded() {
            let t0 = Instant::now();
            let mut cache = SelectionCache::default();
            cache.pending = true;
            cache.pending_since = Some(t0);
            cache.pending_gen = 7;
            assert!(cache.snapshot().is_none());

            assert!(cache.accept_result(7, sample("hello"), t0));
            assert!(!cache.pending);
            assert!(cache.pending_since.is_none());

            // Repeated reads share one immutable Arc: no allocation, no text or
            // rectangle-vector deep copy, even before the cache mutex is released.
            let a = cache.snapshot().expect("snapshot after publish");
            let b = cache.snapshot().expect("second snapshot");
            assert!(Arc::ptr_eq(&a, &b));
            assert_eq!(Arc::strong_count(&a), 3);
            assert_eq!(a.text.as_deref(), Some("hello"));
            assert_eq!(a.rects.len(), 2);
            assert_eq!(a.ts_ms, 1_234);

            // A late worker from an older generation must not replace fresher
            // state nor clear the pending flag of the replacement query.
            cache.pending = true;
            cache.pending_since = Some(t0);
            cache.pending_gen = 8;
            assert!(!cache.accept_result(7, sample("stale"), t0));
            assert!(cache.pending);
            assert!(cache.pending_since.is_some());
            assert!(Arc::ptr_eq(&cache.snapshot().unwrap(), &a));
            assert_eq!(cache.snapshot().unwrap().text.as_deref(), Some("hello"));

            assert!(cache.accept_result(8, sample("fresh"), t0));
            let fresh = cache.snapshot().unwrap();
            assert!(!Arc::ptr_eq(&a, &fresh));
            assert_eq!(fresh.text.as_deref(), Some("fresh"));
            assert_eq!(Arc::strong_count(&fresh), 2);
        }

        #[test]
        fn shared_snapshot_clone_is_pointer_cheap_and_owned_reader_keeps_contract() {
            let shared = Arc::new(sample("shared text"));
            let pointer_clone = Arc::clone(&shared);
            assert_eq!(Arc::strong_count(&shared), 2);
            assert!(Arc::ptr_eq(&shared, &pointer_clone));

            // This is what the compatibility `text_selection_async` boundary
            // does after the cache lock is released.
            let owned = pointer_clone.as_ref().clone();
            assert_eq!(owned.text.as_deref(), Some("shared text"));
            assert_eq!(owned.rects, shared.rects);
            assert_eq!(owned.ts_ms, shared.ts_ms);
            assert_eq!(Arc::strong_count(&shared), 2);
            drop(owned);
            assert_eq!(Arc::strong_count(&shared), 2);
        }
    }
}

/// Joins non-empty range texts with a single space and caps the result at 1024
/// Unicode scalar values. When the joined text already fits, reuse its buffer
/// instead of allocating a second copy through `chars().take().collect()`.
#[cfg(windows)]
fn join_selection_text(parts: &[String]) -> Option<String> {
    if parts.is_empty() {
        return None;
    }
    let joined = parts.join(" ");
    if joined.len() <= 1_024 {
        Some(joined)
    } else {
        Some(joined.chars().take(1_024).collect())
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
            let text = join_selection_text(&parts);
            Some((text, rects))
        })();
        result.unwrap_or((None, Vec::new()))
    }
}

#[cfg(windows)]
pub fn text_selection_async_shared() -> Arc<TextSelectionState> {
    win::text_selection_async_shared()
}

#[cfg(not(windows))]
pub fn text_selection_async_shared() -> Arc<TextSelectionState> {
    empty_selection_snapshot()
}

/// Realtime-observe read path. Returns the cached selection snapshot and, once
/// every 300ms, hands a fresh generation to the resident COM worker.
///
/// The worker's last result is stored behind an `Arc`; this compatibility API
/// clones the immutable payload **after** releasing the cache lock, so a slow
/// allocation can no longer block the worker's write-back. Callers that only
/// need to read the snapshot can use [`text_selection_async_shared`] to clone
/// the pointer instead of the selected text and rectangle vector.
pub fn text_selection_async() -> TextSelectionState {
    text_selection_async_shared().as_ref().clone()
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

    #[cfg(windows)]
    #[test]
    fn join_selection_text_preserves_the_1024_char_cap() {
        use super::join_selection_text;

        assert_eq!(join_selection_text(&[]), None);
        assert_eq!(
            join_selection_text(&["a".to_string(), "b".to_string()]).as_deref(),
            Some("a b")
        );

        let exact = "x".repeat(1_024);
        assert_eq!(join_selection_text(std::slice::from_ref(&exact)), Some(exact.clone()));
        let too_long = "y".repeat(1_025);
        assert_eq!(
            join_selection_text(std::slice::from_ref(&too_long))
                .unwrap()
                .chars()
                .count(),
            1_024
        );
        // Multi-byte text whose byte length exceeds 1024 but char count does not
        // must be kept whole, exactly like the previous chars().take(1024) path.
        let cjk = "选".repeat(700);
        assert_eq!(join_selection_text(std::slice::from_ref(&cjk)), Some(cjk.clone()));

        for sample in [
            vec!["ab".to_string(), "cd".to_string()],
            vec!["z".repeat(600), "q".repeat(600)],
        ] {
            let expected: String = sample.join(" ").chars().take(1_024).collect();
            assert_eq!(join_selection_text(&sample), Some(expected));
        }
    }
}
