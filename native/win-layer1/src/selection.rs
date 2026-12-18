//! Focused-text-selection probing for high-precision attention fallback.
//!
//! UIA selection queries are cross-process COM calls and may hang on unresponsive
//! applications, so they are isolated on a tiny cached worker just like scroll/document
//! metadata. The realtime IPC path only reads the last completed snapshot.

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
fn query_text_selection_now() -> (Option<String>, Vec<(i32, i32, i32, i32)>) {
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_ALL,
        COINIT_MULTITHREADED,
    };
    use windows::Win32::System::Ole::{
        SafeArrayAccessData, SafeArrayGetLBound, SafeArrayGetUBound, SafeArrayUnaccessData,
    };
    use windows::Win32::UI::Accessibility::{
        CUIAutomation, IUIAutomation, IUIAutomationTextPattern, UIA_TextPatternId,
    };

    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let result = (|| -> Option<(Option<String>, Vec<(i32, i32, i32, i32)>)> {
            let automation: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_ALL).ok()?;
            let focused = automation.GetFocusedElement().ok()?;
            let pattern = focused.GetCurrentPattern(UIA_TextPatternId).ok()?;
            use windows::core::Interface;
            let text_pattern: IUIAutomationTextPattern =
                Interface::cast(&pattern).ok()?;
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
                    if !array.is_null() {
                        let lbound = SafeArrayGetLBound(array, 1).unwrap_or(0);
                        let ubound = SafeArrayGetUBound(array, 1).unwrap_or(-1);
                        let len = (ubound - lbound + 1).max(0) as usize;
                        if len >= 4 {
                            let mut data = std::ptr::null_mut();
                            if SafeArrayAccessData(array, &mut data).is_ok() {
                                let doubles = std::slice::from_raw_parts(data as *const f64, len);
                                for chunk in doubles.chunks_exact(4).take(16) {
                                    rects.push((
                                        chunk[0].round() as i32,
                                        chunk[1].round() as i32,
                                        chunk[2].round() as i32,
                                        chunk[3].round() as i32,
                                    ));
                                }
                                let _ = SafeArrayUnaccessData(array);
                            }
                        }
                    }
                }
            }
            let text = if parts.is_empty() {
                None
            } else {
                Some(parts.join(" ").chars().take(1_024).collect())
            };
            Some((text, rects))
        })();
        CoUninitialize();
        result.unwrap_or((None, Vec::new()))
    }
}

#[cfg(windows)]
pub fn text_selection_async() -> TextSelectionState {
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct SelectionCache {
        state: Option<(Instant, TextSelectionState)>,
        pending: bool,
        /// Watchdog for hung cross-process UIA calls (issue #75): a wedged PDF reader or
        /// busy Electron main thread can suspend `get_selection()` indefinitely, and
        /// without a timeout `pending` would stay true for the daemon's whole lifetime,
        /// permanently killing selection sensing. After 3s the query is declared lost —
        /// the leaked thread finishes whenever the far end responds, harmlessly.
        pending_since: Option<Instant>,
        /// Monotonic generation counter (issue #79): a wedged thread that wakes after
        /// the watchdog fired must never overwrite fresher state nor clear the pending
        /// flag of its replacement query.
        pending_gen: u64,
    }

    static CACHE: OnceLock<Mutex<SelectionCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(SelectionCache::default()));
    let mut should_refresh = false;
    let mut should_refresh_gen = 0_u64;
    let cached = if let Ok(mut cache) = cache.lock() {
        let stale = cache
            .state
            .as_ref()
            .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(300))
            .unwrap_or(true);
        // Self-healing watchdog: a pending query older than 3s is presumed wedged in the
        // remote process; clear the flag so fresh queries can spawn instead of starving
        // selection sensing forever.
        if cache.pending
            && cache
                .pending_since
                .is_some_and(|since| since.elapsed() >= Duration::from_millis(3_000))
        {
            cache.pending = false;
            cache.pending_since = None;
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
    if should_refresh {
        let my_gen = should_refresh_gen;
        std::thread::spawn(move || {
            let (text, rects) = query_text_selection_now();
            let state = TextSelectionState {
                text,
                rects,
                ts_ms: crate::input_preemption::now_ms(),
            };
            if let Some(cache) = CACHE.get() {
                if let Ok(mut cache) = cache.lock() {
                    // Generation guard (issue #79): only the latest query may write back.
                    // A stale thread resuming after the watchdog fired would otherwise
                    // clobber fresher state and break the replacement query's reentrancy
                    // protection.
                    if cache.pending_gen == my_gen {
                        cache.state = Some((Instant::now(), state));
                        cache.pending = false;
                        cache.pending_since = None;
                    }
                }
            }
        });
    }
    cached.unwrap_or_default()
}

#[cfg(not(windows))]
pub fn text_selection_async() -> TextSelectionState {
    TextSelectionState::default()
}
