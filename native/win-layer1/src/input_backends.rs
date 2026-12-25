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
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::OnceLock;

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
        /// Loaded alongside the other entry points so a missing symbol fails the probe
        /// atomically; kept for an explicit future shutdown path (not read today).
        #[allow(dead_code)]
        destroy: DestroyContextFn,
    }

    // SAFETY: InterceptionContext/handles are opaque values; the API is
    // thread-safe per its documentation (each call may come from any thread).
    unsafe impl Send for InterceptionApi {}
    unsafe impl Sync for InterceptionApi {}

    /// Lazily loaded Interception API singleton (issue #101). `OnceLock` serializes
    /// the probe so concurrent callers can never create (and leak) two kernel
    /// contexts or observe half-published function pointers.
    static API: OnceLock<Option<InterceptionApi>> = OnceLock::new();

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
        let send: SendFn = unsafe { std::mem::transmute(proc(b"interception_send\0")?) };
        let destroy: DestroyContextFn =
            unsafe { std::mem::transmute(proc(b"interception_destroy_context\0")?) };
        let context = unsafe { create() };
        if context == 0 {
            // DLL present but the filter driver is not installed.
            unsafe {
                let _ = FreeLibrary(module);
            }
            return None;
        }
        Some(InterceptionApi {
            context,
            send,
            destroy,
        })
    }

    fn api() -> Option<&'static InterceptionApi> {
        API.get_or_init(load_api).as_ref()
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
        crate::input_preemption::note_driver_mouse_injection_sent(1);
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
        crate::input_preemption::note_driver_key_injection_sent(1);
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

    /// Monotonic call counter for the evolving humanization seed (issue #136).
    /// The old `OnceLock<u64>` froze one process-wide seed for the daemon's
    /// lifetime, so actions started in the same subsecond window could draw
    /// identical hold/cadence streams. Each sample now advances this atomic
    /// counter and mixes it with the nanosecond clock.
    static HUMAN_SEED: AtomicU64 = AtomicU64::new(0);

    /// Pure seed mixer: `nanos` is the high-resolution clock reading and `call`
    /// is the monotonically increasing per-sample counter. The splitmix64
    /// finalizer diffuses both so adjacent samples diverge even when the clock
    /// reading repeats. Never returns zero (a degenerate LCG state).
    fn mix_human_seed(nanos: u64, call: u64) -> u64 {
        let mut x = nanos.rotate_left(32)
            ^ call.wrapping_mul(0x9e37_79b9_7f4a_7c15)
            ^ 0xa5a5_5a5a_dead_beef;
        x = (x ^ (x >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
        x = (x ^ (x >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
        x ^= x >> 31;
        x | 1
    }

    /// Fresh non-zero seed per sample: nanosecond clock + atomic call counter.
    fn human_seed() -> u64 {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos() as u64)
            .unwrap_or(0);
        let call = HUMAN_SEED.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        mix_human_seed(nanos, call)
    }

    fn human_range(rng: &mut u64, lo: u64, hi: u64) -> u64 {
        lo + human_rng_next(rng) % (hi - lo + 1)
    }

    /// Human button-hold duration in milliseconds (~35-95ms), pure so tests
    /// can sample it without sleeping the real clock.
    fn human_press_duration_ms(rng: &mut u64) -> u64 {
        human_range(rng, 35, 95)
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
        std::thread::sleep(std::time::Duration::from_millis(human_press_duration_ms(
            &mut rng,
        )));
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

    /// Hardware-level ASCII text through virtual-key → scan-code mapping.
    ///
    /// Contract shared with `inject_text_tagged` (issue #101): injects only the leading
    /// run of characters that have a scan-code representation on the current layout and
    /// returns `Ok(injected)` — how many characters were actually typed. The caller
    /// passes pure-ASCII runs and continues with the following segment in order, so
    /// mixed CJK/ASCII text never gets reordered.
    ///
    /// Physical user input wins: the sequence is sampled once and re-checked after
    /// every character; on a change the function returns immediately with the count
    /// typed so far (no trailing cadence sleep, no remaining characters). The caller
    /// must then abort all remaining segments.
    ///
    /// `Err` is returned only when the Interception backend is unavailable or the
    /// first character failed before any key-down stroke was sent, so the caller can
    /// fall back to tagged Unicode SendInput for the whole run.
    pub fn interception_text_ascii(text: &str) -> Result<usize, String> {
        use windows::Win32::UI::Input::KeyboardAndMouse::{
            MapVirtualKeyW, VkKeyScanW, MAPVK_VK_TO_VSC,
        };
        if !interception_available() {
            return Err("interception backend unavailable".into());
        }
        // One RNG for the whole run (issue #101): reseeding per character correlated
        // hold/cadence jitter and did extra work in the hot per-glyph loop.
        let mut rng = human_seed();
        let preempt_baseline = crate::input_preemption::physical_input_seq();
        let total_chars = text.chars().count();
        let mut injected = 0usize;
        for (index, ch) in text.chars().enumerate() {
            // Physical input arrived while the previous character's cadence slept:
            // stop before touching the next key.
            if crate::input_preemption::physical_input_seq() != preempt_baseline {
                return Ok(injected);
            }
            if !ch.is_ascii() {
                break;
            }
            // VkKeyScanW gives vk + shift state for the current layout.
            let packed: i16 = unsafe { VkKeyScanW(ch as u16) };
            if packed < 0 {
                break;
            }
            let vk = (packed & 0xff) as u16;
            let shift_needed = (packed >> 8) & 1 != 0;
            let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
            if scan == 0 {
                break;
            }
            if shift_needed {
                // Left Shift scan code 0x2A.
                if let Err(err) = send_key(InterceptionKeyStroke {
                    code: 0x2A,
                    state: KEY_DOWN,
                    information: 0,
                }) {
                    // Nothing was typed for this character yet: the caller may safely
                    // re-inject this run through tagged Unicode.
                    return if injected == 0 { Err(err) } else { Ok(injected) };
                }
            }
            if let Err(err) = send_key(InterceptionKeyStroke {
                code: scan,
                state: KEY_DOWN,
                information: 0,
            }) {
                if shift_needed {
                    let _ = send_key(InterceptionKeyStroke {
                        code: 0x2A,
                        state: KEY_UP,
                        information: 0,
                    });
                }
                return if injected == 0 { Err(err) } else { Ok(injected) };
            }
            // Human key-hold (issue #84 CUA hardening): zero-duration down/up pairs
            // are a detectable synthetic signature.
            std::thread::sleep(std::time::Duration::from_millis(human_range(&mut rng, 28, 74)));
            if let Err(_err) = send_key(InterceptionKeyStroke {
                code: scan,
                state: KEY_UP,
                information: 0,
            }) {
                // A key-down is already out; stop and let the caller abort the rest
                // rather than fall back and retype over a half-sent character.
                if shift_needed {
                    let _ = send_key(InterceptionKeyStroke {
                        code: 0x2A,
                        state: KEY_UP,
                        information: 0,
                    });
                }
                return Ok(injected);
            }
            injected += 1;
            if shift_needed {
                if send_key(InterceptionKeyStroke {
                    code: 0x2A,
                    state: KEY_UP,
                    information: 0,
                })
                .is_err()
                {
                    return Ok(injected);
                }
            }
            // Per-character preemption check (issue #101): the moment the user touches
            // physical input, stop — no trailing sleep, no remaining characters.
            if crate::input_preemption::physical_input_seq() != preempt_baseline {
                return Ok(injected);
            }
            // Inter-key cadence: burst-typist distribution, ~15-60ms gaps. The final
            // character of the run has no follow-up key, so skip its tail sleep.
            if index + 1 < total_chars {
                std::thread::sleep(std::time::Duration::from_millis(human_range(&mut rng, 15, 60)));
            }
        }
        Ok(injected)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn human_seed_mixes_clock_and_counter_without_once_lock() {
            // Same clock reading, different call counter: seeds must still differ.
            let clock = 1_700_000_000_123_456_789u64;
            let fixed_clock: std::collections::HashSet<u64> =
                (0..64).map(|call| mix_human_seed(clock, call)).collect();
            assert_eq!(
                fixed_clock.len(),
                64,
                "call counter must break clock-resolution ties"
            );
            assert!(
                fixed_clock.iter().all(|&seed| seed != 0),
                "zero is a degenerate LCG state"
            );

            // Different clock reading, same counter: also distinct.
            assert_ne!(mix_human_seed(1, 7), mix_human_seed(2, 7));

            // Live calls evolve instead of freezing the old OnceLock seed.
            let live: Vec<u64> = (0..64).map(|_| human_seed()).collect();
            assert!(live.iter().all(|&seed| seed != 0));
            let unique: std::collections::HashSet<u64> = live.iter().copied().collect();
            assert!(unique.len() >= 60, "live seeds collapsed: {unique:?}");
        }

        #[test]
        fn press_duration_samples_vary_within_human_range() {
            // Pure sampling: no thread::sleep, so this runs in microseconds.
            let mut rng = human_seed();
            let samples: Vec<u64> = (0..20)
                .map(|_| human_press_duration_ms(&mut rng))
                .collect();
            assert!(
                samples.iter().all(|&ms| (35..=95).contains(&ms)),
                "press durations out of [35,95]: {samples:?}"
            );
            let min = *samples.iter().min().unwrap();
            let max = *samples.iter().max().unwrap();
            assert!(
                max > min,
                "20 consecutive press durations must vary: {samples:?}"
            );
            let mean = samples.iter().sum::<u64>() as f64 / samples.len() as f64;
            let variance = samples
                .iter()
                .map(|&ms| (ms as f64 - mean).powi(2))
                .sum::<f64>()
                / samples.len() as f64;
            assert!(variance > 0.0, "variance must be positive: {samples:?}");
        }

        #[test]
        fn press_duration_fixed_seed_is_reproducible_and_varied() {
            let mut rng = 0x1234_5678_9abc_def0u64;
            let samples: Vec<u64> = (0..20)
                .map(|_| human_press_duration_ms(&mut rng))
                .collect();
            assert!(samples.iter().all(|&ms| (35..=95).contains(&ms)));
            assert!(samples.iter().any(|&ms| ms != samples[0]));
        }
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
