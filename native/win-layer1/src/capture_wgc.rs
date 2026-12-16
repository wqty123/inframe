//! Windows.Graphics.Capture (WGC) frame acquisition & dirty-tile handoff contract.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone)]
pub struct CapturedFrameMeta {
    pub frame_seq: u64,
    pub timestamp_qpc_us: u64,
    pub width: u32,
    pub height: u32,
    pub dirty_rects: Vec<DirtyRect>,
}

/// Captures target HWND or HMONITOR into a D3D11 texture pool without capturing
/// inframe's own `WDA_EXCLUDEFROMCAPTURE` overlay surface.
pub trait WgcCaptureSession {
    fn start_window_capture(&mut self, hwnd_raw: isize) -> Result<(), String>;
    fn start_monitor_capture(&mut self, hmonitor_raw: isize) -> Result<(), String>;
    fn poll_latest_frame(&mut self) -> Option<CapturedFrameMeta>;
    fn stop(&mut self);
}
