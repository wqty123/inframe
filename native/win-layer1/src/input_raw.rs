//! Physical human-priority override & panic-stop detector (M2-3, Skydive safety semantics).
//!
//! Uses `LLMHF_INJECTED` / Raw Input device origin so that synthetic agent pointer moves
//! never falsely trigger human override, while any real physical mouse delta >= threshold
//! immediately yields control back to the user.
//!
//! Windows integration:
//! * `LowLevelHooks` installs `WH_MOUSE_LL` + `WH_KEYBOARD_LL` via `SetWindowsHookExW`;
//!   the callbacks feed [`HookInputProcessor`] and queue [`OverrideSignal`]s.
//! * `RawInputWindow` creates a message-only window and registers mouse/keyboard Raw Input
//!   with `RIDEV_INPUTSINK`; `WM_INPUT` reports are parsed into the same processor.
//! Both are cleanly uninstalled on drop.

use std::collections::VecDeque;

/// Virtual-key code for Escape (`VK_ESCAPE`).
pub const VK_ESCAPE: u16 = 0x1B;
/// `LLMHF_INJECTED` flag on `MSLLHOOKSTRUCT.flags`.
pub const LLMHF_INJECTED: u32 = 0x0000_0001;
/// `LLKHF_INJECTED` flag on `KBDLLHOOKSTRUCT.flags`.
pub const LLKHF_INJECTED: u32 = 0x0000_0010;
/// `MOUSE_MOVE_ABSOLUTE` flag in `RAWMOUSE.usFlags`.
pub const MOUSE_MOVE_ABSOLUTE: u16 = 0x0001;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OverrideSignal {
    None,
    PhysicalPointerTakeover { dx: i32, dy: i32 },
    DoubleEscPanicStop { interval_ms: u64 },
}

pub struct PhysicalOverrideDetector {
    pub pointer_threshold_px: i32,
    pub double_esc_window_ms: u64,
    last_esc_ts_ms: Option<u64>,
}

impl Default for PhysicalOverrideDetector {
    fn default() -> Self {
        Self {
            pointer_threshold_px: 6,
            double_esc_window_ms: 300,
            last_esc_ts_ms: None,
        }
    }
}

impl PhysicalOverrideDetector {
    pub fn on_pointer_move(&self, dx: i32, dy: i32, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if dx.abs() >= self.pointer_threshold_px || dy.abs() >= self.pointer_threshold_px {
            OverrideSignal::PhysicalPointerTakeover { dx, dy }
        } else {
            OverrideSignal::None
        }
    }

    pub fn on_esc_keydown(&mut self, ts_ms: u64, is_injected: bool) -> OverrideSignal {
        if is_injected {
            return OverrideSignal::None;
        }
        if let Some(prev) = self.last_esc_ts_ms {
            let delta = ts_ms.saturating_sub(prev);
            if delta <= self.double_esc_window_ms {
                self.last_esc_ts_ms = None;
                return OverrideSignal::DoubleEscPanicStop { interval_ms: delta };
            }
        }
        self.last_esc_ts_ms = Some(ts_ms);
        OverrideSignal::None
    }

    pub fn reset(&mut self) {
        self.last_esc_ts_ms = None;
    }
}

/// Stateful processor shared by the low-level hooks and Raw Input paths.
pub struct HookInputProcessor {
    pub detector: PhysicalOverrideDetector,
    last_pointer: Option<(i32, i32)>,
}

impl Default for HookInputProcessor {
    fn default() -> Self {
        Self {
            detector: PhysicalOverrideDetector::default(),
            last_pointer: None,
        }
    }
}

impl HookInputProcessor {
    pub fn new() -> Self {
        Self::default()
    }

    /// Processes an absolute pointer position from `WH_MOUSE_LL`.
    /// Injected (synthetic) positions update the reference point but never emit
    /// a takeover signal, so a later physical nudge is measured against its true
    /// physical neighbour instead of the agent-controlled jump.
    pub fn on_pointer_position(&mut self, x: i32, y: i32, is_injected: bool) -> OverrideSignal {
        let previous = self.last_pointer.replace((x, y));
        if is_injected {
            return OverrideSignal::None;
        }
        let Some((last_x, last_y)) = previous else {
            return OverrideSignal::None;
        };
        let dx = x.saturating_sub(last_x);
        let dy = y.saturating_sub(last_y);
        self.detector.on_pointer_move(dx, dy, false)
    }

    /// Processes a relative physical mouse delta (Raw Input relative mode).
    pub fn on_relative_pointer_delta(&mut self, dx: i32, dy: i32, is_injected: bool) -> OverrideSignal {
        if !is_injected {
            if let Some((last_x, last_y)) = self.last_pointer {
                self.last_pointer = Some((last_x.saturating_add(dx), last_y.saturating_add(dy)));
            }
        }
        self.detector.on_pointer_move(dx, dy, is_injected)
    }

    /// Processes a keyboard event; only non-injected Escape keydowns count.
    pub fn on_key_event(
        &mut self,
        virtual_key: u16,
        key_up: bool,
        ts_ms: u64,
        is_injected: bool,
    ) -> OverrideSignal {
        if key_up || virtual_key != VK_ESCAPE {
            return OverrideSignal::None;
        }
        self.detector.on_esc_keydown(ts_ms, is_injected)
    }

    pub fn reset(&mut self) {
        self.detector.reset();
        self.last_pointer = None;
    }
}

/// Parsed `RAWMOUSE` report (little-endian, aligned layout, 24 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawMouseReport {
    pub flags: u16,
    pub button_flags: u16,
    pub last_x: i32,
    pub last_y: i32,
}

/// Parses the data section of a `RAWINPUT` mouse report.
/// Layout matches `RAWMOUSE`: usFlags@0, ulButtons@4 (button flags @4), ulRawButtons@8,
/// lLastX@12, lLastY@16, ulExtraInformation@20.
pub fn parse_raw_mouse_report(report: &[u8]) -> Option<RawMouseReport> {
    if report.len() < 24 {
        return None;
    }
    let flags = u16::from_le_bytes([report[0], report[1]]);
    let button_flags = u16::from_le_bytes([report[4], report[5]]);
    let last_x = i32::from_le_bytes([report[12], report[13], report[14], report[15]]);
    let last_y = i32::from_le_bytes([report[16], report[17], report[18], report[19]]);
    Some(RawMouseReport {
        flags,
        button_flags,
        last_x,
        last_y,
    })
}

/// Parsed `RAWKEYBOARD` report (16 bytes).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RawKeyboardReport {
    pub make_code: u16,
    pub flags: u16,
    pub virtual_key: u16,
    pub message: u16,
}

/// Parses the data section of a `RAWINPUT` keyboard report.
/// Layout matches `RAWKEYBOARD`: MakeCode@0, Flags@2, Reserved@4, VKey@6, Message@8,
/// ExtraInformation@12.
pub fn parse_raw_keyboard_report(report: &[u8]) -> Option<RawKeyboardReport> {
    if report.len() < 16 {
        return None;
    }
    Some(RawKeyboardReport {
        make_code: u16::from_le_bytes([report[0], report[1]]),
        flags: u16::from_le_bytes([report[2], report[3]]),
        virtual_key: u16::from_le_bytes([report[6], report[7]]),
        message: u16::from_le_bytes([report[8], report[9]]),
    })
}

/// Bounds a signal queue (drop-oldest) so a stuck consumer cannot grow memory.
pub struct SignalQueue {
    capacity: usize,
    queue: VecDeque<OverrideSignal>,
    dropped: u64,
}

impl SignalQueue {
    pub fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            queue: VecDeque::new(),
            dropped: 0,
        }
    }

    pub fn push(&mut self, signal: OverrideSignal) {
        if signal == OverrideSignal::None {
            return;
        }
        if self.queue.len() == self.capacity {
            self.queue.pop_front();
            self.dropped += 1;
        }
        self.queue.push_back(signal);
    }

    pub fn drain(&mut self) -> Vec<OverrideSignal> {
        self.queue.drain(..).collect()
    }

    pub fn len(&self) -> usize {
        self.queue.len()
    }

    pub fn is_empty(&self) -> bool {
        self.queue.is_empty()
    }

    pub fn dropped_count(&self) -> u64 {
        self.dropped
    }
}

#[cfg(windows)]
mod win_hooks {
    use super::*;
    use std::ffi::c_void;
    use std::sync::{Mutex, OnceLock};
    use windows::core::{w, PCWSTR};
    use windows::Win32::Foundation::{
        GetLastError, HINSTANCE, HMODULE, HWND, LPARAM, LRESULT, WPARAM, ERROR_CLASS_ALREADY_EXISTS,
        ERROR_SUCCESS,
    };
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::{
        GetRawInputData, RegisterRawInputDevices, HRAWINPUT, RAWINPUTDEVICE, RAWINPUTHEADER,
        RIDEV_INPUTSINK, RID_INPUT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, CreateWindowExW, DefWindowProcW, DestroyWindow, RegisterClassExW,
        SetLastError, SetWindowsHookExW, UnhookWindowsHookEx, UnregisterClassW, HHOOK,
        KBDLLHOOKSTRUCT, LLKHF_INJECTED as WIN_LLKHF_INJECTED, LLMHF_INJECTED as WIN_LLMHF_INJECTED,
        MSLLHOOKSTRUCT, WH_KEYBOARD_LL, WH_MOUSE_LL, WINDOW_EX_STYLE, WINDOW_STYLE, WNDCLASSEXW,
        WM_INPUT, WM_KEYDOWN, WM_KEYUP, WM_MOUSEMOVE, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    struct SharedHooks {
        processor: HookInputProcessor,
        signals: SignalQueue,
    }

    static SHARED: OnceLock<Mutex<SharedHooks>> = OnceLock::new();

    fn shared() -> &'static Mutex<SharedHooks> {
        SHARED.get_or_init(|| {
            Mutex::new(SharedHooks {
                processor: HookInputProcessor::new(),
                signals: SignalQueue::new(32),
            })
        })
    }

    fn with_shared<T>(f: impl FnOnce(&mut SharedHooks) -> T) -> T {
        let mut guard = shared().lock().unwrap_or_else(|e| e.into_inner());
        f(&mut guard)
    }

    unsafe extern "system" fn mouse_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 && wparam.0 as u32 == WM_MOUSEMOVE {
            let info = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let injected = (info.flags & WIN_LLMHF_INJECTED) != 0;
            with_shared(|shared| {
                let signal = shared.processor.on_pointer_position(info.pt.x, info.pt.y, injected);
                shared.signals.push(signal);
            });
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    unsafe extern "system" fn keyboard_hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let injected = (info.flags.0 & WIN_LLKHF_INJECTED.0) != 0;
            let message = wparam.0 as u32;
            let key_up = message == WM_KEYUP || message == WM_SYSKEYUP;
            let key_down = message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
            if key_down || key_up {
                let virtual_key = info.vkCode as u16;
                let ts_ms = info.time as u64;
                with_shared(|shared| {
                    let signal = shared
                        .processor
                        .on_key_event(virtual_key, key_up, ts_ms, injected);
                    shared.signals.push(signal);
                });
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    /// Installed `WH_MOUSE_LL` + `WH_KEYBOARD_LL` hooks. Uninstalls on drop.
    pub struct LowLevelHooks {
        mouse: HHOOK,
        keyboard: HHOOK,
    }

    // HHOOK is a raw handle; uninstall happens on the owning thread.
    unsafe impl Send for LowLevelHooks {}

    impl LowLevelHooks {
        pub fn install() -> Result<Self, String> {
            let module: HMODULE =
                GetModuleHandleW(None).map_err(|e| format!("GetModuleHandleW failed: {e}"))?;
            let hinstance = HINSTANCE(module.0);
            let mouse = unsafe { SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook_proc), Some(hinstance), 0) }
                .map_err(|e| format!("SetWindowsHookExW(WH_MOUSE_LL) failed: {e}"))?;
            match unsafe {
                SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook_proc), Some(hinstance), 0)
            } {
                Ok(keyboard) => Ok(Self { mouse, keyboard }),
                Err(err) => {
                    unsafe {
                        let _ = UnhookWindowsHookEx(mouse);
                    }
                    Err(format!("SetWindowsHookExW(WH_KEYBOARD_LL) failed: {err}"))
                }
            }
        }

        /// Drains queued override signals (bounded drop-oldest queue).
        pub fn drain_signals() -> Vec<OverrideSignal> {
            with_shared(|shared| shared.signals.drain())
        }

        /// Resets the shared detector (e.g. after a panic stop or session end).
        pub fn reset_detector() {
            with_shared(|shared| {
                shared.processor.reset();
                let _ = shared.signals.drain();
            });
        }
    }

    impl Drop for LowLevelHooks {
        fn drop(&mut self) {
            unsafe {
                if !self.mouse.is_invalid() {
                    let _ = UnhookWindowsHookEx(self.mouse);
                }
                if !self.keyboard.is_invalid() {
                    let _ = UnhookWindowsHookEx(self.keyboard);
                }
            }
        }
    }

    const RAW_INPUT_CLASS: PCWSTR = w!("InframeRawInputWindow");

    unsafe extern "system" fn raw_input_wndproc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
    ) -> LRESULT {
        if msg == WM_INPUT {
            let mut buffer = [0u8; 128];
            let mut size = buffer.len() as u32;
            let header_size = std::mem::size_of::<RAWINPUTHEADER>() as u32;
            let read = GetRawInputData(
                HRAWINPUT(lparam.0 as *mut c_void),
                RID_INPUT,
                Some(buffer.as_mut_ptr() as *mut c_void),
                &mut size,
                header_size,
            );
            if read != u32::MAX && read >= header_size {
                let length = (read as usize).min(buffer.len());
                let header =
                    std::ptr::read_unaligned(buffer.as_ptr() as *const RAWINPUTHEADER);
                // RAWINPUT data section starts immediately after the header padding:
                // dwType: u32, dwSize: u32, hDevice: HANDLE, wParam: WPARAM.
                let data_offset = if cfg!(target_pointer_width = "64") { 24 } else { 16 };
                if data_offset < length {
                    let data = &buffer[data_offset..length];
                    with_shared(|shared| match header.dwType {
                        0 => {
                            if let Some(mouse) = parse_raw_mouse_report(data) {
                                if mouse.flags & MOUSE_MOVE_ABSOLUTE == 0 {
                                    let signal = shared.processor.on_relative_pointer_delta(
                                        mouse.last_x,
                                        mouse.last_y,
                                        false,
                                    );
                                    shared.signals.push(signal);
                                }
                            }
                        }
                        1 => {
                            let key_down = (0x0100..=0x0104).contains(&(wparam.0 & 0xFFFF));
                            let _ = key_down;
                            if let Some(keyboard) = parse_raw_keyboard_report(data) {
                                let message = keyboard.message as u32;
                                let key_up =
                                    message == WM_KEYUP || message == WM_SYSKEYUP;
                                let key_down =
                                    message == WM_KEYDOWN || message == WM_SYSKEYDOWN;
                                if key_up || key_down {
                                    // Raw Input carries no injected flag; synthetic events are
                                    // filtered by the low-level hook path instead.
                                    let signal = shared.processor.on_key_event(
                                        keyboard.virtual_key,
                                        key_up,
                                        0,
                                        false,
                                    );
                                    shared.signals.push(signal);
                                }
                            }
                        }
                        _ => {}
                    });
                }
            }
            return LRESULT(0);
        }
        DefWindowProcW(hwnd, msg, wparam, lparam)
    }

    /// Message-only window with mouse + keyboard Raw Input registered
    /// (`RIDEV_INPUTSINK` so input is delivered even without focus).
    pub struct RawInputWindow {
        hwnd: HWND,
        hinstance: HINSTANCE,
        class_registered: bool,
    }

    unsafe impl Send for RawInputWindow {}

    impl RawInputWindow {
        pub fn register() -> Result<Self, String> {
            unsafe {
                let module: HMODULE =
                    GetModuleHandleW(None).map_err(|e| format!("GetModuleHandleW failed: {e}"))?;
                let hinstance = HINSTANCE(module.0);
                let wc = WNDCLASSEXW {
                    cbSize: std::mem::size_of::<WNDCLASSEXW>() as u32,
                    style: 0,
                    lpfnWndProc: Some(raw_input_wndproc),
                    cbClsExtra: 0,
                    cbWndExtra: 0,
                    hInstance: hinstance,
                    hIcon: Default::default(),
                    hCursor: Default::default(),
                    hbrBackground: Default::default(),
                    lpszMenuName: PCWSTR::null(),
                    lpszClassName: RAW_INPUT_CLASS,
                    hIconSm: Default::default(),
                };
                SetLastError(ERROR_SUCCESS);
                let atom = RegisterClassExW(&wc);
                let class_registered = if atom == 0 {
                    let err = GetLastError();
                    if err == ERROR_CLASS_ALREADY_EXISTS {
                        false
                    } else {
                        return Err(format!("RegisterClassExW(raw input) failed: win32={}", err.0));
                    }
                } else {
                    true
                };
                let hwnd = match CreateWindowExW(
                    WINDOW_EX_STYLE(0),
                    RAW_INPUT_CLASS,
                    w!("inframe raw input"),
                    WINDOW_STYLE(0),
                    0,
                    0,
                    0,
                    0,
                    Some(HWND_MESSAGE),
                    None,
                    Some(hinstance),
                    None,
                ) {
                    Ok(hwnd) => hwnd,
                    Err(err) => {
                        if class_registered {
                            let _ = UnregisterClassW(RAW_INPUT_CLASS, hinstance);
                        }
                        return Err(format!("CreateWindowExW(raw input message-only) failed: {err}"));
                    }
                };
                let devices = [
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x02, // mouse
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x06, // keyboard
                        dwFlags: RIDEV_INPUTSINK,
                        hwndTarget: hwnd,
                    },
                ];
                if let Err(err) = RegisterRawInputDevices(&devices, std::mem::size_of::<RAWINPUTDEVICE>() as u32) {
                    let _ = DestroyWindow(hwnd);
                    if class_registered {
                        let _ = UnregisterClassW(RAW_INPUT_CLASS, hinstance);
                    }
                    return Err(format!("RegisterRawInputDevices failed: {err}"));
                }
                Ok(Self {
                    hwnd,
                    hinstance,
                    class_registered,
                })
            }
        }

        pub fn hwnd_raw(&self) -> isize {
            self.hwnd.0 as isize
        }
    }

    impl Drop for RawInputWindow {
        fn drop(&mut self) {
            unsafe {
                // Unregister Raw Input before destroying the target window.
                let devices = [
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x02,
                        dwFlags: windows::Win32::UI::Input::RIDEV_REMOVE,
                        hwndTarget: HWND::default(),
                    },
                    RAWINPUTDEVICE {
                        usUsagePage: 0x01,
                        usUsage: 0x06,
                        dwFlags: windows::Win32::UI::Input::RIDEV_REMOVE,
                        hwndTarget: HWND::default(),
                    },
                ];
                let _ = RegisterRawInputDevices(&devices, std::mem::size_of::<RAWINPUTDEVICE>() as u32);
                if !self.hwnd.0.is_null() {
                    let _ = DestroyWindow(self.hwnd);
                }
                if self.class_registered {
                    let _ = UnregisterClassW(RAW_INPUT_CLASS, self.hinstance);
                }
            }
        }
    }
}

#[cfg(windows)]
pub use win_hooks::{LowLevelHooks, RawInputWindow};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detector_ignores_injected_and_honours_threshold() {
        let detector = PhysicalOverrideDetector::default();
        assert_eq!(detector.on_pointer_move(50, 50, true), OverrideSignal::None);
        assert_eq!(detector.on_pointer_move(5, -5, false), OverrideSignal::None);
        assert_eq!(
            detector.on_pointer_move(6, 0, false),
            OverrideSignal::PhysicalPointerTakeover { dx: 6, dy: 0 }
        );
        assert_eq!(
            detector.on_pointer_move(0, -10, false),
            OverrideSignal::PhysicalPointerTakeover { dx: 0, dy: -10 }
        );
    }

    #[test]
    fn double_escape_within_window_triggers_panic_stop() {
        let mut detector = PhysicalOverrideDetector::default();
        assert_eq!(detector.on_esc_keydown(1_000, false), OverrideSignal::None);
        assert_eq!(
            detector.on_esc_keydown(1_180, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 180 }
        );
        // Consumed: a third Esc starts a new sequence.
        assert_eq!(detector.on_esc_keydown(1_250, false), OverrideSignal::None);
        assert_eq!(
            detector.on_esc_keydown(1_251, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 1 }
        );
    }

    #[test]
    fn double_escape_outside_window_or_injected_never_triggers() {
        let mut detector = PhysicalOverrideDetector::default();
        assert_eq!(detector.on_esc_keydown(0, false), OverrideSignal::None);
        assert_eq!(detector.on_esc_keydown(5_000, false), OverrideSignal::None);
        assert_eq!(detector.on_esc_keydown(5_100, true), OverrideSignal::None);
        assert_eq!(
            detector.on_esc_keydown(5_200, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 200 }
        );

        // Exactly at the window boundary still triggers; one ms later does not.
        let mut boundary = PhysicalOverrideDetector::default();
        assert_eq!(boundary.on_esc_keydown(100, false), OverrideSignal::None);
        assert_eq!(
            boundary.on_esc_keydown(400, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 300 }
        );
        let mut outside = PhysicalOverrideDetector::default();
        assert_eq!(outside.on_esc_keydown(100, false), OverrideSignal::None);
        assert_eq!(outside.on_esc_keydown(401, false), OverrideSignal::None);
        assert_eq!(
            outside.on_esc_keydown(402, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 1 }
        );
    }

    #[test]
    fn processor_measures_physical_delta_across_injected_movement() {
        let mut processor = HookInputProcessor::new();
        // First physical sample only establishes the origin.
        assert_eq!(processor.on_pointer_position(100, 100, false), OverrideSignal::None);
        // Agent moves the cursor synthetically: no takeover signal, but reference updates.
        assert_eq!(processor.on_pointer_position(900, 900, true), OverrideSignal::None);
        // A small physical nudge near the agent position is below threshold.
        assert_eq!(processor.on_pointer_position(902, 900, false), OverrideSignal::None);
        // A real physical move of 12 px yields control back to the user.
        assert_eq!(
            processor.on_pointer_position(914, 900, false),
            OverrideSignal::PhysicalPointerTakeover { dx: 12, dy: 0 }
        );
        // Injected jumps are always ignored, even when large.
        assert_eq!(processor.on_pointer_position(5_000, 5_000, true), OverrideSignal::None);
    }

    #[test]
    fn processor_keyboard_only_triggers_on_non_injected_escape_down() {
        let mut processor = HookInputProcessor::new();
        assert_eq!(processor.on_key_event(VK_ESCAPE, true, 10, false), OverrideSignal::None);
        assert_eq!(processor.on_key_event(VK_ESCAPE, false, 100, true), OverrideSignal::None);
        assert_eq!(processor.on_key_event(b'A', false, 100, false), OverrideSignal::None);
        assert_eq!(processor.on_key_event(VK_ESCAPE, false, 100, false), OverrideSignal::None);
        assert_eq!(processor.on_key_event(VK_ESCAPE, true, 150, false), OverrideSignal::None);
        assert_eq!(
            processor.on_key_event(VK_ESCAPE, false, 160, false),
            OverrideSignal::DoubleEscPanicStop { interval_ms: 60 }
        );
        processor.reset();
        assert_eq!(processor.on_key_event(VK_ESCAPE, false, 170, false), OverrideSignal::None);
    }

    #[test]
    fn relative_pointer_delta_ignores_injected_reports() {
        let mut processor = HookInputProcessor::new();
        assert_eq!(processor.on_relative_pointer_delta(20, 0, true), OverrideSignal::None);
        assert_eq!(processor.on_relative_pointer_delta(2, 0, false), OverrideSignal::None);
        assert_eq!(
            processor.on_relative_pointer_delta(0, -8, false),
            OverrideSignal::PhysicalPointerTakeover { dx: 0, dy: -8 }
        );
    }

    #[test]
    fn raw_mouse_report_parses_relative_deltas() {
        let mut bytes = [0u8; 24];
        bytes[0..2].copy_from_slice(&0u16.to_le_bytes()); // relative movement
        bytes[4..6].copy_from_slice(&0x0001u16.to_le_bytes()); // left button
        bytes[12..16].copy_from_slice(&(-14i32).to_le_bytes());
        bytes[16..20].copy_from_slice(&(9i32).to_le_bytes());
        let report = parse_raw_mouse_report(&bytes).expect("parse report");
        assert_eq!(report.flags & MOUSE_MOVE_ABSOLUTE, 0);
        assert_eq!(report.button_flags, 1);
        assert_eq!(report.last_x, -14);
        assert_eq!(report.last_y, 9);
        // Absolute-mode flag is surfaced for the caller to skip coordinate deltas.
        bytes[0..2].copy_from_slice(&1u16.to_le_bytes());
        assert_eq!(parse_raw_mouse_report(&bytes).unwrap().flags & MOUSE_MOVE_ABSOLUTE, 1);
        // Short buffers fail closed.
        assert!(parse_raw_mouse_report(&bytes[..23]).is_none());
        assert!(parse_raw_mouse_report(&[]).is_none());
    }

    #[test]
    fn raw_keyboard_report_parses_escape_key_events() {
        let mut bytes = [0u8; 16];
        bytes[0..2].copy_from_slice(&0x0001u16.to_le_bytes());
        bytes[6..8].copy_from_slice(&VK_ESCAPE.to_le_bytes());
        bytes[8..10].copy_from_slice(&0x0100u16.to_le_bytes()); // WM_KEYDOWN
        let report = parse_raw_keyboard_report(&bytes).expect("parse report");
        assert_eq!(report.virtual_key, VK_ESCAPE);
        assert_eq!(report.message, 0x0100);
        assert_eq!(report.make_code, 1);
        assert!(parse_raw_keyboard_report(&bytes[..15]).is_none());
    }

    #[test]
    fn signal_queue_is_bounded_drop_oldest_and_ignores_none() {
        let mut queue = SignalQueue::new(2);
        queue.push(OverrideSignal::None);
        assert!(queue.is_empty());
        queue.push(OverrideSignal::DoubleEscPanicStop { interval_ms: 1 });
        queue.push(OverrideSignal::DoubleEscPanicStop { interval_ms: 2 });
        queue.push(OverrideSignal::DoubleEscPanicStop { interval_ms: 3 });
        assert_eq!(queue.len(), 2);
        assert_eq!(queue.dropped_count(), 1);
        assert_eq!(
            queue.drain(),
            vec![
                OverrideSignal::DoubleEscPanicStop { interval_ms: 2 },
                OverrideSignal::DoubleEscPanicStop { interval_ms: 3 }
            ]
        );
        assert!(queue.is_empty());
    }

    #[cfg(windows)]
    #[test]
    fn low_level_hooks_and_raw_input_install_and_uninstall_cleanly() {
        use std::sync::Mutex;
        static LOCK: Mutex<()> = Mutex::new(());
        let _guard = LOCK.lock().unwrap_or_else(|e| e.into_inner());

        LowLevelHooks::reset_detector();
        let hooks = LowLevelHooks::install().expect("install WH_MOUSE_LL + WH_KEYBOARD_LL");
        drop(hooks);

        let raw_input = RawInputWindow::register().expect("register raw input on message-only window");
        assert_ne!(raw_input.hwnd_raw(), 0);
        drop(raw_input);

        // Hooks can be reinstalled after cleanup.
        let hooks_again = LowLevelHooks::install().expect("reinstall low-level hooks");
        drop(hooks_again);
        LowLevelHooks::reset_detector();
    }
}
