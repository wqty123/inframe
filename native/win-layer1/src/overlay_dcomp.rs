//! DirectComposition click-through overlay with capture-exclusion safety guard.
//!
//! Reference: Windows `SetWindowDisplayAffinity(hwnd, WDA_EXCLUDEFROMCAPTURE)` (`0x00000011`)
//! requires Windows 10 Version 2004 (Build 19041) or later. On older builds, the OS silently
//! degrades to `WDA_MONITOR` (solid black rectangle in captures), which breaks OCR & WGC feedback
//! loops. Therefore we fail-closed with an explicit diagnostic on builds < 19041.

pub const WDA_EXCLUDEFROMCAPTURE: u32 = 0x0000_0011;
pub const MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION: u32 = 19041;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OverlayWindowConfig {
    pub click_through: bool,
    pub topmost: bool,
    pub exclude_from_capture: bool,
    pub tool_window: bool,
    pub no_activate: bool,
}

impl Default for OverlayWindowConfig {
    fn default() -> Self {
        Self {
            click_through: true,
            topmost: true,
            exclude_from_capture: true,
            tool_window: true,
            no_activate: true,
        }
    }
}

pub fn verify_wda_excludefromcapture_support(os_build_number: u32) -> Result<(), String> {
    if os_build_number < MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION {
        return Err(format!(
            "Windows build {os_build_number} < {MIN_WINDOWS_BUILD_FOR_CAPTURE_EXCLUSION}: \
             WDA_EXCLUDEFROMCAPTURE is unavailable and would degrade to black-box WDA_MONITOR"
        ));
    }
    Ok(())
}

/// Lifecycle contract: whenever the overlay HWND is recreated (DPI change, display reset,
/// fullscreen transition), `reapply_display_affinity` MUST be called immediately before
/// resuming WGC capture frames.
pub trait DirectCompositionOverlay {
    fn create_window(&mut self, config: OverlayWindowConfig) -> Result<(), String>;
    fn reapply_display_affinity(&mut self) -> Result<(), String>;
    fn set_click_through(&mut self, enabled: bool) -> Result<(), String>;
    fn destroy(&mut self);
}
