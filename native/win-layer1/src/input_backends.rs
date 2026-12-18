//! System-level input injection backends (CUA standing requirement).
//!
//! Userland `SendInput`/`mouse_event`/`keybd_event` events carry the injected
//! flag at every userland observation point (LL hooks, `GetMessageExtraInfo`),
//! and hardened applications like WeChat reject or detect them. The
//! **Interception** backend injects through a kernel-mode KMDF filter driver in
//! the HID stack — the events arrive indistinguishable from real hardware input.
//!
//! Backend ladder in the act engine: UIA semantic actions (no input at all)
//! → Interception driver (kernel-level, undetectable) → tagged SendInput
//! (last resort, marked self-injection for the preemption hooks).
//!
//! The Interception userspace library (`interception.dll`, LGPL — dynamic
//! runtime loading only, never statically linked or vendored) is optional: the
//! backend reports `unavailable` when the DLL or the filter driver is absent.

#![allow(non_snake_case)]

#[cfg(windows)]
mod imp {
    use std::sync::atomic::{AtomicIsize, AtomicU8, Ordering};

    // Interception userspace ABI (interception.h, stable since 2012).
    type InterceptionContext = isize;
    type InterceptionDevice = i32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct InterceptionKeyStroke {
        code: u16,
        state: u16,
        information: u32,
    }

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct InterceptionMouseStroke {
        state: u16,
        flags: u16,
        rolling: i16,
        _pad: u16,
        x: i32,
        y: i32,
        information: u32,
    }

    #[repr(C)]
    union InterceptionStroke {
        key: InterceptionKeyStroke,
        mouse: InterceptionMouseStroke,
        raw: [u8; 20],
    }

    const KEY_DOWN: u16 = 0x00;
    const KEY_UP: u16 = 0x01;
    const KEY_E0: u16 = 0x02;

    const MOUSE_MOVE: u16 = 0x000;
    const MOUSE_LEFT_DOWN: u16 = 0x001;
    const MOUSE_LEFT_UP: u16 = 0x002;
    const MOUSE_RIGHT_DOWN: u16 = 0x004;
    const MOUSE_RIGHT_UP: u16 = 0x008;
    const MOUSE_MIDDLE_DOWN: u16 = 0x010;
    const MOUSE_MIDDLE_UP: u16 = 0x020;
    const MOVE_ABSOLUTE: u16 = 0x001;
    const MOUSE_WHEEL: u16 = 0x400;
    const MOUSE_HWHEEL: u16 = 0x800;

    type CreateContextFn = unsafe extern "system" fn() -> InterceptionContext;
    type DestroyContextFn = unsafe extern "system" fn(InterceptionContext);
    type SendFn = unsafe extern "system" fn(
        InterceptionContext,
        InterceptionDevice,
        *const InterceptionStroke,
        u32,
    ) -> i32;

    struct InterceptionApi {
        context: InterceptionContext,
        send: SendFn,
        destroy: DestroyContextFn,
    }

    // SAFETY: InterceptionContext/handles are opaque values; the API is
    // thread-safe per its documentation (each call may come from any thread).
    unsafe impl Send for InterceptionApi {}
    unsafe impl Sync for InterceptionApi {}

    /// 0 = unknown/not probed, 1 = available, 2 = unavailable.
    static STATE: AtomicU8 = AtomicU8::new(0);
    static API_CONTEXT: AtomicIsize = AtomicIsize::new(0);
    static API_SEND: AtomicIsize = AtomicIsize::new(0);
    static API_DESTROY: AtomicIsize = AtomicIsize::new(0);

    fn load_api() -> Option<InterceptionApi> {
        use windows::core::PCSTR;
        use windows::Win32::Foundation::FreeLibrary;
        use windows::Win32::System::LibraryLoader::{
            GetProcAddress, LoadLibraryExW, LOAD_LIBRARY_SEARCH_APPLICATION_DIR,
            LOAD_LIBRARY_SEARCH_SYSTEM32,
        };
        let name: Vec<u16> = "interception.dll\0".encode_utf16().collect();
        let module = unsafe {
            LoadLibraryExW(
                windows::core::PCWSTR(name.as_ptr()),
                None,
                LOAD_LIBRARY_SEARCH_APPLICATION_DIR | LOAD_LIBRARY_SEARCH_SYSTEM32,
            )
        }
        .ok()?;
        let proc = |symbol: &[u8]| unsafe {
            let addr = GetProcAddress(module, PCSTR(symbol.as_ptr()));
            if addr.is_none() {
                let _ = FreeLibrary(module);
            }
            addr.map(|f| f as isize)
        };
        let create: CreateContextFn =
            unsafe { std::mem::transmute(proc(b"interception_create_context\0")?) };
        let send: SendFn =
            unsafe { std::mem::transmute(proc(b"interception_send\0")?) };
        let destroy: DestroyContextFn =
            unsafe { std::mem::transmute(proc(b"interception_destroy_context\0")?) };
        let context = unsafe { create() };
        if context == 0 {
            // DLL present but the filter driver is not installed.
            unsafe { let _ = FreeLibrary(module); }
            return None;
        }
        Some(InterceptionApi {
            context,
            send,
            destroy,
        })
    }

    fn api() -> Option<&'static InterceptionApi> {
        match STATE.load(Ordering::Acquire) {
            1 => {}
            2 => return None,
            _ => {
                let state = match load_api() {
                    Some(api) => {
                        API_CONTEXT.store(api.context, Ordering::SeqCst);
                        API_SEND.store(api.send as isize, Ordering::SeqCst);
                        API_DESTROY.store(api.destroy as isize, Ordering::SeqCst);
                        // Leak the InterceptionApi — the context must live for the
                        // daemon lifetime anyway.
                        std::mem::forget(api);
                        1
                    }
                    None => 2,
                };
                if STATE
                    .compare_exchange(0, state, Ordering::AcqRel, Ordering::Acquire)
                    .is_err()
                {
                    // Another thread won the probe race; read its verdict.
                    return if STATE.load(Ordering::Acquire) == 1 {
                        api()
                    } else {
                        None
                    };
                }
                if state == 2 {
                    return None;
                }
            }
        }
        // Reconstruct the API from the leaked statics.
        static API: std::sync::OnceLock<InterceptionApi> = std::sync::OnceLock::new();
        Some(API.get_or_init(|| InterceptionApi {
            context: API_CONTEXT.load(Ordering::SeqCst),
            send: unsafe { std::mem::transmute(API_SEND.load(Ordering::SeqCst)) },
            destroy: unsafe { std::mem::transmute(API_DESTROY.load(Ordering::SeqCst)) },
        }))
    }

    /// True when the Interception filter driver is installed and the userspace
    /// library loaded successfully. Probed once per process.
    pub fn interception_available() -> bool {
        api().is_some()
    }

    fn send_mouse(stroke: InterceptionMouseStroke) -> Result<(), String> {
        let api = api().ok_or("interception backend unavailable")?;
        let stroke = InterceptionStroke { mouse: stroke };
        // Mouse devices are 11..20; device 11 is the aggregate first mouse.
        let sent = unsafe { (api.send)(api.context, 11, &stroke, 1) };
        if sent != 1 {
            return Err(format!("interception_send mouse returned {sent}"));
        }
        Ok(())
    }

    fn send_key(stroke: InterceptionKeyStroke) -> Result<(), String> {
        let api = api().ok_or("interception backend unavailable")?;
        let stroke = InterceptionStroke { key: stroke };
        // Keyboard devices are 1..10; device 1 is the aggregate first keyboard.
        let sent = unsafe { (api.send)(api.context, 1, &stroke, 1) };
        if sent != 1 {
            return Err(format!("interception_send keyboard returned {sent}"));
        }
        Ok(())
    }

    /// Absolute mouse move in virtual-screen coordinates (same space as the
    /// tagged SendInput path).
    pub fn interception_mouse_move(x: i32, y: i32) -> Result<(), String> {
        use windows::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
            SM_YVIRTUALSCREEN,
        };
        let (vx, vy, vw, vh) = unsafe {
            (
                GetSystemMetrics(SM_XVIRTUALSCREEN),
                GetSystemMetrics(SM_YVIRTUALSCREEN),
                GetSystemMetrics(SM_CXVIRTUALSCREEN),
                GetSystemMetrics(SM_CYVIRTUALSCREEN),
            )
        };
        if vw <= 0 || vh <= 0 {
            return Err("virtual screen metrics unavailable".into());
        }
        let norm_x = ((x - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32;
        let norm_y = ((y - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32;
        send_mouse(InterceptionMouseStroke {
            state: MOUSE_MOVE,
            flags: MOVE_ABSOLUTE,
            rolling: 0,
            _pad: 0,
            x: norm_x,
            y: norm_y,
            information: 0,
        })
    }

    /// Hardware-level wheel scroll at the current cursor position. `rolling` uses
    /// the WHEEL_DELTA (120) convention — positive is away-from-user.
    pub fn interception_scroll(dy: i32, dx: i32) -> Result<(), String> {
        if dy != 0 {
            send_mouse(InterceptionMouseStroke {
                state: MOUSE_WHEEL,
                flags: 0,
                rolling: dy.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
                _pad: 0,
                x: 0,
                y: 0,
                information: 0,
            })?;
        }
        if dx != 0 {
            send_mouse(InterceptionMouseStroke {
                state: MOUSE_HWHEEL,
                flags: 0,
                rolling: dx.clamp(i16::MIN as i32, i16::MAX as i32) as i16,
                _pad: 0,
                x: 0,
                y: 0,
                information: 0,
            })?;
        }
        Ok(())
    }

    /// Hardware-level click at the current cursor position.
    pub fn interception_click(button: &str) -> Result<(), String> {
        let (down, up) = match button {
            "left" => (MOUSE_LEFT_DOWN, MOUSE_LEFT_UP),
            "right" => (MOUSE_RIGHT_DOWN, MOUSE_RIGHT_UP),
            "middle" => (MOUSE_MIDDLE_DOWN, MOUSE_MIDDLE_UP),
            other => return Err(format!("unsupported mouse button: {other}")),
        };
        for state in [down, up] {
            send_mouse(InterceptionMouseStroke {
                state,
                flags: 0,
                rolling: 0,
                _pad: 0,
                x: 0,
                y: 0,
                information: 0,
            })?;
        }
        Ok(())
    }

    /// Hardware-level split button phase for drags: down or up only.
    pub fn interception_button(button: &str, down: bool) -> Result<(), String> {
        let state = match (button, down) {
            ("left", true) => MOUSE_LEFT_DOWN,
            ("left", false) => MOUSE_LEFT_UP,
            ("right", true) => MOUSE_RIGHT_DOWN,
            ("right", false) => MOUSE_RIGHT_UP,
            ("middle", true) => MOUSE_MIDDLE_DOWN,
            ("middle", false) => MOUSE_MIDDLE_UP,
            (other, _) => return Err(format!("unsupported mouse button: {other}")),
        };
        send_mouse(InterceptionMouseStroke {
            state,
            flags: 0,
            rolling: 0,
            _pad: 0,
            x: 0,
            y: 0,
            information: 0,
        })
    }

    /// Hardware-level key press (scan code). `scan` is the PS/2 set-1 scan code;
    /// `e0` marks extended keys (arrows, etc.).
    pub fn interception_key(scan: u16, e0: bool, up: bool) -> Result<(), String> {
        send_key(InterceptionKeyStroke {
            code: scan,
            state: (if up { KEY_UP } else { KEY_DOWN }) | (if e0 { KEY_E0 } else { 0 }),
            information: 0,
        })
    }

    /// ASCII text at hardware level through virtual-key → scan-code mapping.
    /// Returns the number of characters NOT representable at this level so the
    /// caller can fall back (CJK IME text has no scan codes).
    pub fn interception_text_ascii(text: &str) -> Result<usize, String> {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            MapVirtualKeyW, VkKeyScanW, MAPVK_VK_TO_VSC,
        };
        let mut skipped = 0usize;
        for ch in text.chars() {
            if !ch.is_ascii() {
                skipped += 1;
                continue;
            }
            // VkKeyScanW gives vk + shift state for the current layout.
            let packed: i16 = unsafe { VkKeyScanW(ch as u16) };
            if packed < 0 {
                skipped += 1;
                continue;
            }
            let vk = (packed & 0xff) as u16;
            let shift_needed = (packed >> 8) & 1 != 0;
            let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
            if scan == 0 {
                skipped += 1;
                continue;
            }
            if shift_needed {
                // Left Shift scan code 0x2A.
                send_key(InterceptionKeyStroke { code: 0x2A, state: KEY_DOWN, information: 0 })?;
            }
            send_key(InterceptionKeyStroke { code: scan, state: KEY_DOWN, information: 0 })?;
            send_key(InterceptionKeyStroke { code: scan, state: KEY_UP, information: 0 })?;
            if shift_needed {
                send_key(InterceptionKeyStroke { code: 0x2A, state: KEY_UP, information: 0 })?;
            }
        }
        Ok(skipped)
    }
}

#[cfg(windows)]
pub use imp::*;

#[cfg(not(windows))]
mod imp {
    pub fn interception_available() -> bool {
        false
    }
    pub fn interception_scroll(_dy: i32, _dx: i32) -> Result<(), String> {
        Err("not windows".into())
    }
    pub fn interception_button(_button: &str, _down: bool) -> Result<(), String> {
        Err("not windows".into())
    }
    pub fn interception_mouse_move(_x: i32, _y: i32) -> Result<(), String> {
        Err("not windows".into())
    }
    pub fn interception_click(_button: &str) -> Result<(), String> {
        Err("not windows".into())
    }
    pub fn interception_key(_scan: u16, _e0: bool, _up: bool) -> Result<(), String> {
        Err("not windows".into())
    }
    pub fn interception_text_ascii(_text: &str) -> Result<usize, String> {
        Err("not windows".into())
    }
}

#[cfg(not(windows))]
pub use imp::*;
