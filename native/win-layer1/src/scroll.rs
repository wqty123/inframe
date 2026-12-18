//! Host scroll-position probing shared by the overlay and IPC control plane.

#[cfg(windows)]
#[derive(Debug, Clone, Copy, Default)]
pub struct ScrollState {
    pub x_ratio: Option<f32>,
    pub y_ratio: Option<f32>,
    pub x_view_percent: f32,
    pub y_view_percent: f32,
}

#[cfg(windows)]
fn query_win32_scroll_state(hwnd_value: isize) -> Option<ScrollState> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetScrollInfo, SB_HORZ, SB_VERT, SCROLLINFO, SIF_ALL,
    };

    let hwnd = HWND(hwnd_value as *mut core::ffi::c_void);
    let query_axis = |bar: windows::Win32::UI::WindowsAndMessaging::SCROLLBAR_CONSTANTS| {
        let mut info = SCROLLINFO {
            cbSize: std::mem::size_of::<SCROLLINFO>() as u32,
            fMask: SIF_ALL,
            ..Default::default()
        };
        unsafe { GetScrollInfo(hwnd, bar, &mut info) }.ok()?;
        let content_range = info.nMax - info.nMin + 1;
        if content_range <= 1 || info.nPage == 0 || info.nPage as i32 >= content_range {
            return None;
        }
        let scrollable = (content_range - info.nPage as i32).max(1);
        let ratio = ((info.nPos - info.nMin) as f32 / scrollable as f32).clamp(0.0, 1.0);
        let view_percent = (info.nPage as f32 / content_range as f32 * 100.0).clamp(0.0, 100.0);
        Some((ratio, view_percent))
    };
    let x = query_axis(SB_HORZ);
    let y = query_axis(SB_VERT);
    if x.is_none() && y.is_none() {
        return None;
    }
    Some(ScrollState {
        x_ratio: x.map(|state| state.0),
        y_ratio: y.map(|state| state.0),
        x_view_percent: x.map(|state| state.1).unwrap_or(100.0),
        y_view_percent: y.map(|state| state.1).unwrap_or(100.0),
    })
}

#[cfg(windows)]
fn scroll_state_from_pattern(pattern: &uiautomation::patterns::UIScrollPattern) -> Option<ScrollState> {
    let vertically_scrollable = pattern.is_vertically_scrollable().unwrap_or(false);
    let horizontally_scrollable = pattern.is_horizontally_scrollable().unwrap_or(false);
    if !vertically_scrollable && !horizontally_scrollable {
        return None;
    }
    let ratio = |percent: f64| {
        (percent.is_finite() && percent >= 0.0).then_some((percent / 100.0) as f32)
    };
    let x_ratio = pattern.get_horizontal_scroll_percent().ok().and_then(ratio);
    let y_ratio = pattern.get_vertical_scroll_percent().ok().and_then(ratio);
    if x_ratio.is_none() && y_ratio.is_none() {
        return None;
    }
    Some(ScrollState {
        x_ratio,
        y_ratio,
        x_view_percent: pattern.get_horizontal_view_size().unwrap_or(100.0) as f32,
        y_view_percent: pattern.get_vertical_view_size().unwrap_or(100.0) as f32,
    })
}

#[cfg(windows)]
/// Fast path: the scrollable viewport of a document host almost always contains the host's
/// client-center point, so element-from-point plus a short ancestor walk finds it in
/// O(depth) cross-process calls instead of an O(tree) full-subtree scan. Dense hosts (a
/// browser or a WPF document with hundreds of realized elements) take seconds for the
/// subtree scan; this walk returns in milliseconds.
fn query_uia_scroll_state_by_point(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
) -> Option<ScrollState> {
    use uiautomation::patterns::UIScrollPattern;
    use uiautomation::types::{Handle as UiaHandle, Point};
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::UI::WindowsAndMessaging::GetClientRect;

    let hwnd = HWND(hwnd_value as *mut core::ffi::c_void);
    let mut rect = windows::Win32::Foundation::RECT::default();
    if unsafe { GetClientRect(hwnd, &mut rect) }.is_err() {
        return None;
    }
    let mut center = POINT {
        x: (rect.right - rect.left) / 2,
        y: (rect.bottom - rect.top) / 2,
    };
    if !unsafe { ClientToScreen(hwnd, &mut center) }.as_bool() {
        return None;
    }
    let host_element = automation
        .element_from_handle(UiaHandle::from(hwnd_value))
        .ok()?;
    let hit = automation
        .element_from_point(Point::new(center.x, center.y))
        .ok()?;
    // Walk upward from the hit element, stopping at the host boundary, testing each
    // ancestor for a genuinely scrollable pattern.
    let mut current = Some(hit);
    for _ in 0..14 {
        let element = current?;
        if let Ok(pattern) = element.get_pattern::<UIScrollPattern>() {
            if let Some(state) = scroll_state_from_pattern(&pattern) {
                return Some(state);
            }
        }
        let runtime_id_hit = element.get_runtime_id().unwrap_or_default();
        let runtime_id_host = host_element.get_runtime_id().unwrap_or_default();
        if !runtime_id_hit.is_empty() && runtime_id_hit == runtime_id_host {
            break;
        }
        // Parent walk via a raw tree walker restricted to the control view.
        let walker = automation.get_control_view_walker().ok();
        current = match walker {
            Some(walker) => walker.get_parent(&element).ok(),
            None => None,
        };
        if current.is_none() {
            break;
        }
    }
    None
}

#[cfg(windows)]
fn query_uia_scroll_state(hwnd_value: isize) -> Option<ScrollState> {
    use uiautomation::patterns::UIScrollPattern;
    use uiautomation::types::{Handle as UiaHandle, TreeScope, UIProperty};
    use uiautomation::UIAutomation;

    // Thread-local UIA reuse (issue #76): the persistent worker reuses one COM apartment
    // and automation instance across every probe instead of spinning up a fresh cross-
    // process marshaling layer 30 times a second.
    thread_local! {
        static UIA_INSTANCE: std::cell::RefCell<Option<UIAutomation>> = const { std::cell::RefCell::new(None) };
    }
    let automation = UIA_INSTANCE.with(|slot| {
        let mut slot = slot.borrow_mut();
        if slot.is_none() {
            *slot = UIAutomation::new().ok();
        }
        slot.clone()
    })?;
    if let Some(state) = query_uia_scroll_state_by_point(&automation, hwnd_value) {
        return Some(state);
    }
    let element = automation
        .element_from_handle(UiaHandle::from(hwnd_value))
        .ok()?;
    // Browser/PDF top-level HWNDs often do not expose ScrollPattern themselves; the
    // scrollable document is a descendant pane. There may also be several scrollable panes
    // (for example browser sidebars plus the main document), so select the largest genuinely
    // scrollable provider rather than merely the first element advertising pattern support.
    let mut candidates = Vec::new();
    if element.get_pattern::<UIScrollPattern>().is_ok() {
        candidates.push(element.clone());
    }
    let condition = automation
        .create_property_condition(UIProperty::IsScrollPatternAvailable, true.into(), None)
        .ok()?;
    if let Ok(mut descendants) = element.find_all(TreeScope::Subtree, &condition) {
        candidates.append(&mut descendants);
    }
    let mut best: Option<(i64, ScrollState)> = None;
    for candidate in candidates {
        let Ok(pattern) = candidate.get_pattern::<UIScrollPattern>() else {
            continue;
        };
        let vertically_scrollable = pattern.is_vertically_scrollable().unwrap_or(false);
        let horizontally_scrollable = pattern.is_horizontally_scrollable().unwrap_or(false);
        if !vertically_scrollable && !horizontally_scrollable {
            continue;
        }
        let ratio = |percent: f64| {
            (percent.is_finite() && percent >= 0.0).then_some((percent / 100.0) as f32)
        };
        let x_ratio = pattern.get_horizontal_scroll_percent().ok().and_then(ratio);
        let y_ratio = pattern.get_vertical_scroll_percent().ok().and_then(ratio);
        if x_ratio.is_none() && y_ratio.is_none() {
            continue;
        }
        let state = ScrollState {
            x_ratio,
            y_ratio,
            x_view_percent: pattern.get_horizontal_view_size().unwrap_or(100.0) as f32,
            y_view_percent: pattern.get_vertical_view_size().unwrap_or(100.0) as f32,
        };
        let area = candidate
            .get_bounding_rectangle()
            .map(|rect| i64::from(rect.get_width().max(0)) * i64::from(rect.get_height().max(0)))
            .unwrap_or(0);
        if best
            .as_ref()
            .map(|(best_area, _)| area > *best_area)
            .unwrap_or(true)
        {
            best = Some((area, state));
        }
    }
    let (_, state) = best?;
    Some(state)
}

/// Fast Win32 scrollbar probe first, then the richer UIA provider search as fallback.
/// Callers must treat this as potentially blocking and isolate it from realtime threads.
#[cfg(windows)]
pub fn query_scroll_state(hwnd_value: isize) -> Option<ScrollState> {
    query_win32_scroll_state(hwnd_value).or_else(|| query_uia_scroll_state(hwnd_value))
}

#[cfg(not(windows))]
pub fn query_scroll_state(_hwnd_value: isize) -> Option<()> {
    None
}

#[cfg(windows)]
use std::collections::{HashMap, HashSet};
#[cfg(windows)]
use std::sync::{Mutex, OnceLock};
#[cfg(windows)]
use std::time::Instant as StdInstant;

#[cfg(windows)]
#[derive(Default)]
pub(crate) struct ScrollCache {
    pub(crate) entries: HashMap<isize, (StdInstant, Option<ScrollState>)>,
    pub(crate) pending: HashSet<isize>,
    /// Watchdog timestamps for in-flight probes (issue #76): a wedged cross-process
    /// UIA call never completes, and without expiry the hwnd's scroll tracking would
    /// freeze for the daemon's whole lifetime. After 1s the probe is declared lost.
    pub(crate) pending_since: HashMap<isize, StdInstant>,
}

#[cfg(windows)]
pub(crate) static SCROLL_CACHE_STATIC: OnceLock<Mutex<ScrollCache>> = OnceLock::new();

#[cfg(windows)]
/// Non-blocking last-known scroll state. A missing/stale entry refreshes on a worker so
/// neither IPC nor overlay rendering ever waits on a cross-process UIA tree scan.
pub fn scroll_state_async(hwnd_value: isize) -> Option<ScrollState> {
    use std::time::{Duration, Instant};

    let cache = SCROLL_CACHE_STATIC.get_or_init(|| Mutex::new(ScrollCache::default()));
    let mut should_refresh = false;
    let cached = if let Ok(mut cache) = cache.lock() {
        let cached = cache.entries.get(&hwnd_value).copied();
        // 33ms staleness (issue #69 upgrade A, pragmatic increment): anchored ink must
        // track document scrolling within a frame or two at 30Hz capture. Probing is
        // already isolated on workers so the tighter window costs no realtime latency —
        // the full event-driven UIA subscription remains the follow-up for zero-lag.
        let stale = cached
            .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(33))
            .unwrap_or(true);
        // Self-healing watchdog: declare probes older than 1s lost so fresh workers can
        // spawn instead of the hwnd starving forever behind a wedged remote process.
        let wedged: Vec<isize> = cache
            .pending_since
            .iter()
            .filter(|(_, since)| since.elapsed() >= Duration::from_millis(1_000))
            .map(|(hwnd, _)| *hwnd)
            .collect();
        for hwnd in wedged {
            cache.pending.remove(&hwnd);
            cache.pending_since.remove(&hwnd);
        }
        if stale && cache.pending.insert(hwnd_value) {
            cache.pending_since.insert(hwnd_value, Instant::now());
            should_refresh = true;
        }
        cached.and_then(|(_, state)| state)
    } else {
        None
    };
    if should_refresh {
        // Persistent worker thread (issue #76): spawning a fresh OS thread plus a fresh
        // COM/UIA apartment per 33ms query produced a 30Hz creation/teardown storm for
        // as long as a PDF was foreground. One long-lived worker drains probe requests
        // from a channel and reuses its UIA instance across queries.
        scroll_worker().send(hwnd_value);
    }
    cached
}

/// Persistent scroll-probe worker (issue #76). The thread owns a single COM apartment
/// and UIA instance for its entire lifetime; probes serialize through one channel,
/// which is fine because the active foreground document rarely exceeds one tracked hwnd.
#[cfg(windows)]
fn scroll_worker() -> &'static std::sync::mpsc::Sender<isize> {
    use std::sync::mpsc;
    use std::sync::OnceLock;
    use std::time::Instant;
    static SENDER: OnceLock<mpsc::Sender<isize>> = OnceLock::new();
    SENDER.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<isize>();
        std::thread::spawn(move || {
            // STA for the lifetime of the worker: UIA cross-process marshaling requires it.
            unsafe {
                use windows::Win32::System::Com::{CoInitializeEx, COINIT_APARTMENTTHREADED};
                let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            }
            while let Ok(hwnd_value) = rx.recv() {
                // A panic inside the UIA probe must never kill the worker: the pending
                // entry would never clear, permanently poisoning this hwnd.
                let state = std::panic::catch_unwind(|| query_scroll_state(hwnd_value))
                    .unwrap_or_else(|_| {
                        eprintln!("[inframe-layer1] scroll probe worker panicked for hwnd {hwnd_value:#x}");
                        None
                    });
                // Write back into the shared cache through the same structure the reader uses.
                scroll_cache_writeback(hwnd_value, state);
            }
        });
        tx
    })
}

#[cfg(windows)]
fn scroll_cache_writeback(hwnd_value: isize, state: Option<ScrollState>) {
    if let Some(cache) = SCROLL_CACHE_STATIC.get() {
        if let Ok(mut cache) = cache.lock() {
            cache.entries.insert(hwnd_value, (StdInstant::now(), state));
            cache.pending.remove(&hwnd_value);
            cache.pending_since.remove(&hwnd_value);
        }
    }
}

