//! Monitor topology enumeration (issue #75 multi-monitor foundation + coordinate debugging).
//!
//! Paint/capture coordinates are virtual-screen physical pixels; multi-monitor
//! arrangements make the virtual origin nonzero and per-monitor scale factors
//! differ. This RPC is the ground-truth probe for the whole coordinate story.

use serde::Serialize;

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MonitorInfo {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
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

#[cfg(windows)]
pub fn enumerate_monitors() -> MonitorTopology {
    use windows::Win32::Foundation::{LPARAM, RECT};
    use windows::Win32::Graphics::Gdi::{
        EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
    };
    use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MONITOR_DPI_TYPE};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
        SM_YVIRTUALSCREEN,
    };

    unsafe extern "system" fn enum_proc(
        monitor: HMONITOR,
        _hdc: HDC,
        _rect: *mut RECT,
        data: LPARAM,
    ) -> windows::core::BOOL {
        let out = &mut *(data.0 as *mut Vec<MonitorInfo>);
        let mut info: MONITORINFOEXW = std::mem::zeroed();
        info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
        if GetMonitorInfoW(monitor, &mut info.monitorInfo as *mut _ as *mut _).as_bool() {
            let rc = info.monitorInfo.rcMonitor;
            let mut dpi_x = 96u32;
            let mut dpi_y = 96u32;
            // MDT_EFFECTIVE_DPI = 0
            let _ = GetDpiForMonitor(monitor, MONITOR_DPI_TYPE(0), &mut dpi_x, &mut dpi_y);
            out.push(MonitorInfo {
                x: rc.left,
                y: rc.top,
                width: rc.right - rc.left,
                height: rc.bottom - rc.top,
                primary: (info.monitorInfo.dwFlags & 1) != 0, // MONITORINFOF_PRIMARY
                dpi_x,
                dpi_y,
                scale: dpi_x as f32 / 96.0,
            });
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
