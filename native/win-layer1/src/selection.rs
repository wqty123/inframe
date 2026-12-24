//! Focused-text-selection probing for high-precision attention fallback.
//!
//! UIA selection queries are cross-process COM calls and may hang on unresponsive
//! applications, so they are isolated on a single resident COM MTA worker thread
//! (issues #103/#104) that owns the UIAutomation instance for its lifetime. The
//! realtime IPC path only reads the last completed snapshot; a 3s watchdog clears
//! `pending` and abandons/respawns a wedged worker so a hung far-end call can never
//! starve selection sensing forever (issue #127).

#[derive(Debug, Clone, Default)]
pub struct TextSelectionState {
    pub text: Option<String>,
    /// Screen-space bounding rectangles of the selection ranges (issue #75
    /// upgrade B): `(x, y, w, h)` per UIA text range — drives margin anchors
    /// directly instead of fuzzy-matching selected text against OCR word boxes.
    pub rects: Vec<(i32, i32, i32, i32)>,
    pub ts_ms: u64,
}

#[cfg(windows)]
mod win {
    use super::TextSelectionState;
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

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
    static WORKER: OnceLock<Mutex<Option<Sender<u64>>>> = OnceLock::new();

    fn cache() -> &'static Mutex<SelectionCache> {
        CACHE.get_or_init(|| Mutex::new(SelectionCache::default()))
    }

    fn worker_slot() -> &'static Mutex<Option<Sender<u64>>> {
        WORKER.get_or_init(|| Mutex::new(None))
    }

    fn store_result(generation: u64, text: Option<String>, rects: Vec<(i32, i32, i32, i32)>) {
        let state = TextSelectionState {
            text,
            rects,
            ts_ms: crate::input_preemption::now_ms(),
        };
        if let Ok(mut cache) = cache().lock() {
            // Generation guard (issue #79): only the latest query may write back.
            if cache.pending_gen == generation {
                cache.state = Some((Instant::now(), state));
                cache.pending = false;
                cache.pending_since = None;
            }
        }
    }

    /// Hands `generation` to the resident COM MTA worker, spawning it on first use.
    /// Returns false when the worker could not be started.
    fn dispatch(generation: u64) -> bool {
        let mut slot = match worker_slot().lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(tx) = slot.as_ref() {
            if tx.send(generation).is_ok() {
                return true;
            }
            // Receiver is gone (worker exited); fall through and respawn.
            *slot = None;
        }
        let (tx, rx) = mpsc::channel::<u64>();
        let spawned = std::thread::Builder::new()
            .name("inframe-selection-uia".into())
            .spawn(move || {
                // One COM apartment for the worker's whole lifetime (issues #103/#104).
                let initialized = unsafe {
                    windows::Win32::System::Com::CoInitializeEx(
                        None,
                        windows::Win32::System::Com::COINIT_MULTITHREADED,
                    )
                    .is_ok()
                };
                while let Ok(generation) = rx.recv() {
                    let (text, rects) = super::query_text_selection_now();
                    store_result(generation, text, rects);
                }
                if initialized {
                    unsafe { windows::Win32::System::Com::CoUninitialize(); }
                }
            });
        match spawned {
            Ok(_) => {
                let _ = tx.send(generation);
                *slot = Some(tx);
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
            if let Ok(mut slot) = worker_slot().lock() {
                *slot = None;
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
fn query_text_selection_now() -> (Option<String>, Vec<(i32, i32, i32, i32)>) {
    use windows::Win32::System::Com::{CoCreateInstance, SAFEARRAY, CLSCTX_ALL};
    use windows::Win32::System::Ole::{
        SafeArrayAccessData, SafeArrayDestroy, SafeArrayGetLBound, SafeArrayGetUBound,
        SafeArrayUnaccessData,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, UIA_TextPatternId,
    };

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
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL).ok()?;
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
