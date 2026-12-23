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
    // Occlusion-safe hit validation (issue #95): when another window covers the host
    // center, element_from_point returns the COVERING window's tree — eagerly accepting
    // its scroll pattern would misattribute a foreign scrollbar to the occluded host
    // and break spatial anchoring. Walk the full chain first and only trust patterns
    // on elements proven to live inside the host boundary.
    let runtime_id_host = host_element.get_runtime_id().unwrap_or_default();
    let process_id_host = host_element.get_process_id().unwrap_or(0);
    let walker = automation.get_control_view_walker().ok();
    let mut chain: Vec<uiautomation::UIElement> = Vec::new();
    let mut current = Some(hit);
    let mut inside_host = false;
    for _ in 0..14 {
        let Some(element) = current else { break };
        let runtime_id_hit = element.get_runtime_id().unwrap_or_default();
        let process_id_hit = element.get_process_id().unwrap_or(0);
        // Both the automation runtime id AND the owning process must match the
        // target hwnd (issue #95). A covering window can share a UIA provider shape
        // or expose a stale runtime id; a PID mismatch must never contribute a
        // foreign scrollbar reading to the occluded host.
        let is_host = process_id_host != 0
            && process_id_hit == process_id_host
            && !runtime_id_hit.is_empty()
            && runtime_id_hit == runtime_id_host;
        chain.push(element);
        if is_host {
            inside_host = true;
            break;
        }
        current = match &walker {
            Some(walker) => walker.get_parent(chain.last()?).ok(),
            None => None,
        };
    }
    if inside_host {
        for element in &chain {
            if let Ok(pattern) = element.get_pattern::<UIScrollPattern>() {
                if let Some(state) = scroll_state_from_pattern(&pattern) {
                    return Some(state);
                }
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
        // Descendants discovered through the host element should stay in the host
        // process; a cross-process child (embedded browser/provider) is not the
        // occluded host's own scrollbar (issue #95).
        if host_process_id != 0 && candidate.get_process_id().unwrap_or(0) != host_process_id {
            continue;
        }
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
        // issue #83: hosts with a live event subscription get their state from
        // UIA callbacks — the probe becomes a slow keep-alive (2s) instead of the
        // 33ms hot path, so a scrolling document doesn't cost a UIA tree scan
        // every frame.
        let subscribed = SCROLL_SUBSCRIBED_ACTIVE
            .get()
            .and_then(|set| set.lock().ok().map(|set| set.contains(&hwnd_value)))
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
        // Drop the ACTIVE mark for closed hosts so they return to the 33ms path
        // if the hwnd is reused; the subscription thread sweeps its keepalive on
        // the next registration.
        if let Some(active) = SCROLL_SUBSCRIBED_ACTIVE.get() {
            if let Ok(mut set) = active.lock() {
                set.retain(|hwnd| unsafe {
                    windows::Win32::UI::WindowsAndMessaging::IsWindow(
                        Some(windows::Win32::Foundation::HWND(*hwnd as *mut core::ffi::c_void)),
                    )
                    .as_bool()
                });
            }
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
                                    eprintln!("[inframe-layer1] scroll probe worker panicked for hwnd {hwnd:#x}");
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
        std::thread::spawn(move || {
            let state = std::panic::catch_unwind(|| query_scroll_state(hwnd_value)).unwrap_or(None);
            scroll_cache_writeback(hwnd_value, state);
        });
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
        if seen
            .get(&hwnd_value)
            .is_some_and(|ts| ts.elapsed() < std::time::Duration::from_secs(30))
        {
            return;
        }
        seen.insert(hwnd_value, StdInstant::now());
    } else {
        return;
    }
    let sender = SCROLL_SUBMIT.get_or_init(|| {
        let (tx, rx) = std::sync::mpsc::sync_channel::<isize>(64);
        std::thread::Builder::new()
            .name("inframe-scroll-events".to_string())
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
        }
    }
    if ratio_changed {
        crate::overlay::request_repaint();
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

    // Keep subscribed elements + handlers alive for the daemon lifetime. Bounded
    // by distinct host hwnd count; entries for dead hosts cost a dead COM stub.
    let mut keepalive: Vec<(isize, UIElement, UIPropertyChangedEventHandler)> = Vec::new();

    while let Ok(hwnd_value) = rx.recv() {
        // Sweep keepalive for dead hosts (issue #83): a closed window's COM stub
        // is useless, and a reused hwnd must be allowed to re-subscribe cleanly.
        keepalive.retain(|(hwnd, _, _)| unsafe {
            windows::Win32::UI::WindowsAndMessaging::IsWindow(
                Some(windows::Win32::Foundation::HWND(*hwnd as *mut core::ffi::c_void)),
            )
            .as_bool()
        });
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
                if let Some(active) = SCROLL_SUBSCRIBED_ACTIVE.get() {
                    if let Ok(mut set) = active.lock() {
                        set.insert(hwnd_value);
                    }
                }
            }
            Ok(Err(e)) => eprintln!(
                "[inframe-layer1] scroll subscription for hwnd {hwnd_value:#x}: {e}"
            ),
            Err(_) => eprintln!(
                "[inframe-layer1] scroll subscription panicked for hwnd {hwnd_value:#x}"
            ),
        }
    }
}

/// Find a scrollable element inside the host: client-center point hit, then an
/// ancestor walk bounded by the host runtime id — mirrors the probe strategy.
#[cfg(windows)]
fn find_scrollable_element(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
    host: &uiautomation::UIElement,
) -> Option<uiautomation::UIElement> {
    use uiautomation::patterns::UIScrollPattern;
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
    let host_runtime = host.get_runtime_id().unwrap_or_default();
    let host_pid = host.get_process_id().unwrap_or(0);
    let walker = automation.get_control_view_walker().ok();
    // Walk the element-from-point chain UP to the host FIRST, verifying both runtime
    // id and process id (issue #95). Only patterns on elements proven inside the host
    // may be accepted: a covering window's scrollbar at the same screen point must
    // never be attributed to the occluded host.
    let mut chain: Vec<uiautomation::UIElement> = Vec::new();
    let mut current = Some(hit);
    let mut inside_host = false;
    for _ in 0..14 {
        let Some(element) = current else { break };
        let runtime = element.get_runtime_id().unwrap_or_default();
        let process_id = element.get_process_id().unwrap_or(0);
        let is_host = host_pid != 0
            && process_id == host_pid
            && !host_runtime.is_empty()
            && runtime == host_runtime;
        chain.push(element);
        if is_host {
            inside_host = true;
            break;
        }
        current = match &walker {
            Some(walker) => walker.get_parent(chain.last()?).ok(),
            None => None,
        };
    }
    if !inside_host {
        return None;
    }
    for element in chain {
        if let Ok(pattern) = element.get_pattern::<UIScrollPattern>() {
            if scroll_state_from_pattern(&pattern).is_some() {
                return Some(element);
            }
        }
    }
    None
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
        }
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::no_scroll_backoff_ms;

    #[test]
    fn no_scroll_backoff_grows_exponentially_and_caps() {
        assert_eq!(no_scroll_backoff_ms(0), 33);
        assert_eq!(no_scroll_backoff_ms(1), 66);
        assert_eq!(no_scroll_backoff_ms(2), 132);
        assert_eq!(no_scroll_backoff_ms(4), 528);
        assert_eq!(no_scroll_backoff_ms(6), 2_000);
        assert_eq!(no_scroll_backoff_ms(50), 2_000);
    }
}
