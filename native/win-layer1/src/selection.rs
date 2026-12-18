//! Focused-text-selection probing for high-precision attention fallback.
//!
//! UIA selection queries are cross-process COM calls and may hang on unresponsive
//! applications, so they are isolated on a tiny cached worker just like scroll/document
//! metadata. The realtime IPC path only reads the last completed snapshot.

#[derive(Debug, Clone, Default)]
pub struct TextSelectionState {
    pub text: Option<String>,
    pub ts_ms: u64,
}

#[cfg(windows)]
fn query_text_selection_now() -> Option<String> {
    use uiautomation::patterns::UITextPattern;
    use uiautomation::UIAutomation;

    let automation = UIAutomation::new().ok()?;
    let focused = automation.get_focused_element().ok()?;
    let pattern = focused.get_pattern::<UITextPattern>().ok()?;
    let ranges = pattern.get_selection().ok()?;
    let mut parts = Vec::new();
    for range in ranges.into_iter().take(8) {
        if let Ok(text) = range.get_text(1_024) {
            let trimmed = text.trim();
            if !trimmed.is_empty() {
                parts.push(trimmed.to_string());
            }
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join(" ").chars().take(1_024).collect())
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
            let state = TextSelectionState {
                text: query_text_selection_now(),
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
