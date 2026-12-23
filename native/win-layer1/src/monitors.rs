//! Monitor topology enumeration (issue #75 multi-monitor foundation + coordinate debugging).
//!
//! Paint/capture coordinates are virtual-screen physical pixels; multi-monitor
//! arrangements make the virtual origin nonzero and per-monitor scale factors
//! differ. This RPC is the ground-truth probe for the whole coordinate story.

use crate::protocol::Rect;
use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
    /// Taskbar-safe work area (`MONITORINFO::rcWork`) in the same physical-pixel
    /// virtual-desktop coordinate space as `x`/`y` (issue #106/#116).
    pub rc_work: Rect,
    pub primary: bool,
    pub dpi_x: u32,
    pub dpi_y: u32,
    /// Effective scale factor (dpi/96), e.g. 1.25 at 120 dpi.
    pub scale: f32,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorTopology {
    pub virtual_origin_x: i32,
    pub virtual_origin_y: i32,
    pub virtual_width: i32,
    pub virtual_height: i32,
    pub monitors: Vec<MonitorInfo>,
}

/// Clip `rect` (physical pixels) to the real virtual-desktop rectangle
/// `[origin, origin + size]` (issue #106/#116). Multi-monitor layouts place the
/// virtual origin at negative coordinates; callers must not assume `(0, 0)` and
/// must intersect the requested rect with the desktop bounds before painting or
/// capturing. All arithmetic is done in i64 so extreme coordinates cannot wrap.
///
/// Returns `None` when the intersection is empty or the desktop size is degenerate.
pub fn clip_rect_to_virtual_desktop(
    rect: Rect,
    origin: (i32, i32),
    size: (i32, i32),
) -> Option<Rect> {
    if size.0 <= 0 || size.1 <= 0 {
        return None;
    }
    let v_left = origin.0 as i64;
    let v_top = origin.1 as i64;
    let v_right = v_left + size.0 as i64;
    let v_bottom = v_top + size.1 as i64;
    let r_left = rect.x as i64;
    let r_top = rect.y as i64;
    let r_right = r_left + rect.width as i64;
    let r_bottom = r_top + rect.height as i64;
    let left = r_left.max(v_left);
    let top = r_top.max(v_top);
    let right = r_right.min(v_right);
    let bottom = r_bottom.min(v_bottom);
    if right <= left || bottom <= top {
        return None;
    }
    let clamp = |v: i64| v.clamp(i32::MIN as i64, i32::MAX as i64) as i32;
    Some(Rect {
        x: clamp(left),
        y: clamp(top),
        width: clamp(right - left),
        height: clamp(bottom - top),
    })
}

#[cfg(windows)]
pub fn enumerate_monitors() -> MonitorTopology {
    use std::panic::{catch_unwind, AssertUnwindSafe};
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MONITOR_DPI_TYPE};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };

    fn rect_from_win(rc: RECT) -> Rect {
        Rect {
            x: rc.left,
            y: rc.top,
            width: rc.right.saturating_sub(rc.left).max(0),
            height: rc.bottom.saturating_sub(rc.top).max(0),
        }
    }

    unsafe extern "system" fn enum_proc(
        monitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> windows::core::BOOL {
        // FFI boundary (issue #106/#116): never unwind across the Win32 callback and
        // never dereference a null/foreign data pointer.
        let outcome = catch_unwind(AssertUnwindSafe(|| {
            if data.0 == 0 {
                return;
            }
            // SAFETY: the caller passes a live `Vec<MonitorInfo>` pointer in LPARAM
            // that outlives the synchronous EnumDisplayMonitors call above.
            let out = &mut *(data.0 as *mut Vec<MonitorInfo>);
            let mut info: MONITORINFOEXW = std::mem::zeroed();
            info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
            if !GetMonitorInfoW(monitor, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
                return;
            }
            let rc = info.monitorInfo.rcMonitor;
            let monitor_rect = rect_from_win(rc);
            let mut work_rect = rect_from_win(info.monitorInfo.rcWork);
            if work_rect.width <= 0 || work_rect.height <= 0 {
                // A malformed/empty rcWork must not make the taskbar-safe area a
                // zero-size trap for the runtime; fall back to the full monitor.
                work_rect = monitor_rect;
            }
            let mut dpi_x = 96u32;
            let mut dpi_y = 96u32;
            // MDT_EFFECTIVE_DPI = 0. Failure (older Windows / detached monitor) keeps
            // the 100% fallback rather than reporting 0 or dividing by zero below.
            let _ = GetDpiForMonitor(monitor, MONITOR_DPI_TYPE(0), &mut dpi_x, &mut dpi_y);
            if dpi_x == 0 {
                dpi_x = 96;
            }
            if dpi_y == 0 {
                dpi_y = 96;
            }
            out.push(MonitorInfo {
                x: monitor_rect.x,
                y: monitor_rect.y,
                width: monitor_rect.width,
                height: monitor_rect.height,
                rc_work: work_rect,
                primary: (info.monitorInfo.dwFlags & 1) != 0, // MONITORINFOF_PRIMARY
                dpi_x,
                dpi_y,
                scale: dpi_x as f32 / 96.0,
            });
        }));
        if outcome.is_err() {
            tracing::error!("monitor enumeration callback panicked; aborting enumeration");
            return false.into();
        }
        true.into()
    }

    let mut monitors = Vec::new();
    unsafe {
        let _ = EnumDisplayMonitors(
            None,
            None,
            Some(enum_proc),
            LPARAM(&mut monitors as *mut Vec<MonitorInfo> as isize),
        );
        MonitorTopology {
            virtual_origin_x: GetSystemMetrics(SM_XVIRTUALSCREEN),
            virtual_origin_y: GetSystemMetrics(SM_YVIRTUALSCREEN),
            virtual_width: GetSystemMetrics(SM_CXVIRTUALSCREEN),
            virtual_height: GetSystemMetrics(SM_CYVIRTUALSCREEN),
            monitors,
        }
    }
}

#[cfg(not(windows))]
pub fn enumerate_monitors() -> MonitorTopology {
    MonitorTopology {
        virtual_origin_x: 0,
        virtual_origin_y: 0,
        virtual_width: 0,
        virtual_height: 0,
        monitors: Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rect(x: i32, y: i32, width: i32, height: i32) -> Rect {
        Rect { x, y, width, height }
    }

    #[test]
    fn clip_rect_subtracts_negative_virtual_origin() {
        // Left monitor at x=-1920: a rect starting at physical -2000 clips to -1920.
        let clipped = clip_rect_to_virtual_desktop(rect(-2000, 10, 300, 100), (-1920, 0), (3840, 1080));
        assert_eq!(clipped, Some(rect(-1920, 10, 220, 100)));
    }

    #[test]
    fn clip_rect_clamps_right_and_bottom_edges() {
        let clipped = clip_rect_to_virtual_desktop(rect(100, 100, 500, 500), (-1920, 0), (3840, 1080));
        assert_eq!(clipped, Some(rect(100, 100, 500, 500)));
        // Left monitor at -1920 (1920 wide) plus a 3840-wide right monitor:
        // virtual desktop spans [-1920, 3840), so the right edge clamps at 3840.
        let clipped = clip_rect_to_virtual_desktop(rect(3700, 1000, 500, 500), (-1920, 0), (5760, 1080));
        assert_eq!(clipped, Some(rect(3700, 1000, 140, 80)));
    }

    #[test]
    fn clip_rect_returns_none_when_outside_or_degenerate() {
        assert_eq!(clip_rect_to_virtual_desktop(rect(-5000, 0, 100, 100), (-1920, 0), (3840, 1080)), None);
        assert_eq!(clip_rect_to_virtual_desktop(rect(0, 0, 10, 10), (0, 0), (0, 1080)), None);
        assert_eq!(clip_rect_to_virtual_desktop(rect(0, 0, 0, 10), (0, 0), (1920, 1080)), None);
        assert_eq!(clip_rect_to_virtual_desktop(rect(1920, 0, 10, 10), (0, 0), (1920, 1080)), None);
    }

    #[test]
    fn clip_rect_does_not_overflow_extreme_coordinates() {
        let clipped = clip_rect_to_virtual_desktop(
            rect(i32::MAX - 10, i32::MAX - 10, i32::MAX, i32::MAX),
            (i32::MIN, i32::MIN),
            (100, 100),
        );
        assert_eq!(clipped, None);
    }

    #[test]
    fn monitor_info_serializes_rc_work_as_camel_case_rect() {
        let info = MonitorInfo {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
            rc_work: rect(-1920, 0, 1920, 1040),
            primary: false,
            dpi_x: 120,
            dpi_y: 120,
            scale: 1.25,
        };
        let value = serde_json::to_value(&info).unwrap();
        assert_eq!(value["rcWork"]["x"], -1920);
        assert_eq!(value["rcWork"]["y"], 0);
        assert_eq!(value["rcWork"]["width"], 1920);
        assert_eq!(value["rcWork"]["height"], 1040);
        assert_eq!(value["scale"], 1.25);
    }
}
