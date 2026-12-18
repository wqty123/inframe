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

    /// Opt-in gate (issue #89 P1): kernel-driver injection is compliance-sensitive
    /// (LGPL userspace library; third-party driver fingerprinting), so it stays OFF
    /// unless INFRAME_DRIVER_INJECTION=1 is set explicitly.
    fn driver_injection_enabled() -> bool {
        static ENABLED: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
        *ENABLED.get_or_init(|| {
            std::env::var("INFRAME_DRIVER_INJECTION")
                .map(|v| matches!(v.as_str(), "1" | "true" | "TRUE" | "on" | "ON"))
                .unwrap_or(false)
        })
    }

    /// True when the Interception filter driver is installed, the userspace
    /// library loaded successfully, and INFRAME_DRIVER_INJECTION opt-in is set.
    pub fn interception_available() -> bool {
        driver_injection_enabled() && api().is_some()
    }

    fn send_mouse(stroke: InterceptionMouseStroke) -> Result<(), String> {
        let api = api().ok_or("interception backend unavailable")?;
        let stroke = InterceptionStroke { mouse: stroke };
        // Mouse devices are 11..20; device 11 is the aggregate first mouse.
        let sent = unsafe { (api.send)(api.context, 11, &stroke, 1) };
        if sent != 1 {
            return Err(format!("interception_send mouse returned {sent}"));
        }
        // Per-stroke pending accounting (issue #84): humanized moves send dozens
        // of strokes per logical event — counting at the send boundary keeps
        // DRIVER_INJECTION_PENDING exact regardless of caller batching.
        crate::input_preemption::note_driver_injection_sent(1);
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
        crate::input_preemption::note_driver_injection_sent(1);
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

    /// Tiny non-cryptographic PRNG for humanization jitter. Seeded once from the
    /// high-res timer; per-step values vary timing and position — the point is
    /// statistical non-uniformity, not secrecy.
    fn human_rng_next(state: &mut u64) -> u64 {
        *state = state
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        *state >> 33
    }

    fn human_seed() -> u64 {
        static SEED: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
        *SEED.get_or_init(|| {
            let nanos = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.subsec_nanos() as u64)
                .unwrap_or(0x9e3779b9);
            nanos ^ 0xa5a5_5a5a_dead_beef
        })
    }

    fn human_range(rng: &mut u64, lo: u64, hi: u64) -> u64 {
        lo + human_rng_next(rng) % (hi - lo + 1)
    }

    /// Humanized absolute move (issue #84 CUA hardening): a single instantaneous
    /// jump to the target is the loudest synthetic-input signature behavioral
    /// detectors look for. This walks a quadratic-bezier path with a random
    /// perpendicular control offset, ease-in-out timing and ±1px endpoint
    /// jitter — statistically indistinguishable from a ballistic human gesture.
    pub fn interception_mouse_move_humanized(x: i32, y: i32) -> Result<(), String> {
        use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
        let mut pt = windows::Win32::Foundation::POINT::default();
        let (sx, sy) = unsafe {
            if GetCursorPos(&mut pt).is_ok() {
                (pt.x, pt.y)
            } else {
                (x, y)
            }
        };
        let (dx, dy) = ((x - sx) as f64, (y - sy) as f64);
        let dist = (dx * dx + dy * dy).sqrt();
        if dist < 3.0 {
            return interception_mouse_move(x, y);
        }
        let mut rng = human_seed() ^ (x as u64) << 32 ^ (y as u64);
        // Control point: perpendicular offset ~8-25% of distance, random side.
        let side = if human_rng_next(&mut rng) & 1 == 0 { 1.0 } else { -1.0 };
        let bend = dist * (0.08 + human_rng_next(&mut rng) as f64 / u32::MAX as f64 * 0.17);
        let (nx, ny) = (-dy / dist, dx / dist);
        let (cx, cy) = (
            (sx + x) as f64 / 2.0 + nx * bend * side,
            (sy + y) as f64 / 2.0 + ny * bend * side,
        );
        let steps = (dist / 10.0).clamp(6.0, 36.0) as u32;
        // Physical-input preemption: any real input mid-flight aborts the remaining
        // path — the cursor simply stops where it is (mouse moves carry no state).
        let preempt_baseline = crate::input_preemption::physical_input_seq();
        for i in 1..=steps {
            // Ease-in-out parameter: slow start, fast middle, decelerated finish.
            let t = i as f64 / steps as f64;
            let eased = t * t * (3.0 - 2.0 * t);
            let qx = (1.0 - eased) * (1.0 - eased) * sx as f64
                + 2.0 * (1.0 - eased) * eased * cx
                + eased * eased * x as f64;
            let qy = (1.0 - eased) * (1.0 - eased) * sy as f64
                + 2.0 * (1.0 - eased) * eased * cy
                + eased * eased * y as f64;
            // ±1px micro-jitter except on the final landing step.
            let (jx, jy) = if i == steps {
                (0, 0)
            } else {
                (
                    human_rng_next(&mut rng) as i32 % 3 - 1,
                    human_rng_next(&mut rng) as i32 % 3 - 1,
                )
            };
            interception_mouse_move(qx.round() as i32 + jx, qy.round() as i32 + jy)?;
            if crate::input_preemption::physical_input_seq() != preempt_baseline {
                tracing::info!("humanized mouse move aborted mid-flight: physical input preempted");
                return Ok(());
            }
            // Variable inter-step delay: human HID report cadence ~8ms±jitter.
            std::thread::sleep(std::time::Duration::from_millis(
                human_range(&mut rng, 4, 13),
            ));
        }
        Ok(())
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
        let mut rng = human_seed();
        send_mouse(InterceptionMouseStroke {
            state: down,
            flags: 0,
            rolling: 0,
            _pad: 0,
            x: 0,
            y: 0,
            information: 0,
        })?;
        // Human button-hold distribution (~35-95ms); an instant down/up pair is a
        // classic synthetic-input fingerprint.
        std::thread::sleep(std::time::Duration::from_millis(human_range(&mut rng, 35, 95)));
        send_mouse(InterceptionMouseStroke {
            state: up,
            flags: 0,
            rolling: 0,
            _pad: 0,
            x: 0,
            y: 0,
            information: 0,
        })?;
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
            // Human key-hold (issue #84 CUA hardening): zero-duration down/up pairs
            // are a detectable synthetic signature.
            let mut rng = human_seed() ^ scan as u64;
            std::thread::sleep(std::time::Duration::from_millis(human_range(&mut rng, 28, 74)));
            send_key(InterceptionKeyStroke { code: scan, state: KEY_UP, information: 0 })?;
            if shift_needed {
                send_key(InterceptionKeyStroke { code: 0x2A, state: KEY_UP, information: 0 })?;
            }
            // Inter-key cadence: burst-typist distribution, ~15-60ms gaps.
            std::thread::sleep(std::time::Duration::from_millis(human_range(&mut rng, 15, 60)));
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
    pub fn interception_mouse_move_humanized(_x: i32, _y: i32) -> Result<(), String> {
        Err("interception backend unavailable".into())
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
