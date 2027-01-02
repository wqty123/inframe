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
    scroll_state_from_values(
        vertically_scrollable,
        horizontally_scrollable,
        pattern.get_horizontal_scroll_percent().ok(),
        pattern.get_vertical_scroll_percent().ok(),
        pattern.get_horizontal_view_size().ok(),
        pattern.get_vertical_view_size().ok(),
    )
}

/// Pure state assembly shared by the live-pattern and cached-pattern readers so the
/// point fast path, the cached fallback scan and the subscription path all interpret
/// the same UIA numbers identically (issue #135 proposal 10).
#[cfg(windows)]
fn scroll_state_from_values(
    vertically_scrollable: bool,
    horizontally_scrollable: bool,
    horizontal_percent: Option<f64>,
    vertical_percent: Option<f64>,
    horizontal_view_size: Option<f64>,
    vertical_view_size: Option<f64>,
) -> Option<ScrollState> {
    if !vertically_scrollable && !horizontally_scrollable {
        return None;
    }
    let ratio = |percent: f64| {
        (percent.is_finite() && percent >= 0.0).then_some((percent / 100.0) as f32)
    };
    let x_ratio = horizontal_percent.and_then(ratio);
    let y_ratio = vertical_percent.and_then(ratio);
    if x_ratio.is_none() && y_ratio.is_none() {
        return None;
    }
    Some(ScrollState {
        x_ratio,
        y_ratio,
        x_view_percent: horizontal_view_size.unwrap_or(100.0) as f32,
        y_view_percent: vertical_view_size.unwrap_or(100.0) as f32,
    })
}

/// Cached-pattern variant: every getter here reads from the batched snapshot built
/// by `FindAllBuildCache`, never from a live cross-process property call.
#[cfg(windows)]
fn scroll_state_from_cached_pattern(
    pattern: &uiautomation::patterns::UIScrollPattern,
) -> Option<ScrollState> {
    let vertically_scrollable = pattern.is_cached_vertically_scrollable().unwrap_or(false);
    let horizontally_scrollable = pattern.is_cached_horizontally_scrollable().unwrap_or(false);
    if !vertically_scrollable && !horizontally_scrollable {
        return None;
    }
    scroll_state_from_values(
        vertically_scrollable,
        horizontally_scrollable,
        pattern.get_cached_horizontal_scroll_percent().ok(),
        pattern.get_cached_vertical_scroll_percent().ok(),
        pattern.get_cached_horizontal_view_size().ok(),
        pattern.get_cached_vertical_view_size().ok(),
    )
}

/// Maximum control-view ancestor steps walked from the element under the host client
/// center up to the host element (issue #95 occlusion boundary walk).
#[cfg(windows)]
const SCROLL_ANCESTOR_LIMIT: usize = 14;

/// Maximum depth and node budget for the scrollable-descendant fallback walk.
/// The upward point walk remains the primary path; this fallback only runs when it
/// yields no usable scroll element and must never scan an entire dense UIA tree.
const SCROLL_DESCENDANT_MAX_DEPTH: usize = 8;
const SCROLL_DESCENDANT_MAX_NODES: usize = 128;

/// Pick the nearest scrollable element in the point-derived host chain (primary path).
#[cfg(windows)]
fn first_scrollable_chain_index(flags: &[bool]) -> Option<usize> {
    flags.iter().position(|flag| *flag)
}

/// Rank a scrollable descendant candidate. Document control types win over other
/// controls; within the same class prefer a larger non-empty bounding rectangle and
/// then a shallower node. Zero-size, non-scrollable, foreign-process and over-depth
/// candidates are never eligible.
fn scroll_descendant_rank(
    is_document: bool,
    has_scroll_pattern: bool,
    width: i32,
    height: i32,
    same_process: bool,
    depth: usize,
) -> Option<(u8, u64, usize)> {
    if !has_scroll_pattern || width <= 0 || height <= 0 || !same_process || depth == 0 || depth > SCROLL_DESCENDANT_MAX_DEPTH {
        return None;
    }
    Some((
        u8::from(is_document),
        (width.max(0) as u64) * (height.max(0) as u64),
        usize::MAX.saturating_sub(depth),
    ))
}

/// Depth-first, pre-order descendant walk with hard depth and node-count caps.
/// The caller supplies the real UIA first-child / next-sibling operations so the
/// traversal policy itself stays testable without a live UIA host.
fn traverse_scroll_descendants_bounded<T>(
    root: &T,
    mut first_child: impl FnMut(&T) -> Option<T>,
    mut next_sibling: impl FnMut(&T) -> Option<T>,
    max_depth: usize,
    max_nodes: usize,
    mut visit: impl FnMut(&T, usize),
) {
    if max_depth == 0 || max_nodes == 0 {
        return;
    }
    let Some(first) = first_child(root) else { return; };
    let mut stack: Vec<(T, usize)> = vec![(first, 1)];
    let mut visited = 0usize;
    while let Some((node, depth)) = stack.pop() {
        if visited >= max_nodes {
            break;
        }
        visited += 1;
        visit(&node, depth);
        // Push the sibling before the child so depth-first pre-order visits the
        // child subtree first. Both operations are bounded by the two caps above.
        if let Some(sibling) = next_sibling(&node) {
            stack.push((sibling, depth));
        }
        if depth < max_depth {
            if let Some(child) = first_child(&node) {
                stack.push((child, depth + 1));
            }
        }
    }
}

/// Both the automation runtime id AND the owning process must match the target hwnd
/// (issue #95). A covering window can share a UIA provider shape or expose a stale
/// runtime id; a PID mismatch must never contribute a foreign scrollbar reading to
/// the occluded host.
#[cfg(windows)]
fn scroll_host_runtime_matches(
    host_process_id: u32,
    host_runtime_id: &[i32],
    process_id: u32,
    runtime_id: &[i32],
) -> bool {
    host_process_id != 0
        && process_id == host_process_id
        && !host_runtime_id.is_empty()
        && runtime_id == host_runtime_id
}

/// Hit-test the host client-center point and walk at most `SCROLL_ANCESTOR_LIMIT`
/// control-view ancestors. Returns the chain (hit first) only when an ancestor is
/// proven to be the host element; otherwise the hit belongs to a covering window and
/// must not be trusted (issue #95). Shared by the point probe and the subscription
/// discovery so both apply the same boundary validation (issue #135 proposal 10).
#[cfg(windows)]
fn host_scroll_ancestor_chain(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
    host: &uiautomation::UIElement,
) -> Option<Vec<uiautomation::UIElement>> {
    use uiautomation::types::Point;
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
    let hit = automation
        .element_from_point(Point::new(center.x, center.y))
        .ok()?;
    let host_runtime_id = host.get_runtime_id().unwrap_or_default();
    let host_process_id = host.get_process_id().unwrap_or(0);
    let walker = automation.get_control_view_walker().ok();
    let mut chain: Vec<uiautomation::UIElement> = Vec::with_capacity(SCROLL_ANCESTOR_LIMIT);
    let mut current = Some(hit);
    while chain.len() < SCROLL_ANCESTOR_LIMIT {
        let Some(element) = current else { break };
        let runtime_id = element.get_runtime_id().unwrap_or_default();
        let process_id = element.get_process_id().unwrap_or(0);
        let is_host = scroll_host_runtime_matches(
            host_process_id,
            &host_runtime_id,
            process_id,
            &runtime_id,
        );
        chain.push(element);
        if is_host {
            return Some(chain);
        }
        current = match &walker {
            Some(walker) => walker.get_parent(chain.last()?).ok(),
            None => None,
        };
    }
    None
}

/// Fast path: the scrollable viewport of a document host almost always contains the host's
/// client-center point, so element-from-point plus a short ancestor walk finds it in
/// O(depth) cross-process calls instead of an O(tree) full-subtree scan. Dense hosts (a
/// browser or a WPF document with hundreds of realized elements) take seconds for the
/// subtree scan; this walk returns in milliseconds.
#[cfg(windows)]
fn query_uia_scroll_state_by_point(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
) -> Option<ScrollState> {
    use uiautomation::patterns::UIScrollPattern;
    use uiautomation::types::Handle as UiaHandle;

    let host_element = automation
        .element_from_handle(UiaHandle::from(hwnd_value))
        .ok()?;
    // Occlusion-safe hit validation (issue #95): when another window covers the host
    // center, element_from_point returns the COVERING window's tree — eagerly accepting
    // its scroll pattern would misattribute a foreign scrollbar to the occluded host.
    // The shared helper walks the chain and only yields it when the host boundary is
    // proven, so patterns on foreign elements are never trusted.
    let chain = host_scroll_ancestor_chain(automation, hwnd_value, &host_element)?;
    for element in &chain {
        if let Ok(pattern) = element.get_pattern::<UIScrollPattern>() {
            if let Some(state) = scroll_state_from_pattern(&pattern) {
                return Some(state);
            }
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
    let host_process_id = element.get_process_id().unwrap_or(0);
    // Browser/PDF top-level HWNDs often do not expose ScrollPattern themselves; the
    // scrollable document is a descendant pane. There may also be several scrollable panes
    // (for example browser sidebars plus the main document), so select the largest genuinely
    // scrollable provider rather than merely the first element advertising pattern support.
    // One batched cache request replaces the per-candidate property/pattern RPC storm
    // (issue #135 proposal 10): ProcessId, BoundingRectangle and the ScrollPattern plus
    // its scroll-percent/view-size/scrollable fields all arrive with each element.
    let cache_request = scroll_cache_request(&automation)?;
    let mut candidates = Vec::new();
    if let Ok(cached_host) = element.build_updated_cache(&cache_request) {
        if cached_host.get_cached_pattern::<UIScrollPattern>().is_ok() {
            candidates.push(cached_host);
        }
    }
    let condition = automation
        .create_property_condition(UIProperty::IsScrollPatternAvailable, true.into(), None)
        .ok()?;
    if let Ok(mut descendants) =
        element.find_all_build_cache(TreeScope::Subtree, &condition, &cache_request)
    {
        candidates.append(&mut descendants);
    }
    let mut best: Option<(i64, ScrollState)> = None;
    for candidate in candidates {
        // Descendants discovered through the host element should stay in the host
        // process; a cross-process child (embedded browser/provider) is not the
        // occluded host's own scrollbar (issue #95). All reads below are cache-only.
        if host_process_id != 0
            && candidate.get_cached_process_id().unwrap_or(0) as u32 != host_process_id
        {
            continue;
        }
        let Ok(pattern) = candidate.get_cached_pattern::<UIScrollPattern>() else {
            continue;
        };
        let Some(state) = scroll_state_from_cached_pattern(&pattern) else {
            continue;
        };
        let area = candidate
            .get_cached_bounding_rectangle()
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

/// Cache request shared by the fallback subtree scan (issue #135 proposal 10).
#[cfg(windows)]
fn scroll_cache_request(
    automation: &uiautomation::UIAutomation,
) -> Option<uiautomation::core::UICacheRequest> {
    use uiautomation::patterns::UIPatternType;
    use uiautomation::types::UIProperty;

    let request = automation.create_cache_request().ok()?;
    for property in [
        UIProperty::ProcessId,
        UIProperty::ControlType,
        UIProperty::BoundingRectangle,
        UIProperty::ScrollHorizontalScrollPercent,
        UIProperty::ScrollVerticalScrollPercent,
        UIProperty::ScrollHorizontalViewSize,
        UIProperty::ScrollVerticalViewSize,
        UIProperty::ScrollHorizontallyScrollable,
        UIProperty::ScrollVerticallyScrollable,
    ] {
        request.add_property(property).ok()?;
    }
    request.add_pattern(UIPatternType::Scroll).ok()?;
    Some(request)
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
    /// Consecutive probes that found no scrollable surface, per hwnd. Drives the
    /// exponential backoff so non-scrollable windows do not burn a UIA tree scan
    /// every 33ms (issue #95).
    pub(crate) no_scroll_streak: HashMap<isize, u32>,
}

/// Exponential backoff for windows with no observed scroll surface (issue #95):
/// 33ms * 2^streak, capped at 2s (the subscribed keep-alive cadence).
#[cfg(windows)]
fn no_scroll_backoff_ms(streak: u32) -> u64 {
    let shift = streak.min(6);
    (33_u64.saturating_mul(1_u64 << shift)).min(2_000)
}

/// Upper bound for per-hwnd records kept by the scroll cache. The dead-window sweep
/// already prunes closed hosts, but this hard cap also bounds a burst of distinct
/// hwnds (including transient or invalid handles) arriving within one sweep interval.
#[cfg(windows)]
const SCROLL_CACHE_MAX_ENTRIES: usize = 256;

/// Enforce `SCROLL_CACHE_MAX_ENTRIES` on every per-hwnd scroll map, evicting the
/// oldest cache entries first and keeping their companion records in lock-step.
#[cfg(windows)]
fn enforce_scroll_cache_bounds(cache: &mut ScrollCache) {
    if cache.entries.len() > SCROLL_CACHE_MAX_ENTRIES {
        let mut ages: Vec<(StdInstant, isize)> = cache
            .entries
            .iter()
            .map(|(hwnd, (ts, _))| (*ts, *hwnd))
            .collect();
        ages.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let excess = cache.entries.len() - SCROLL_CACHE_MAX_ENTRIES;
        for (_, hwnd) in ages.into_iter().take(excess) {
            cache.entries.remove(&hwnd);
            cache.no_scroll_streak.remove(&hwnd);
            cache.pending.remove(&hwnd);
            cache.pending_since.remove(&hwnd);
        }
    }
    if cache.pending_since.len() > SCROLL_CACHE_MAX_ENTRIES {
        let mut ages: Vec<(StdInstant, isize)> = cache
            .pending_since
            .iter()
            .map(|(hwnd, ts)| (*ts, *hwnd))
            .collect();
        ages.sort_unstable_by(|a, b| a.0.cmp(&b.0));
        let excess = cache.pending_since.len() - SCROLL_CACHE_MAX_ENTRIES;
        for (_, hwnd) in ages.into_iter().take(excess) {
            cache.pending.remove(&hwnd);
            cache.pending_since.remove(&hwnd);
        }
    }
    if cache.pending.len() != cache.pending_since.len() {
        let pending_since = &cache.pending_since;
        cache.pending.retain(|hwnd| pending_since.contains_key(hwnd));
    }
    if cache.no_scroll_streak.len() > cache.entries.len() {
        let entries = &cache.entries;
        cache
            .no_scroll_streak
            .retain(|hwnd, _| entries.contains_key(hwnd));
    }
}

#[cfg(windows)]
pub(crate) static SCROLL_CACHE_STATIC: OnceLock<Mutex<ScrollCache>> = OnceLock::new();

/// Throttle for dropping dead hwnds from the live-subscription set. Kept off the
/// scroll-cache lock: `scroll_state_async` runs at IPC/overlay cadence, while the
/// Win32 `IsWindow` sweep only needs to run occasionally (issue #135 proposal 10).
#[cfg(windows)]
const SUBSCRIBED_SWEEP_INTERVAL: std::time::Duration = std::time::Duration::from_secs(5);

#[cfg(windows)]
static SCROLL_SUBSCRIBED_SWEEP_LAST: OnceLock<Mutex<Option<StdInstant>>> = OnceLock::new();

/// True when the dead-subscription sweep is due at `now`. Pure clock logic so the
/// throttle can be unit-tested without touching Win32 state.
#[cfg(windows)]
fn subscribed_sweep_due(last_sweep: Option<StdInstant>, now: StdInstant) -> bool {
    match last_sweep {
        Some(last) => now.saturating_duration_since(last) >= SUBSCRIBED_SWEEP_INTERVAL,
        None => true,
    }
}

/// True while `hwnd` still names a live window. IsWindow is a cheap read-only probe
/// and does not send a message, so it is safe to call from the throttled sweep.
#[cfg(windows)]
fn scroll_hwnd_alive(hwnd_value: isize) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;
    unsafe { IsWindow(Some(HWND(hwnd_value as *mut core::ffi::c_void))).as_bool() }
}

/// Drop every per-hwnd record belonging to a dead window. Pure bookkeeping so the
/// cleanup rules are unit-testable without touching Win32 state.
#[cfg(windows)]
fn prune_dead_scroll_cache(cache: &mut ScrollCache, dead: &HashSet<isize>) {
    if dead.is_empty() {
        return;
    }
    cache.entries.retain(|hwnd, _| !dead.contains(hwnd));
    cache.pending.retain(|hwnd| !dead.contains(hwnd));
    cache.pending_since.retain(|hwnd, _| !dead.contains(hwnd));
    cache.no_scroll_streak.retain(|hwnd, _| !dead.contains(hwnd));
}

/// Drop hwnds whose window has gone away from every scroll bookkeeping map: cache
/// entries, in-flight probes, no-scroll backoff streaks, the subscription dedupe map
/// and the live-subscription set. Called at most once per `SUBSCRIBED_SWEEP_INTERVAL`
/// before the scroll-cache lock, so the hot path never runs `IsWindow` per call while
/// holding the cache lock. Previously only the active set was swept, leaving cache
/// entries (and their pending/streak records) for closed windows forever.
#[cfg(windows)]
fn sweep_dead_scroll_subscriptions() {
    let last_sweep = SCROLL_SUBSCRIBED_SWEEP_LAST.get_or_init(|| Mutex::new(None));
    let now = StdInstant::now();
    match last_sweep.lock() {
        Ok(mut last) => {
            if !subscribed_sweep_due(*last, now) {
                return;
            }
            *last = Some(now);
        }
        Err(_) => return,
    }
    // Snapshot candidate hwnds without holding any lock across the Win32 calls.
    let mut candidates: Vec<isize> = Vec::new();
    if let Some(cache) = SCROLL_CACHE_STATIC.get() {
        if let Ok(cache) = cache.lock() {
            candidates.extend(cache.entries.keys().copied());
            candidates.extend(cache.pending.iter().copied());
            candidates.extend(cache.pending_since.keys().copied());
            candidates.extend(cache.no_scroll_streak.keys().copied());
        }
    }
    if let Some(active) = SCROLL_SUBSCRIBED_ACTIVE.get() {
        if let Ok(active) = active.lock() {
            candidates.extend(active.iter().copied());
        }
    }
    if let Some(subscriptions) = SCROLL_SUBSCRIPTIONS.get() {
        if let Ok(seen) = subscriptions.lock() {
            candidates.extend(seen.keys().copied());
        }
    }
    candidates.sort_unstable();
    candidates.dedup();
    let dead: HashSet<isize> = candidates
        .into_iter()
        .filter(|hwnd| !scroll_hwnd_alive(*hwnd))
        .collect();
    if dead.is_empty() {
        return;
    }
    if let Some(cache) = SCROLL_CACHE_STATIC.get() {
        if let Ok(mut cache) = cache.lock() {
            prune_dead_scroll_cache(&mut cache, &dead);
        }
    }
    if let Some(active) = SCROLL_SUBSCRIBED_ACTIVE.get() {
        if let Ok(mut active) = active.lock() {
            active.retain(|hwnd| !dead.contains(hwnd));
        }
    }
    if let Some(subscriptions) = SCROLL_SUBSCRIPTIONS.get() {
        if let Ok(mut seen) = subscriptions.lock() {
            seen.retain(|hwnd, _| !dead.contains(hwnd));
        }
    }
}

#[cfg(windows)]
/// Non-blocking last-known scroll state. A missing/stale entry refreshes on a worker so
/// neither IPC nor overlay rendering ever waits on a cross-process UIA tree scan.
pub fn scroll_state_async(hwnd_value: isize) -> Option<ScrollState> {
    use std::time::{Duration, Instant};

    let cache = SCROLL_CACHE_STATIC.get_or_init(|| Mutex::new(ScrollCache::default()));
    // Issue #135 proposal 10: the dead-window sweep is throttled and runs before the
    // scroll-cache lock, never inside it.
    sweep_dead_scroll_subscriptions();
    let mut should_refresh = false;
    let cached = if let Ok(mut cache) = cache.lock() {
        let cached = cache.entries.get(&hwnd_value).copied();
        // 33ms staleness (issue #69 upgrade A, pragmatic increment): anchored ink must
        // track document scrolling within a frame or two at 30Hz capture. Probing is
        // already isolated on workers so the tighter window costs no realtime latency —
        // the full event-driven UIA subscription remains the follow-up for zero-lag.
        // issue #83: hosts with a live event subscription get their state from
        // UIA callbacks — the probe becomes a slow keep-alive (2s) instead of the
        // 33ms hot path, so a scrolling document doesn't cost a UIA tree scan
        // every frame.
        let subscribed = SCROLL_SUBSCRIBED_ACTIVE
            .get_or_init(|| Mutex::new(HashSet::new()))
            .lock()
            .map(|set| set.contains(&hwnd_value))
            .unwrap_or(false);
        let no_scroll = cached.map(|(_, state)| state.is_none()).unwrap_or(false);
        let staleness_ms = if subscribed {
            2_000
        } else if no_scroll {
            let streak = cache.no_scroll_streak.get(&hwnd_value).copied().unwrap_or(1);
            no_scroll_backoff_ms(streak)
        } else {
            33
        };
        let stale = cached
            .map(|(ts, _)| ts.elapsed() >= Duration::from_millis(staleness_ms))
            .unwrap_or(true);
        // Self-healing watchdog: declare probes older than 1s lost so fresh workers can
        // spawn instead of the hwnd starving forever behind a wedged remote process.
        // Allocation-free in-place retain: the old code built a Vec every 33ms call.
        {
            let now = Instant::now();
            let ScrollCache {
                pending,
                pending_since,
                ..
            } = &mut *cache;
            pending_since.retain(|hwnd, since| {
                if now.saturating_duration_since(*since) >= Duration::from_millis(1_000) {
                    pending.remove(hwnd);
                    false
                } else {
                    true
                }
            });
        }
        if stale && cache.pending.insert(hwnd_value) {
            cache.pending_since.insert(hwnd_value, Instant::now());
            should_refresh = true;
        }
        enforce_scroll_cache_bounds(&mut cache);
        cached.and_then(|(_, state)| state)
    } else {
        None
    };
    if should_refresh {
        scroll_probe_pool_dispatch(hwnd_value);
    }
    cached
}

// ---------------------------------------------------------------------------
// Bounded persistent probe pool (issue #95): per-query thread spawning cost an OS
// thread create+destroy per probe (~30/s for one unsubscribed foreground host) and
// made the thread_local UIA instance reuse worthless. A fixed pool of 3 workers —
// each a permanent thread with its own warm COM apartment — keeps the wedged-probe
// isolation of the per-thread design (a stuck cross-process call blocks only its own
// slot) while eliminating the churn entirely. Dispatch is round-robin; per-hwnd
// dedup already happens via cache.pending, so a wedged slot can at most delay
// distinct-hwnd probes queued behind it until the 1s watchdog re-arms them.
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn scroll_probe_pool_dispatch(hwnd_value: isize) {
    use std::sync::mpsc::{channel, Sender};
    use std::sync::atomic::{AtomicUsize, Ordering as AtomicOrdering};
    const POOL_SIZE: usize = 3;
    static POOL: OnceLock<Vec<Sender<isize>>> = OnceLock::new();
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let pool = POOL.get_or_init(|| {
        (0..POOL_SIZE)
            .map(|worker| {
                let (tx, rx) = channel::<isize>();
                std::thread::Builder::new()
                    .name(format!("scroll-probe-{worker}"))
                    .spawn(move || {
                        while let Ok(hwnd) = rx.recv() {
                            // A panic inside the UIA probe must never leak out of the
                            // worker: the pending entry would never be cleared,
                            // permanently poisoning this hwnd. Probe failures are still
                            // cached so the caller retries on the next staleness window.
                            let state = std::panic::catch_unwind(|| query_scroll_state(hwnd))
                                .unwrap_or_else(|_| {
                                    eprintln!("[newtype-layer1] scroll probe worker panicked for hwnd {hwnd:#x}");
                                    None
                                });
                            scroll_cache_writeback(hwnd, state);
                        }
                    })
                    .ok();
                tx
            })
            .collect()
    });
    let idx = NEXT.fetch_add(1, AtomicOrdering::Relaxed) % POOL_SIZE;
    // If the channel is disconnected (worker died — should never happen because panics
    // are caught), fall back to a one-shot thread so the probe is never silently lost.
    if pool[idx].send(hwnd_value).is_err() {
        let _ = std::thread::Builder::new()
            .name("scroll-probe-fallback".into())
            .spawn(move || {
                let state = std::panic::catch_unwind(|| query_scroll_state(hwnd_value)).unwrap_or(None);
                scroll_cache_writeback(hwnd_value, state);
            })
            .expect("spawn scroll-probe-fallback thread");
    }
}

// ---------------------------------------------------------------------------
// Event-driven scroll tracking (issue #70 upgrade): after the first successful
// probe discovers a scrollable UIA element inside a host, a dedicated COM thread
// subscribes to its ScrollPercent property changes. Live ratio updates then land
// in the cache with zero polling — the 33ms probe remains only as the
// cold-start/discovery path and the fallback for plain Win32 scrollbar hosts
// that never raise UIA events.
// ---------------------------------------------------------------------------

#[cfg(windows)]
static SCROLL_SUBSCRIPTIONS: OnceLock<Mutex<HashMap<isize, StdInstant>>> = OnceLock::new();

/// Hosts with a *live* UIA property-changed subscription. Drives polling backoff
/// (issue #83): subscribed hosts rely on events and only need a slow keep-alive
/// probe; unsubscribed/failed hosts keep the 33ms path.
#[cfg(windows)]
pub(crate) static SCROLL_SUBSCRIBED_ACTIVE: OnceLock<Mutex<HashSet<isize>>> = OnceLock::new();

#[cfg(windows)]
static SCROLL_SUBMIT: OnceLock<std::sync::mpsc::SyncSender<isize>> = OnceLock::new();

/// Request an event subscription for a host after a successful probe. Deduped —
/// subsequent calls for the same hwnd are free.
#[cfg(windows)]
fn ensure_scroll_subscription(hwnd_value: isize) {
    let subscriptions =
        SCROLL_SUBSCRIPTIONS.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut seen) = subscriptions.lock() {
        // Dedupe subscription *attempts* for 30s (issue #83): a failed attempt no
        // longer blacklists the hwnd forever — the next probe after the window
        // retries. Live-subscribed hosts short-circuit cheaper further down.
        // Expired records are dropped so this dedupe map cannot grow without bound
        // for hwnds that are never probed again.
        let now = StdInstant::now();
        let dedupe = std::time::Duration::from_secs(30);
        seen.retain(|_, ts| now.saturating_duration_since(*ts) < dedupe);
        if seen.contains_key(&hwnd_value) {
            return;
        }
        seen.insert(hwnd_value, now);
    } else {
        return;
    }
    let sender = SCROLL_SUBMIT.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<isize>(64);
        std::thread::Builder::new()
            .name("newtype-scroll-events".to_string())
            .spawn(move || scroll_subscription_thread(rx))
            .expect("scroll subscription thread spawn");
        tx
    });
    // A full queue means the thread is backed up; dropping the request is safe —
    // polling fallback keeps working and the next successful probe retries.
    let _ = sender.try_send(hwnd_value);
}

/// Partial cache update from a live UIA event: patches only the reported axis
/// and refreshes the timestamp so the entry stays fresh for the whole scroll.
#[cfg(windows)]
fn scroll_event_writeback(hwnd_value: isize, axis_is_vertical: bool, percent: f64) {
    let mut ratio_changed = false;
    if let Some(cache) = SCROLL_CACHE_STATIC.get() {
        if let Ok(mut cache) = cache.lock() {
            let previous = cache
                .entries
                .get(&hwnd_value)
                .and_then(|(_, state)| *state);
            // issue #83: a first event with no prior probe must not report 0%
            // viewport — default to full-window until a real probe fills it in.
            let mut state = previous.unwrap_or_else(|| ScrollState {
                x_view_percent: 100.0,
                y_view_percent: 100.0,
                ..Default::default()
            });
            let ratio = (percent / 100.0) as f32;
            let clamped = ratio.clamp(0.0, 1.0);
            let slot = if axis_is_vertical {
                &mut state.y_ratio
            } else {
                &mut state.x_ratio
            };
            let old = *slot;
            *slot = Some(clamped);
            // issue #83: anchored patches follow live scroll — wake a repaint
            // when the ratio actually moved instead of waiting for the next
            // 33ms poll cycle.
            ratio_changed = old.map(|v| (v - clamped).abs() > 1e-4).unwrap_or(true);
            cache
                .entries
                .insert(hwnd_value, (StdInstant::now(), Some(state)));
            cache.no_scroll_streak.remove(&hwnd_value);
            enforce_scroll_cache_bounds(&mut cache);
        }
    }
    if ratio_changed {
        crate::overlay::request_repaint();
    }
}

/// Drop UIA subscriptions whose window is gone: unadvise the property-changed
/// handler from the automation instance before releasing the element/handler (a
/// plain drop does not remove the registration), then clear the subscription
/// bookkeeping so a reused hwnd can subscribe again immediately.
#[cfg(windows)]
fn sweep_scroll_keepalive(
    automation: &uiautomation::UIAutomation,
    keepalive: &mut Vec<(
        isize,
        uiautomation::UIElement,
        uiautomation::events::UIPropertyChangedEventHandler,
    )>,
) {
    let mut dropped: Vec<isize> = Vec::new();
    keepalive.retain(|(hwnd, element, handler)| {
        if scroll_hwnd_alive(*hwnd) {
            return true;
        }
        let _ = automation.remove_property_changed_event_handler(element, handler);
        dropped.push(*hwnd);
        false
    });
    if dropped.is_empty() {
        return;
    }
    if let Some(active) = SCROLL_SUBSCRIBED_ACTIVE.get() {
        if let Ok(mut active) = active.lock() {
            for hwnd in &dropped {
                active.remove(hwnd);
            }
        }
    }
    if let Some(subscriptions) = SCROLL_SUBSCRIPTIONS.get() {
        if let Ok(mut seen) = subscriptions.lock() {
            for hwnd in &dropped {
                seen.remove(hwnd);
            }
        }
    }
}

/// Dedicated COM thread owning every scroll-percent subscription. A wedged
/// remote provider can only stall subscription *setup* here — live events for
/// already-registered elements still arrive on UIA worker threads, and the
/// polling cache remains untouched.
#[cfg(windows)]
fn scroll_subscription_thread(rx: std::sync::mpsc::Receiver<isize>) {
    use uiautomation::events::CustomPropertyChangedEventHandlerFn;
    use uiautomation::types::{Handle as UiaHandle, TreeScope, UIProperty};
    use uiautomation::variants::{Value, Variant};
    use uiautomation::events::UIPropertyChangedEventHandler;
    use uiautomation::{UIAutomation, UIElement};

    let automation = match UIAutomation::new() {
        Ok(automation) => automation,
        Err(_) => return,
    };

    // Keep subscribed elements + handlers alive while their host window exists. Bounded
    // by distinct live host hwnd count; dead-host entries are swept below.
    let mut keepalive: Vec<(isize, UIElement, UIPropertyChangedEventHandler)> = Vec::new();

    loop {
        let hwnd_value = match rx.recv_timeout(std::time::Duration::from_secs(5)) {
            Ok(hwnd_value) => hwnd_value,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => {
                // Sweep even when no new subscription requests arrive: otherwise a
                // dead host's element/handler would stay registered forever.
                sweep_scroll_keepalive(&automation, &mut keepalive);
                continue;
            }
            Err(std::sync::mpsc::RecvTimeoutError::Disconnected) => break,
        };
        // Sweep keepalive for dead hosts (issue #83): a closed window's COM stub
        // is useless, and a reused hwnd must be allowed to re-subscribe cleanly.
        sweep_scroll_keepalive(&automation, &mut keepalive);
        let registered = std::panic::catch_unwind(std::panic::AssertUnwindSafe(
            || -> Result<(), String> {
                let host = automation
                    .element_from_handle(UiaHandle::from(hwnd_value))
                    .map_err(|e| format!("element_from_handle failed: {e}"))?;
                let scrollable = find_scrollable_element(&automation, hwnd_value, &host)
                    .ok_or_else(|| "no scrollable element under host".to_string())?;

                let hwnd = hwnd_value;
                let handler_fn: Box<CustomPropertyChangedEventHandlerFn> = Box::new(
                    move |_sender: &UIElement, property: UIProperty, new_value: Variant| {
                        let percent = match new_value.get_value() {
                            Ok(Value::R8(v)) => v,
                            Ok(Value::R4(v)) => v as f64,
                            Ok(Value::I4(v)) => v as f64,
                            _ => return Ok(()),
                        };
                        let vertical = property == UIProperty::ScrollVerticalScrollPercent;
                        let horizontal =
                            property == UIProperty::ScrollHorizontalScrollPercent;
                        if vertical || horizontal {
                            scroll_event_writeback(hwnd, vertical, percent);
                        }
                        Ok(())
                    },
                );
                let handler = UIPropertyChangedEventHandler::from(handler_fn);

                automation
                    .add_property_changed_event_handler(
                        &scrollable,
                        TreeScope::Element,
                        None,
                        &handler,
                        &[
                            UIProperty::ScrollHorizontalScrollPercent,
                            UIProperty::ScrollVerticalScrollPercent,
                        ],
                    )
                    .map_err(|e| format!("AddPropertyChangedEventHandler failed: {e}"))?;

                keepalive.push((hwnd_value, scrollable, handler));
                Ok(())
            },
        ));
        match registered {
            Ok(Ok(())) => {
                let active = SCROLL_SUBSCRIBED_ACTIVE.get_or_init(|| Mutex::new(HashSet::new()));
                if let Ok(mut set) = active.lock() {
                    set.insert(hwnd_value);
                }
            }
            // #374 log noise: the common 'no scrollable element' outcome is expected
            // for ordinary windows and is probed repeatedly (30 s/hwnd dedupe in
            // ensure_scroll_subscription). Keep it at debug level instead of writing
            // the same stderr line every 30 s; real subscription failures and panics
            // stay visible at warn/error (tracing goes to stdout, filtered by RUST_LOG).
            Ok(Err(e)) if e == "no scrollable element under host" => tracing::debug!(
                hwnd = format_args!("{hwnd_value:#x}"),
                "scroll subscription skipped: no scrollable element under host"
            ),
            Ok(Err(e)) => tracing::warn!(
                hwnd = format_args!("{hwnd_value:#x}"),
                error = %e,
                "scroll subscription failed"
            ),
            Err(_) => tracing::error!(
                hwnd = format_args!("{hwnd_value:#x}"),
                "scroll subscription panicked"
            ),
        }
    }
}

/// Find a scrollable element inside the host: client-center point hit, then an
/// ancestor walk bounded by the host runtime id — mirrors the probe strategy. If
/// that primary walk yields no scrollable element (for example a browser/PDF host
/// whose scrollable Document is not on the point-derived chain), fall back to a
/// bounded TreeScope::Descendants + depth/node-capped control-view walk.
#[cfg(windows)]
fn find_scrollable_element(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
    host: &uiautomation::UIElement,
) -> Option<uiautomation::UIElement> {
    use uiautomation::patterns::UIScrollPattern;
    // Walk the element-from-point chain UP to the host first, verifying both runtime
    // id and process id (issue #95). Only patterns on elements proven inside the host
    // may be accepted: a covering window's scrollbar at the same screen point must
    // never be attributed to the occluded host. The shared helper applies exactly the
    // same boundary validation as the point probe (issue #135 proposal 10).
    if let Some(chain) = host_scroll_ancestor_chain(automation, hwnd_value, host) {
        let flags: Vec<bool> = chain
            .iter()
            .map(|element| {
                element
                    .get_pattern::<UIScrollPattern>()
                    .ok()
                    .and_then(|pattern| scroll_state_from_pattern(&pattern))
                    .is_some()
            })
            .collect();
        if let Some(index) = first_scrollable_chain_index(&flags) {
            return chain.into_iter().nth(index);
        }
    }
    let host_process_id = host.get_process_id().unwrap_or(0) as u32;
    find_scrollable_descendant(automation, host, host_process_id)
}

/// Rank one cached descendant candidate. The cache request covers ProcessId,
/// ControlType, BoundingRectangle and the Scroll pattern; no live property RPC is
/// made for candidates rejected by this score.
#[cfg(windows)]
fn cached_scroll_descendant_rank(
    element: &uiautomation::UIElement,
    host_process_id: u32,
    depth: usize,
) -> Option<(u8, u64, usize)> {
    use uiautomation::patterns::UIScrollPattern;
    use uiautomation::types::ControlType;

    let pattern = element.get_cached_pattern::<UIScrollPattern>().ok()?;
    scroll_state_from_cached_pattern(&pattern)?;
    let rect = element.get_cached_bounding_rectangle().ok()?;
    let process_id = element.get_cached_process_id().unwrap_or(0) as u32;
    let same_process = host_process_id == 0 || process_id == host_process_id;
    let is_document = matches!(element.get_cached_control_type(), Ok(ControlType::Document));
    scroll_descendant_rank(
        is_document,
        true,
        rect.get_width(),
        rect.get_height(),
        same_process,
        depth,
    )
}

#[cfg(windows)]
fn record_scroll_descendant_candidate(
    best: &mut Option<((u8, u64, usize), uiautomation::UIElement)>,
    element: &uiautomation::UIElement,
    host_process_id: u32,
    depth: usize,
) {
    let Some(rank) = cached_scroll_descendant_rank(element, host_process_id, depth) else {
        return;
    };
    if best.as_ref().map_or(true, |(current, _)| rank > *current) {
        *best = Some((rank, element.clone()));
    }
}

/// Bounded descendant fallback for hosts whose primary point-chain walk finds no
/// scroll pattern (for example PDF/browser document panes below the host). It first
/// asks UIA for Document-scoped descendants via TreeScope::Descendants, then uses a
/// control-view walker with explicit depth and node caps for any remaining
/// scroll-pattern element. Non-zero bounding rectangles and the host process are
/// required, and Document candidates always outrank other control types.
#[cfg(windows)]
fn find_scrollable_descendant(
    automation: &uiautomation::UIAutomation,
    host: &uiautomation::UIElement,
    host_process_id: u32,
) -> Option<uiautomation::UIElement> {
    use uiautomation::types::{ControlType, TreeScope, UIProperty};

    let cache_request = scroll_cache_request(automation)?;
    let mut best: Option<((u8, u64, usize), uiautomation::UIElement)> = None;
    let document_condition = automation
        .create_property_condition(
            UIProperty::ControlType,
            (ControlType::Document as i32).into(),
            None,
        )
        .ok();
    if let Some(condition) = document_condition.as_ref() {
        if let Ok(documents) = host.find_all_build_cache(
            TreeScope::Descendants,
            condition,
            &cache_request,
        ) {
            for document in documents.into_iter().take(SCROLL_DESCENDANT_MAX_NODES) {
                record_scroll_descendant_candidate(&mut best, &document, host_process_id, 1);
            }
        }
    }
    if let Some((_, document)) = best.as_ref() {
        return Some(document.clone());
    }

    let Ok(walker) = automation.get_control_view_walker() else {
        return None;
    };
    traverse_scroll_descendants_bounded(
        host,
        |element| walker.get_first_child_build_cache(element, &cache_request).ok(),
        |element| walker.get_next_sibling_build_cache(element, &cache_request).ok(),
        SCROLL_DESCENDANT_MAX_DEPTH,
        SCROLL_DESCENDANT_MAX_NODES,
        |element, depth| {
            record_scroll_descendant_candidate(&mut best, element, host_process_id, depth);
        },
    );
    best.map(|(_, element)| element)
}

#[cfg(windows)]
fn scroll_cache_writeback(hwnd_value: isize, state: Option<ScrollState>) {
    // A successful probe proves the host exposes UIA scroll info — hook live
    // percent-change events so the ratio stays current with zero polling.
    if state.is_some() {
        ensure_scroll_subscription(hwnd_value);
    }
    if let Some(cache) = SCROLL_CACHE_STATIC.get() {
        if let Ok(mut cache) = cache.lock() {
            if state.is_some() {
                cache.no_scroll_streak.remove(&hwnd_value);
            } else {
                let streak = cache.no_scroll_streak.entry(hwnd_value).or_insert(0);
                *streak = streak.saturating_add(1);
            }
            cache.entries.insert(hwnd_value, (StdInstant::now(), state));
            cache.pending.remove(&hwnd_value);
            cache.pending_since.remove(&hwnd_value);
            enforce_scroll_cache_bounds(&mut cache);
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::{
        first_scrollable_chain_index, no_scroll_backoff_ms, scroll_descendant_rank,
        scroll_host_runtime_matches, scroll_state_from_values, subscribed_sweep_due,
        traverse_scroll_descendants_bounded, SCROLL_DESCENDANT_MAX_DEPTH,
        SCROLL_DESCENDANT_MAX_NODES, SUBSCRIBED_SWEEP_INTERVAL,
    };
    use std::time::{Duration, Instant as StdInstant};

    #[test]
    fn no_scroll_backoff_grows_exponentially_and_caps() {
        assert_eq!(no_scroll_backoff_ms(0), 33);
        assert_eq!(no_scroll_backoff_ms(1), 66);
        assert_eq!(no_scroll_backoff_ms(2), 132);
        assert_eq!(no_scroll_backoff_ms(4), 528);
        assert_eq!(no_scroll_backoff_ms(6), 2_000);
        assert_eq!(no_scroll_backoff_ms(50), 2_000);
    }

    #[test]
    fn sweep_throttle_waits_the_full_interval() {
        let start = StdInstant::now();
        assert!(subscribed_sweep_due(None, start));
        assert!(!subscribed_sweep_due(Some(start), start));
        assert!(!subscribed_sweep_due(Some(start), start + Duration::from_millis(4_999)));
        assert!(subscribed_sweep_due(Some(start), start + SUBSCRIBED_SWEEP_INTERVAL));
        assert!(subscribed_sweep_due(Some(start), start + Duration::from_secs(12)));
        // A clock that goes backwards must not force an early sweep (nor panic).
        assert!(!subscribed_sweep_due(Some(start), start - Duration::from_secs(1)));
    }

    #[test]
    fn scroll_state_from_values_matches_live_uia_math() {
        let state = scroll_state_from_values(
            true,
            true,
            Some(25.0),
            Some(50.0),
            Some(40.0),
            Some(80.0),
        )
        .expect("scrollable state");
        assert_eq!(state.x_ratio, Some(0.25));
        assert_eq!(state.y_ratio, Some(0.5));
        assert_eq!(state.x_view_percent, 40.0);
        assert_eq!(state.y_view_percent, 80.0);
    }

    #[test]
    fn scroll_state_from_values_defaults_missing_view_size_to_100() {
        let state = scroll_state_from_values(true, false, Some(0.0), None, None, None)
            .expect("vertically scrollable state");
        assert_eq!(state.x_ratio, Some(0.0));
        assert_eq!(state.y_ratio, None);
        assert_eq!(state.x_view_percent, 100.0);
        assert_eq!(state.y_view_percent, 100.0);
    }

    #[test]
    fn scroll_state_from_values_rejects_non_scrollable_or_invalid_percent() {
        assert!(
            scroll_state_from_values(false, false, Some(10.0), Some(10.0), None, None).is_none()
        );
        assert!(
            scroll_state_from_values(true, false, Some(f64::NAN), Some(-1.0), None, None)
                .is_none()
        );
        let state = scroll_state_from_values(true, false, Some(-5.0), Some(100.0), None, None)
            .expect("one valid axis is enough");
        assert_eq!(state.x_ratio, None);
        assert_eq!(state.y_ratio, Some(1.0));
    }

    #[test]
    fn host_validation_requires_same_pid_and_nonempty_matching_runtime_id() {
        let runtime = [42, 7];
        assert!(scroll_host_runtime_matches(100, &runtime, 100, &runtime));
        assert!(!scroll_host_runtime_matches(100, &runtime, 101, &runtime));
        assert!(!scroll_host_runtime_matches(0, &runtime, 0, &runtime));
        assert!(!scroll_host_runtime_matches(100, &[], 100, &[]));
        assert!(!scroll_host_runtime_matches(100, &runtime, 100, &[42, 8]));
        assert!(!scroll_host_runtime_matches(100, &runtime, 100, &[]));
    }

    #[test]
    fn dead_hwnd_prune_clears_every_per_hwnd_map() {
        use super::{prune_dead_scroll_cache, ScrollCache};
        use std::collections::HashSet;

        let now = StdInstant::now();
        let state = scroll_state_from_values(true, false, Some(0.0), Some(0.0), None, None);
        let mut cache = ScrollCache::default();
        for hwnd in [10_isize, 20] {
            cache.entries.insert(hwnd, (now, state));
            cache.pending.insert(hwnd);
            cache.pending_since.insert(hwnd, now);
            cache.no_scroll_streak.insert(hwnd, 3);
        }
        let dead: HashSet<isize> = [20_isize].into_iter().collect();
        prune_dead_scroll_cache(&mut cache, &dead);
        assert!(cache.entries.contains_key(&10));
        assert!(cache.pending.contains(&10));
        assert!(cache.pending_since.contains_key(&10));
        assert_eq!(cache.no_scroll_streak.get(&10), Some(&3));
        assert!(!cache.entries.contains_key(&20));
        assert!(!cache.pending.contains(&20));
        assert!(!cache.pending_since.contains_key(&20));
        assert!(!cache.no_scroll_streak.contains_key(&20));
        // Pruning with an empty dead set must not disturb live records.
        prune_dead_scroll_cache(&mut cache, &HashSet::new());
        assert!(cache.entries.contains_key(&10));
        assert!(cache.pending_since.contains_key(&10));
    }

    #[test]
    fn scroll_cache_bounds_evict_oldest_entries_and_companions() {
        use super::{enforce_scroll_cache_bounds, ScrollCache, SCROLL_CACHE_MAX_ENTRIES};

        let now = StdInstant::now();
        let total = SCROLL_CACHE_MAX_ENTRIES + 20;
        let mut cache = ScrollCache::default();
        for i in 0..total {
            let hwnd = 1000 + i as isize;
            let ts = now - Duration::from_millis((total - i) as u64);
            cache.entries.insert(hwnd, (ts, None));
            cache.no_scroll_streak.insert(hwnd, i as u32);
            cache.pending.insert(hwnd);
            cache.pending_since.insert(hwnd, ts);
        }
        enforce_scroll_cache_bounds(&mut cache);
        assert_eq!(cache.entries.len(), SCROLL_CACHE_MAX_ENTRIES);
        assert_eq!(cache.pending_since.len(), SCROLL_CACHE_MAX_ENTRIES);
        assert_eq!(cache.pending.len(), SCROLL_CACHE_MAX_ENTRIES);
        assert_eq!(cache.no_scroll_streak.len(), SCROLL_CACHE_MAX_ENTRIES);
        for i in 0..20 {
            let hwnd = 1000 + i as isize;
            assert!(!cache.entries.contains_key(&hwnd));
            assert!(!cache.no_scroll_streak.contains_key(&hwnd));
            assert!(!cache.pending.contains(&hwnd));
            assert!(!cache.pending_since.contains_key(&hwnd));
        }
        let newest = 1000 + (total - 1) as isize;
        assert!(cache.entries.contains_key(&newest));
        assert_eq!(cache.no_scroll_streak.get(&newest), Some(&(total as u32 - 1)));
        // An orphan pending record (no watchdog timestamp) is also cleaned up.
        cache.pending.insert(999_999);
        enforce_scroll_cache_bounds(&mut cache);
        assert!(!cache.pending.contains(&999_999));
        assert_eq!(cache.pending.len(), SCROLL_CACHE_MAX_ENTRIES);
        // Bounds already satisfied: a second call is a no-op.
        enforce_scroll_cache_bounds(&mut cache);
        assert_eq!(cache.entries.len(), SCROLL_CACHE_MAX_ENTRIES);
    }

    #[test]
    fn scrollable_primary_chain_picks_nearest_scrollable_ancestor() {
        assert_eq!(first_scrollable_chain_index(&[]), None);
        assert_eq!(first_scrollable_chain_index(&[false, false, false]), None);
        assert_eq!(first_scrollable_chain_index(&[false, true, true]), Some(1));
        assert_eq!(first_scrollable_chain_index(&[true, true]), Some(0));
    }

    #[test]
    fn descendant_scroll_ranking_prefers_document_scrollables_with_nonzero_bounds() {
        let document = scroll_descendant_rank(true, true, 100, 50, true, 2).expect("document candidate");
        let larger_control = scroll_descendant_rank(false, true, 1000, 1000, true, 2).expect("control candidate");
        assert_eq!(document, (1, 5_000, usize::MAX - 2));
        assert!(document > larger_control, "Document control type outranks a larger non-document control");

        let larger_document = scroll_descendant_rank(true, true, 200, 50, true, 2).unwrap();
        assert!(larger_document > document, "within the same class the larger bounding rect wins");

        assert!(scroll_descendant_rank(true, false, 100, 50, true, 2).is_none(), "no Scroll pattern");
        assert!(scroll_descendant_rank(true, true, 0, 50, true, 2).is_none(), "zero-width rect");
        assert!(scroll_descendant_rank(true, true, 100, 0, true, 2).is_none(), "zero-height rect");
        assert!(scroll_descendant_rank(true, true, 100, 50, false, 2).is_none(), "foreign process");
        assert!(scroll_descendant_rank(true, true, 100, 50, true, 0).is_none(), "root is not a descendant");
        assert!(scroll_descendant_rank(true, true, 100, 50, true, SCROLL_DESCENDANT_MAX_DEPTH + 1).is_none(), "depth over cap");
    }

    #[test]
    fn descendant_walker_is_bounded_by_depth_and_node_budget() {
        use std::collections::HashMap;

        // root(0) children 1,2,3; node 1 children 4,5; node 4 child 6.
        let mut first: HashMap<i32, i32> = HashMap::new();
        let mut next: HashMap<i32, i32> = HashMap::new();
        first.insert(0, 1);
        next.insert(1, 2);
        next.insert(2, 3);
        first.insert(1, 4);
        next.insert(4, 5);
        first.insert(4, 6);

        let mut seen = Vec::new();
        traverse_scroll_descendants_bounded(
            &0,
            |node| first.get(node).copied(),
            |node| next.get(node).copied(),
            2,
            100,
            |node, depth| seen.push((*node, depth)),
        );
        assert_eq!(seen, vec![(1, 1), (4, 2), (5, 2), (2, 1), (3, 1)]);
        assert!(seen.iter().all(|(_, depth)| *depth <= 2));

        let mut shallow = Vec::new();
        traverse_scroll_descendants_bounded(
            &0,
            |node| first.get(node).copied(),
            |node| next.get(node).copied(),
            1,
            100,
            |node, depth| shallow.push((*node, depth)),
        );
        assert_eq!(shallow, vec![(1, 1), (2, 1), (3, 1)]);

        let mut capped = Vec::new();
        traverse_scroll_descendants_bounded(
            &0,
            |node| first.get(node).copied(),
            |node| next.get(node).copied(),
            SCROLL_DESCENDANT_MAX_DEPTH,
            2,
            |node, depth| capped.push((*node, depth)),
        );
        assert_eq!(capped, vec![(1, 1), (4, 2)]);
        assert!(capped.len() <= 2);

        let mut no_depth = Vec::new();
        traverse_scroll_descendants_bounded(
            &0,
            |node| first.get(node).copied(),
            |node| next.get(node).copied(),
            0,
            SCROLL_DESCENDANT_MAX_NODES,
            |node, depth| no_depth.push((*node, depth)),
        );
        assert!(no_depth.is_empty(), "zero-depth traversal must not visit anything");
    }

}
