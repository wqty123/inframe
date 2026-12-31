//! Generic native mouse-wheel scroll fallback for anchored overlays (issue #342).
//!
//! Some hosts (for example browser PDF viewers) do not expose a UIA Document
//! ScrollPattern. When such a host scrolls, WM_MOUSEWHEEL / WM_MOUSEHWHEEL is
//! still delivered to the low-level mouse hook. This module accumulates those
//! wheel deltas per anchored HWND and exposes them as content scroll pixels,
//! while UIA ScrollPattern remains authoritative whenever it supplies a real
//! ratio change. A changed UIA ratio clears the corresponding wheel axis, so
//! the two sources are never counted twice.
//!
//! The state is strictly Model-Bound Only: the registry is empty (and the hook
//! path returns after one atomic load) when no visible anchored overlay exists.
//! DocumentKey changes, window close and anchor removal reset/reclaim state.
//!
//! Conversion and accumulator logic are host-API-free and unit-tested; Windows
//! integration (SPI_GETWHEELSCROLLLINES, DPI, WindowFromPoint) is cfg-gated.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};

/// One notch of a standard mouse wheel (Windows WHEEL_DELTA).
pub const WHEEL_DELTA: i32 = 120;
/// SPI_GETWHEELSCROLLLINES value meaning "one page per notch" (UINT_MAX).
pub const WHEEL_PAGESCROLL: u32 = u32::MAX;
pub const DEFAULT_WHEEL_LINES_PER_NOTCH: u32 = 3;
/// A conservative physical-pixel text-line estimate at 96 DPI; scaled by the
/// target window DPI. Callers may pass any system line setting (including
/// WHEEL_PAGESCROLL for page-at-a-time scrolling).
pub const WHEEL_PIXELS_PER_LINE_AT_96_DPI: f64 = 16.0;
const UIA_RATIO_EPSILON: f32 = 1e-6;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WheelAxis {
    Vertical,
    Horizontal,
}

/// Accumulated raw wheel delta (in WHEEL_DELTA units, 120 = one notch).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct RawWheelDelta {
    pub x: i64,
    pub y: i64,
}

/// Convert a raw WM_MOUSEWHEEL / WM_MOUSEHWHEEL delta into content-scroll pixels.
///
/// The returned sign matches the existing `scroll_dx`/`scroll_dy` convention used
/// by `resolved_patch_rect`: positive means the document moved the same number
/// of pixels as when ScrollPattern's ratio increased (content scrolled down/right
/// and must be subtracted from the anchor's screen rect).
///
/// A positive vertical WM_MOUSEWHEEL delta scrolls up, so vertical pixels are
/// negated. A positive WM_MOUSEHWHEEL delta scrolls right, so horizontal pixels
/// keep the sign. Fractional high-resolution wheels are preserved (delta/120).
/// A system line count of 0 is honoured as "no wheel scrolling"; WHEEL_PAGESCROLL
/// uses the supplied page size in pixels; DPI scales the 96-DPI line estimate.
pub fn wheel_delta_to_scroll_pixels(
    wheel_delta: i64,
    axis: WheelAxis,
    lines_per_notch: u32,
    dpi: u32,
    page_size_px: u32,
) -> f32 {
    if wheel_delta == 0 || lines_per_notch == 0 {
        return 0.0;
    }
    let dpi = if dpi == 0 { 96 } else { dpi };
    let step_px = if lines_per_notch == WHEEL_PAGESCROLL {
        f64::from(page_size_px)
    } else {
        f64::from(lines_per_notch) * WHEEL_PIXELS_PER_LINE_AT_96_DPI * (f64::from(dpi) / 96.0)
    };
    let signed_delta = match axis {
        WheelAxis::Vertical => -(wheel_delta as f64),
        WheelAxis::Horizontal => wheel_delta as f64,
    };
    let pixels = signed_delta / f64::from(WHEEL_DELTA) * step_px;
    if pixels.is_finite() { pixels as f32 } else { 0.0 }
}

/// Convert both accumulated axes at once. x is horizontal (page width fallback),
/// y is vertical (page height fallback). DPI is the anchored window's DPI.
pub fn wheel_raw_delta_to_scroll_pixels(
    raw: RawWheelDelta,
    lines_per_notch: u32,
    dpi: u32,
    client_width: u32,
    client_height: u32,
) -> (f32, f32) {
    (
        wheel_delta_to_scroll_pixels(raw.x, WheelAxis::Horizontal, lines_per_notch, dpi, client_width),
        wheel_delta_to_scroll_pixels(raw.y, WheelAxis::Vertical, lines_per_notch, dpi, client_height),
    )
}

fn observe_uia_axis(last: &mut Option<f32>, raw: &mut i64, current: Option<f32>) {
    let Some(current) = current.filter(|value| value.is_finite()) else {
        // UIA unavailable: keep both the last valid ratio and the wheel fallback.
        return;
    };
    match *last {
        None => {
            // First valid observation: establish the comparison point but do not
            // clear fallback already accumulated while UIA was unavailable.
            *last = Some(current);
        }
        Some(previous) if (previous - current).abs() > UIA_RATIO_EPSILON => {
            // ScrollPattern reported a real ratio change: it is authoritative for
            // this axis, so zero the wheel fallback on the same axis (no double offset).
            *raw = 0;
            *last = Some(current);
        }
        Some(_) => {}
    }
}

#[derive(Debug, Clone, PartialEq)]
struct TrackedWindow {
    /// Sorted unique documentKey set of the visible anchors on this HWND. A
    /// change means a documentKey switch (or anchor replacement) -> reset state.
    document_keys: Vec<Option<String>>,
    raw_x: i64,
    raw_y: i64,
    last_uia_x: Option<f32>,
    last_uia_y: Option<f32>,
}

/// Pure, host-API-free per-HWND wheel fallback accumulator.
#[derive(Debug, Default)]
pub struct WheelScrollTracker {
    windows: BTreeMap<u64, TrackedWindow>,
}

impl WheelScrollTracker {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn window_count(&self) -> usize {
        self.windows.len()
    }

    pub fn raw_delta(&self, hwnd: u64) -> RawWheelDelta {
        match self.windows.get(&hwnd) {
            Some(state) => RawWheelDelta { x: state.raw_x, y: state.raw_y },
            None => RawWheelDelta::default(),
        }
    }

    pub fn active_hwnds(&self) -> Vec<u64> {
        self.windows.keys().copied().collect()
    }

    /// Reconcile the tracker with the currently visible anchored windows.
    ///
    /// `active` pairs each hwnd with the documentKey values of its visible
    /// anchored patches (None = legacy unscoped anchor). An hwnd whose document
    /// set changed is reset; hwnds no longer present (anchor cleared, window
    /// closed, document hidden) are dropped entirely.
    pub fn sync_active_windows(&mut self, active: &[(u64, Vec<Option<String>>)]) {
        let mut next = BTreeMap::new();
        for (hwnd, docs) in active {
            let mut normalized = docs.clone();
            normalized.sort();
            normalized.dedup();
            let state = match self.windows.get(hwnd) {
                Some(existing) if existing.document_keys == normalized => existing.clone(),
                _ => TrackedWindow {
                    document_keys: normalized,
                    raw_x: 0,
                    raw_y: 0,
                    last_uia_x: None,
                    last_uia_y: None,
                },
            };
            next.insert(*hwnd, state);
        }
        self.windows = next;
    }

    /// Add one raw physical wheel delta. Returns false (and does not allocate)
    /// when this HWND has no visible anchored overlay.
    pub fn note_wheel_raw(&mut self, hwnd: u64, axis: WheelAxis, delta: i32) -> bool {
        if delta == 0 {
            return false;
        }
        let Some(state) = self.windows.get_mut(&hwnd) else {
            return false;
        };
        match axis {
            WheelAxis::Horizontal => state.raw_x = state.raw_x.saturating_add(i64::from(delta)),
            WheelAxis::Vertical => state.raw_y = state.raw_y.saturating_add(i64::from(delta)),
        }
        true
    }

    /// Feed the latest UIA ScrollPattern ratios and return the wheel fallback
    /// that should still be applied. Only a real ratio change clears that axis;
    /// unavailable or unchanged UIA leaves wheel accumulation intact.
    pub fn observe_uia(
        &mut self,
        hwnd: u64,
        x_ratio: Option<f32>,
        y_ratio: Option<f32>,
    ) -> RawWheelDelta {
        let Some(state) = self.windows.get_mut(&hwnd) else {
            return RawWheelDelta::default();
        };
        observe_uia_axis(&mut state.last_uia_x, &mut state.raw_x, x_ratio);
        observe_uia_axis(&mut state.last_uia_y, &mut state.raw_y, y_ratio);
        RawWheelDelta { x: state.raw_x, y: state.raw_y }
    }
}

static GLOBAL_TRACKER: OnceLock<Mutex<WheelScrollTracker>> = OnceLock::new();
static ACTIVE_TRACKED_WINDOWS: AtomicUsize = AtomicUsize::new(0);

fn global_tracker() -> &'static Mutex<WheelScrollTracker> {
    GLOBAL_TRACKER.get_or_init(|| Mutex::new(WheelScrollTracker::new()))
}

/// True only while a visible anchored overlay exists (used by the hook path to
/// skip all per-wheel work after one atomic load).
pub fn has_active_anchors() -> bool {
    ACTIVE_TRACKED_WINDOWS.load(Ordering::Acquire) != 0
}

pub fn active_anchored_window_count() -> usize {
    ACTIVE_TRACKED_WINDOWS.load(Ordering::Acquire)
}

/// Overlay-thread entry point: replace the active anchored-window set.
pub fn sync_anchored_windows(active: &[(u64, Vec<Option<String>>)]) {
    if active.is_empty() && ACTIVE_TRACKED_WINDOWS.load(Ordering::Acquire) == 0 {
        return;
    }
    let tracker = global_tracker();
    let count = match tracker.lock() {
        Ok(mut tracker) => {
            tracker.sync_active_windows(active);
            tracker.window_count()
        }
        Err(_) => return,
    };
    ACTIVE_TRACKED_WINDOWS.store(count, Ordering::Release);
}

/// Overlay-thread entry point: observe UIA ratios for one anchored HWND and get
/// the surviving wheel fallback raw delta.
pub fn observe_uia_scroll_fallback(
    hwnd: u64,
    x_ratio: Option<f32>,
    y_ratio: Option<f32>,
) -> RawWheelDelta {
    if ACTIVE_TRACKED_WINDOWS.load(Ordering::Acquire) == 0 {
        return RawWheelDelta::default();
    }
    match global_tracker().lock() {
        Ok(mut tracker) => tracker.observe_uia(hwnd, x_ratio, y_ratio),
        Err(_) => RawWheelDelta::default(),
    }
}

/// System "lines per wheel notch" setting from SPI_GETWHEELSCROLLLINES.
/// WHEEL_PAGESCROLL (UINT_MAX) means one page per notch; 0 means no scrolling.
/// Falls back to the Windows default (3) only when the API call fails.
#[cfg(windows)]
pub fn system_wheel_scroll_lines_per_notch() -> u32 {
    use windows::Win32::UI::WindowsAndMessaging::{
        SystemParametersInfoW, SPI_GETWHEELSCROLLLINES, SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS,
    };
    let mut lines: u32 = 0;
    let ok = unsafe {
        SystemParametersInfoW(
            SPI_GETWHEELSCROLLLINES,
            0,
            Some((&mut lines as *mut u32).cast()),
            SYSTEM_PARAMETERS_INFO_UPDATE_FLAGS(0),
        )
    }
    .is_ok();
    if ok {
        lines
    } else {
        DEFAULT_WHEEL_LINES_PER_NOTCH
    }
}

#[cfg(not(windows))]
pub fn system_wheel_scroll_lines_per_notch() -> u32 {
    DEFAULT_WHEEL_LINES_PER_NOTCH
}

#[cfg(windows)]
fn window_is_cloaked(hwnd: windows::Win32::Foundation::HWND) -> bool {
    use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED};
    let mut cloaked: u32 = 0;
    let ok = unsafe {
        DwmGetWindowAttribute(
            hwnd,
            DWMWA_CLOAKED,
            (&mut cloaked as *mut u32).cast(),
            std::mem::size_of::<u32>() as u32,
        )
    }
    .is_ok();
    ok && cloaked != 0
}

#[cfg(windows)]
fn point_in_window_client(
    hwnd: windows::Win32::Foundation::HWND,
    screen_x: i32,
    screen_y: i32,
) -> bool {
    use windows::Win32::Foundation::{POINT, RECT};
    use windows::Win32::Graphics::Gdi::ClientToScreen;
    use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
    let mut client = RECT::default();
    if unsafe { GetClientRect(hwnd, &mut client) }.is_err() {
        return false;
    }
    let mut origin = POINT { x: 0, y: 0 };
    if !unsafe { ClientToScreen(hwnd, &mut origin) }.as_bool() {
        return false;
    }
    let left = i64::from(origin.x) + i64::from(client.left);
    let top = i64::from(origin.y) + i64::from(client.top);
    let width = i64::from(client.right) - i64::from(client.left);
    let height = i64::from(client.bottom) - i64::from(client.top);
    width > 0
        && height > 0
        && i64::from(screen_x) >= left
        && i64::from(screen_x) < left + width
        && i64::from(screen_y) >= top
        && i64::from(screen_y) < top + height
}

/// Return the top-level window that would receive input at the point, ignoring
/// click-through (WS_EX_TRANSPARENT), invisible, minimized and DWM-cloaked
/// windows. WindowFromPoint is deliberately not used: it returns topmost
/// WS_EX_TRANSPARENT overlays (including our own full-screen overlay).
#[cfg(windows)]
fn top_level_window_at_point(screen_x: i32, screen_y: i32) -> Option<windows::Win32::Foundation::HWND> {
    use windows::Win32::Foundation::RECT;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetTopWindow, GetWindow, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible,
        GWL_EXSTYLE, GW_HWNDNEXT, WS_EX_TRANSPARENT,
    };
    let mut hwnd = unsafe { GetTopWindow(None) }.ok()?;
    loop {
        if hwnd.0.is_null() {
            break;
        }
        let visible = unsafe { IsWindowVisible(hwnd) }.as_bool();
        let iconic = unsafe { IsIconic(hwnd) }.as_bool();
        let ex_style = unsafe { GetWindowLongPtrW(hwnd, GWL_EXSTYLE) };
        let transparent = (ex_style & (WS_EX_TRANSPARENT.0 as isize)) != 0;
        if visible && !iconic && !transparent && !window_is_cloaked(hwnd) {
            let mut rect = RECT::default();
            if unsafe { GetWindowRect(hwnd, &mut rect) }.is_ok()
                && i64::from(screen_x) >= i64::from(rect.left)
                && i64::from(screen_x) < i64::from(rect.right)
                && i64::from(screen_y) >= i64::from(rect.top)
                && i64::from(screen_y) < i64::from(rect.bottom)
            {
                return Some(hwnd);
            }
        }
        match unsafe { GetWindow(hwnd, GW_HWNDNEXT) } {
            Ok(next) if !next.0.is_null() => hwnd = next,
            _ => break,
        }
    }
    None
}

/// Low-level mouse hook entry point for WM_MOUSEWHEEL / WM_MOUSEHWHEEL.
///
/// Returns true only when a tracked, currently visible anchored HWND consumed
/// the delta (caller then wakes the overlay thread with request_repaint()). It
/// never blocks: if the overlay thread holds the tracker lock the sample is
/// dropped, and it returns after one atomic load when no anchors are active.
#[cfg(windows)]
pub fn record_mouse_wheel_event(
    screen_x: i32,
    screen_y: i32,
    axis: WheelAxis,
    delta: i32,
) -> bool {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::GetAncestor;

    if delta == 0 || ACTIVE_TRACKED_WINDOWS.load(Ordering::Relaxed) == 0 {
        return false;
    }
    let Some(target_root) = top_level_window_at_point(screen_x, screen_y) else {
        return false;
    };
    let target_value = target_root.0 as usize as u64;
    let mut tracker = match global_tracker().try_lock() {
        Ok(tracker) => tracker,
        Err(_) => return false,
    };
    if point_in_window_client(target_root, screen_x, screen_y)
        && tracker.note_wheel_raw(target_value, axis, delta)
    {
        return true;
    }
    // An anchor HWND can be a child of the top-level shell. Attribute the wheel
    // only when the pointer is inside that child's client rectangle and its root
    // is the top-level window that receives input (no covering-window misattribution).
    let tracked = tracker.active_hwnds();
    for anchor in tracked {
        if anchor == target_value {
            continue;
        }
        let anchor_hwnd = HWND(anchor as usize as *mut core::ffi::c_void);
        let root = unsafe { GetAncestor(anchor_hwnd, windows::Win32::UI::WindowsAndMessaging::GA_ROOT) };
        if root.0 == target_root.0 && point_in_window_client(anchor_hwnd, screen_x, screen_y) {
            if tracker.note_wheel_raw(anchor, axis, delta) {
                return true;
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    fn active(hwnd: u64, docs: &[Option<&str>]) -> (u64, Vec<Option<String>>) {
        (hwnd, docs.iter().map(|doc| doc.map(str::to_owned)).collect())
    }

    #[test]
    fn wheel_delta_uses_wheel_delta_and_content_scroll_sign() {
        // One notch down = 3 lines * 16 px at 96 DPI = 48 px of content scroll.
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, 3, 96, 600), 48.0);
        // Wheel up is the opposite sign.
        assert_eq!(wheel_delta_to_scroll_pixels(120, WheelAxis::Vertical, 3, 96, 600), -48.0);
        // Horizontal wheel: positive delta scrolls content right.
        assert_eq!(wheel_delta_to_scroll_pixels(120, WheelAxis::Horizontal, 3, 96, 800), 48.0);
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Horizontal, 3, 96, 800), -48.0);
        // High-resolution / precision wheels keep fractional notches.
        assert_eq!(wheel_delta_to_scroll_pixels(60, WheelAxis::Vertical, 3, 96, 600), -24.0);
        assert_eq!(wheel_delta_to_scroll_pixels(-30, WheelAxis::Vertical, 3, 96, 600), 12.0);
    }

    #[test]
    fn wheel_delta_scales_with_system_lines_dpi_and_page_mode() {
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, 1, 96, 600), 16.0);
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, 6, 96, 600), 96.0);
        // 192 DPI doubles the 96-DPI line estimate.
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, 3, 192, 600), 96.0);
        // WHEEL_PAGESCROLL means one page (viewport extent) per notch.
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, WHEEL_PAGESCROLL, 96, 600), 600.0);
        assert_eq!(wheel_delta_to_scroll_pixels(120, WheelAxis::Vertical, WHEEL_PAGESCROLL, 96, 600), -600.0);
        assert_eq!(wheel_delta_to_scroll_pixels(120, WheelAxis::Horizontal, WHEEL_PAGESCROLL, 96, 800), 800.0);
        // SPI_GETWHEELSCROLLLINES == 0 disables wheel scrolling; zero extents safe.
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, 0, 96, 600), 0.0);
        assert_eq!(wheel_delta_to_scroll_pixels(-120, WheelAxis::Vertical, WHEEL_PAGESCROLL, 96, 0), 0.0);
        assert_eq!(wheel_delta_to_scroll_pixels(0, WheelAxis::Vertical, 3, 96, 600), 0.0);
    }

    #[test]
    fn raw_delta_converts_both_axes_with_separate_page_extents() {
        let (x, y) = wheel_raw_delta_to_scroll_pixels(
            RawWheelDelta { x: 120, y: -240 },
            3,
            96,
            800,
            600,
        );
        assert_eq!(x, 48.0);
        assert_eq!(y, 96.0);
    }

    #[test]
    fn no_anchored_window_keeps_the_tracker_empty_and_ignores_wheels() {
        let mut tracker = WheelScrollTracker::new();
        assert_eq!(tracker.window_count(), 0);
        assert!(!tracker.note_wheel_raw(0x1234, WheelAxis::Vertical, 120));
        assert_eq!(tracker.window_count(), 0, "wheel must not allocate state without an anchor");
        assert_eq!(tracker.observe_uia(0x1234, Some(0.5), Some(0.5)), RawWheelDelta::default());
    }

    #[test]
    fn wheel_delta_accumulates_per_hwnd_and_isolates_other_windows() {
        let mut tracker = WheelScrollTracker::new();
        tracker.sync_active_windows(&[
            active(0x10, &[Some("doc-a")]),
            active(0x20, &[Some("doc-a")]),
        ]);
        assert_eq!(tracker.window_count(), 2);
        assert!(tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120));
        assert!(tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -60));
        assert!(tracker.note_wheel_raw(0x10, WheelAxis::Horizontal, 120));
        assert!(tracker.note_wheel_raw(0x20, WheelAxis::Vertical, -240));
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta { x: 120, y: -180 });
        assert_eq!(tracker.raw_delta(0x20), RawWheelDelta { x: 0, y: -240 });
        assert!(!tracker.note_wheel_raw(0x30, WheelAxis::Vertical, -120));
        assert_eq!(tracker.raw_delta(0x30), RawWheelDelta::default());
    }

    #[test]
    fn unchanged_or_unavailable_uia_keeps_wheel_fallback_and_changed_uia_clears_only_its_axis() {
        let mut tracker = WheelScrollTracker::new();
        tracker.sync_active_windows(&[active(0x10, &[Some("doc-a")])]);
        tracker.note_wheel_raw(0x10, WheelAxis::Horizontal, 60);
        tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120);

        // UIA unavailable: the wheel accumulator is the only motion source.
        assert_eq!(tracker.observe_uia(0x10, None, None), RawWheelDelta { x: 60, y: -120 });
        // First valid ratios establish a comparison point without clearing.
        assert_eq!(tracker.observe_uia(0x10, Some(0.2), Some(0.5)), RawWheelDelta { x: 60, y: -120 });
        // Same ratios: ScrollPattern did not move, keep the wheel fallback.
        assert_eq!(tracker.observe_uia(0x10, Some(0.2), Some(0.5)), RawWheelDelta { x: 60, y: -120 });
        // A real horizontal ratio change makes UIA authoritative for x only.
        assert_eq!(tracker.observe_uia(0x10, Some(0.3), Some(0.5)), RawWheelDelta { x: 0, y: -120 });
        // Then a vertical ratio change clears y and no fallback remains.
        assert_eq!(tracker.observe_uia(0x10, Some(0.3), Some(0.6)), RawWheelDelta { x: 0, y: 0 });
        // Non-finite values cannot clear or replace the comparison point.
        tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120);
        assert_eq!(tracker.observe_uia(0x10, Some(f32::NAN), Some(0.6)), RawWheelDelta { x: 0, y: -120 });
        assert_eq!(tracker.observe_uia(0x10, Some(0.3), Some(0.6)), RawWheelDelta { x: 0, y: -120 });
    }

    #[test]
    fn document_key_switch_resets_and_removing_anchors_or_closing_window_drops_state() {
        let mut tracker = WheelScrollTracker::new();
        let a = vec![active(0x10, &[Some("doc-a")])];
        tracker.sync_active_windows(&a);
        tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120);
        tracker.observe_uia(0x10, Some(0.4), Some(0.5));
        // Same document signature keeps the accumulated fallback.
        tracker.sync_active_windows(&a);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta { x: 0, y: -120 });
        // documentKey changed (same HWND, different tab/document): reset accumulator.
        tracker.sync_active_windows(&[active(0x10, &[Some("doc-b")])]);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta::default());
        tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120);
        // Clearing all anchors drops the HWND and all accumulator state.
        tracker.sync_active_windows(&[]);
        assert_eq!(tracker.window_count(), 0);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta::default());
        assert!(!tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120));
        // Re-adding the same document starts clean after an anchor clear.
        tracker.sync_active_windows(&a);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta::default());
    }

    #[test]
    fn legacy_none_document_key_is_part_of_the_window_signature() {
        let mut tracker = WheelScrollTracker::new();
        tracker.sync_active_windows(&[active(0x10, &[None])]);
        tracker.note_wheel_raw(0x10, WheelAxis::Vertical, -120);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta { x: 0, y: -120 });
        tracker.sync_active_windows(&[active(0x10, &[None, Some("doc-a")])]);
        assert_eq!(tracker.raw_delta(0x10), RawWheelDelta::default());
    }
}
