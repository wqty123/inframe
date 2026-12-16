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
    }

    static CACHE: OnceLock<Mutex<SelectionCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(SelectionCache::default()));
    let mut should_refresh = false;
    let cached = if let Ok(mut cache) = cache.lock() {
        let stale = cache
            .state
            .as_ref()
            .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(300))
            .unwrap_or(true);
        if stale && !cache.pending {
            cache.pending = true;
            should_refresh = true;
        }
        cache.state.as_ref().map(|(_, state)| state.clone())
    } else {
        None
    };
    if should_refresh {
        std::thread::spawn(move || {
            let state = TextSelectionState {
                text: query_text_selection_now(),
                ts_ms: crate::input_preemption::now_ms(),
            };
            if let Some(cache) = CACHE.get() {
                if let Ok(mut cache) = cache.lock() {
                    cache.state = Some((Instant::now(), state));
                    cache.pending = false;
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
