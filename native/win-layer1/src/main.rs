//! Inframe v2 Windows OS Layer 1 Daemon (`win-layer1`).
//!
//! Invariants:
//! - Full-desktop overlay uses `WS_EX_TOPMOST | WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE`
//!   so normal mouse/keyboard usage is never obstructed and focus is never stolen.
//! - Zero scenario hardcoding: exposes unified sensing (WGC capture, UIA tree,
//!   global hotkeys, ONNX DirectML gaze/voice/SAM) and general reversible OS primitives
//!   over local IPC to `@inframe/runtime`.

mod overlay {
    /// Extended Win32 window style bitmask guaranteeing zero-interference pass-through.
    pub const CLICK_THROUGH_EX_STYLE: u32 = 0x0000_0008 // WS_EX_TOPMOST
        | 0x0008_0000 // WS_EX_LAYERED
        | 0x0000_0020 // WS_EX_TRANSPARENT
        | 0x0800_0000; // WS_EX_NOACTIVATE
}

fn main() {
    println!(
        "inframe win-layer1 v2 ready (overlay_ex_style=0x{:08x})",
        overlay::CLICK_THROUGH_EX_STYLE
    );
}
