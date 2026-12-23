use std::sync::atomic::{AtomicU32, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

static INPUT_EVENT_SEQ: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_MOUSE_NACK_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_KEY_NACK_MS: AtomicU64 = AtomicU64::new(0);

use crate::claims::SwallowTarget;
use crate::protocol::InputNackEvent;

/// Magic `dwExtraInfo` written by the daemon's own SendInput injection paths. The
/// low-level hooks use it to distinguish the daemon's synthetic input from both physical
/// input and *other* automation software: the LLMHF_INJECTED flag alone cannot make that
/// distinction and is not even guaranteed on every injection path.
#[cfg(windows)]
pub const INFRAME_INJECTED_TAG: usize = 0x494E_4652; // "INFR"

#[cfg(windows)]
static EVENT_TX: Mutex<Option<mpsc::Sender<InputNackEvent>>> = Mutex::new(None);
#[cfg(windows)]
static HOOK_THREAD_ID: AtomicU32 = AtomicU32::new(0);
#[cfg(windows)]
static MOUSE_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(windows)]
static KEYBOARD_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Esc forwarded to the L1 host page when the pointer hovers a hosted component
/// (issue #98/#111): a compile-time constant so the global keyboard hook path does
/// zero heap allocation for it.
pub const ESC_FORWARD_JSON: &str = "{\"kind\":\"key\",\"key\":\"escape\"}";

/// Driver-level (Interception) injection bookings (issue #111/#125). Hardware-stack
/// events carry no `dwExtraInfo` tag — indistinguishable from real input by design —
/// so each device keeps its own count of in-flight strokes and the matching low-level
/// hook consumes exactly that many. The previous single shared counter let a mouse
/// stroke swallow a keystroke (and vice versa), and without an expiry a dropped stroke
/// swallowed physical input forever. Every booking now carries a microsecond expiry.
const DRIVER_INJECTION_TTL_US: u64 = 100_000;

fn now_us() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_micros() as u64
}

/// One device's in-flight driver-injection booking: a count plus the microsecond
/// deadline after which the booking is considered lost and dropped.
struct DriverInjectionGate {
    pending: AtomicU32,
    expires_at_us: AtomicU64,
}

impl DriverInjectionGate {
    const fn new() -> Self {
        Self {
            pending: AtomicU32::new(0),
            expires_at_us: AtomicU64::new(0),
        }
    }

    fn note_at(&self, count: u32, at_us: u64) {
        self.expires_at_us
            .store(at_us.saturating_add(DRIVER_INJECTION_TTL_US), Ordering::SeqCst);
        self.pending.fetch_add(count, Ordering::SeqCst);
    }

    fn note(&self, count: u32) {
        self.note_at(count, now_us());
    }

    /// Consume one booking for an event observed at `at_us`. Expired or absent
    /// bookings return false and are dropped so real input is never misread as ours.
    fn consume_at(&self, at_us: u64) -> bool {
        let until = self.expires_at_us.load(Ordering::SeqCst);
        if until == 0 || at_us > until {
            if self.pending.swap(0, Ordering::SeqCst) != 0 || until != 0 {
                self.expires_at_us.store(0, Ordering::SeqCst);
            }
            return false;
        }
        // Explicit CAS loop (no eager n - 1 underflow at n = 0, which would panic
        // inside a non-unwinding hook callback).
        let mut current = self.pending.load(Ordering::SeqCst);
        loop {
            if current == 0 {
                return false;
            }
            match self.pending.compare_exchange(
                current,
                current - 1,
                Ordering::SeqCst,
                Ordering::SeqCst,
            ) {
                Ok(_) => return true,
                Err(actual) => current = actual,
            }
        }
    }

    fn consume(&self) -> bool {
        self.consume_at(now_us())
    }
}

static DRIVER_MOUSE_GATE: DriverInjectionGate = DriverInjectionGate::new();
static DRIVER_KEY_GATE: DriverInjectionGate = DriverInjectionGate::new();

/// Disconnect degradation (issue #97): when a control client vanishes mid-drag,
/// mid-click or mid-ink, its capture state must not keep swallowing the user's
/// physical input. Idempotent — safe to call on every pipe disconnect regardless
/// of which client it was.
pub fn reset_interaction_capture_state() {
    SWALLOWED_KEYS.clear();
    crate::claims::clear_drag();
    crate::claims::clear_swallow();
    crate::claims::clear_pointer_capture();
    // A vanished control client owns neither the keyboard grab nor its reservations.
    if crate::spatial_ink::ink_active() {
        crate::spatial_ink::ink_deactivate();
    }
}

/// Called by the interception backend AFTER each successful mouse stroke send
/// (issue #84): per-stroke accounting stays exact even for multi-stroke humanized
/// sequences — injectors no longer pre-book events.
pub fn note_driver_injection_sent(count: u32) {
    DRIVER_MOUSE_GATE.note(count);
}

/// Mouse-specific driver booking (issue #111/#125): consumed only by the mouse hook.
pub fn note_driver_mouse_injection_sent(count: u32) {
    DRIVER_MOUSE_GATE.note(count);
}

/// Keyboard-specific driver booking (issue #111/#125): consumed only by the keyboard hook.
pub fn note_driver_key_injection_sent(count: u32) {
    DRIVER_KEY_GATE.note(count);
}

/// 256-bit lock-free pairing bitmap for keys swallowed on DOWN (issue #98/#111):
/// the matching WM_KEYUP/WM_SYSKEYUP is swallowed too (and forwarded to the ink
/// page) so no half key event leaks to the host.
struct KeySwallowMap {
    words: [AtomicU64; 4],
}

impl KeySwallowMap {
    const fn new() -> Self {
        Self {
            words: [
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
                AtomicU64::new(0),
            ],
        }
    }

    fn slot(vk: u32) -> Option<(usize, u64)> {
        if vk >= 256 {
            return None;
        }
        Some(((vk / 64) as usize, 1u64 << (vk % 64)))
    }

    fn mark(&self, vk: u32) {
        if let Some((index, bit)) = Self::slot(vk) {
            self.words[index].fetch_or(bit, Ordering::Relaxed);
        }
    }

    fn take(&self, vk: u32) -> bool {
        let Some((index, bit)) = Self::slot(vk) else {
            return false;
        };
        (self.words[index].fetch_and(!bit, Ordering::Relaxed) & bit) != 0
    }

    fn clear(&self) {
        for word in &self.words {
            word.store(0, Ordering::Relaxed);
        }
    }
}

static SWALLOWED_KEYS: KeySwallowMap = KeySwallowMap::new();

/// Ink trigger policy (issue #96): `space` (default), `alt_space` for hosts where
/// bare space is meaningful, `off` to disable. Resolved once from
/// `INFRAME_INK_TRIGGER` — the hook must never call `std::env::var` per keystroke.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InkTriggerMode {
    Space,
    AltSpace,
    Off,
}

static INK_TRIGGER: OnceLock<InkTriggerMode> = OnceLock::new();

fn resolve_ink_trigger(raw: &str) -> InkTriggerMode {
    if raw.eq_ignore_ascii_case("off") {
        InkTriggerMode::Off
    } else if raw.eq_ignore_ascii_case("alt_space") {
        InkTriggerMode::AltSpace
    } else {
        InkTriggerMode::Space
    }
}

fn ink_trigger_mode() -> InkTriggerMode {
    *INK_TRIGGER.get_or_init(|| {
        resolve_ink_trigger(&std::env::var("INFRAME_INK_TRIGGER").unwrap_or_default())
    })
}

fn ink_trigger_allows(mode: InkTriggerMode, alt_down: bool) -> bool {
    match mode {
        InkTriggerMode::Off => false,
        InkTriggerMode::Space => true,
        InkTriggerMode::AltSpace => alt_down,
    }
}

/// Hook-thread hover state for L1 hit-region move forwarding (issue #83).
static L1_HOVER_INSIDE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Drag capture state (issue #91 gap 2): after an LBUTTONDOWN inside an L1 hit
/// region, every move is forwarded AND swallowed until the up — slider/node
/// drags must not leak into the document underneath even when the cursor races
/// outside the control. The TTL'd claim + pointer capture live in `claims`.

type PhysicalInputCancelCallback = Arc<dyn Fn() + Send + Sync>;
static PHYSICAL_INPUT_CANCEL_CALLBACK: Mutex<Option<PhysicalInputCancelCallback>> =
    Mutex::new(None);

/// Registers a daemon-local synchronous cancellation hook. This is intentionally separate
/// from the NDJSON event queue: visible ephemeral ink must disappear immediately, not after
/// the runtime's next observe poll.
pub fn set_physical_input_cancel_callback(callback: PhysicalInputCancelCallback) {
    if let Ok(mut slot) = PHYSICAL_INPUT_CANCEL_CALLBACK.lock() {
        *slot = Some(callback);
    }
}

/// Monotonic count of physical input events observed by the hooks (own injections
/// filtered). Humanized injection loops sample this before starting and abort
/// mid-flight the moment it advances — physical input instantly wins (issue: user
/// interference must interrupt in-flight bezier moves).
#[cfg(windows)]
pub fn physical_input_seq() -> u64 {
    INPUT_EVENT_SEQ.load(Ordering::Relaxed)
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(windows)]
fn note_physical_input(kind: &str, reason: &str) {
    let now = now_ms();
    // The sequence is the act-preemption witness and must advance for every physical input,
    // even when the user-visible event queue is coalesced below.
    let seq = INPUT_EVENT_SEQ.fetch_add(1, Ordering::Relaxed) + 1;
    // Low-level hook callbacks must never block on a contended mutex: a stalled hook
    // freezes input system-wide. try_lock keeps the hook path non-blocking; in the
    // (extremely rare) contended case the callback fires on the next event instead.
    // Visual-stream cancellation is Esc-only (issue #70): mouse motion/wheel/buttons still
    // advance the act-preemption sequence above, but invoking the ephemeral-ink cancel
    // callback on mere cursor movement kills passive streaming diagrams mid-draw.
    if kind == "esc" {
        let callback = PHYSICAL_INPUT_CANCEL_CALLBACK
            .try_lock()
            .ok()
            .and_then(|slot| slot.clone());
        if let Some(callback) = callback {
            callback();
        }
    }

    let throttle_ms = if kind == "mouse" { 250 } else { 100 };
    let last_slot = if kind == "mouse" {
        &LAST_MOUSE_NACK_MS
    } else {
        &LAST_KEY_NACK_MS
    };
    let last = last_slot.load(Ordering::Relaxed);
    if now.saturating_sub(last) < throttle_ms {
        return;
    }
    last_slot.store(now, Ordering::Relaxed);
    let event = InputNackEvent {
        seq,
        ts_ms: now,
        kind: kind.to_string(),
        reason: reason.to_string(),
    };
    if let Some(tx) = event_sender_nonblocking() {
        if tx.send(event).is_ok() {
            // Event-driven observe (issue #98/#112): wake METHOD_OBSERVE instead of
            // letting it poll. The wakeup is lock-free on the hook side.
            crate::ipc::notify_observe_event();
        }
    }
}

#[cfg(windows)]
pub fn note_target_invalid(reason: &str) {
    note_physical_input("target_invalid", reason);
}

/// Debug-build-only verification channel (zero-intrusion testing red line): feeds a
/// synthetic input event into the exact preemption path the low-level hook uses,
/// without moving the physical cursor or touching real input. Tests exercise the same
/// cancel/nack/sequence logic while the user's mouse and focus stay untouched.
#[cfg(all(windows, debug_assertions))]
pub fn debug_simulate_physical_input(kind: &str) -> Result<(), String> {
    let (kind, reason) = match kind {
        "mousemove" => ("mouse", "physical_mouse_move"),
        "button" | "wheel" => ("mouse", "physical_mouse_button_or_wheel"),
        "esc" => ("esc", "physical_escape_key"),
        "key" => ("key", "physical_keyboard_input"),
        other => return Err(format!("unknown simulated input kind: {other}")),
    };
    note_physical_input(kind, reason);
    Ok(())
}

#[cfg(all(windows, not(debug_assertions)))]
pub fn debug_simulate_physical_input(_kind: &str) -> Result<(), String> {
    Err("debugSimulateInput is unavailable in release builds".to_string())
}

#[cfg(not(windows))]
pub fn debug_simulate_physical_input(_kind: &str) -> Result<(), String> {
    Err("debugSimulateInput requires Windows".to_string())
}

#[cfg(windows)]
fn event_sender_nonblocking() -> Option<mpsc::Sender<InputNackEvent>> {
    EVENT_TX.try_lock().ok().and_then(|slot| slot.clone())
}

pub struct InputPreemptionMonitor {
    events: Mutex<Receiver<InputNackEvent>>,
}

impl InputPreemptionMonitor {
    #[cfg(windows)]
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        {
            let mut slot = EVENT_TX
                .lock()
                .map_err(|_| "input preemption sender slot poisoned".to_string())?;
            *slot = Some(tx);
        }
        // Warm the one-time hook-path caches and the background UIA focus watcher
        // BEFORE any hook can fire (issue #98/#125): the env trigger lookup and the
        // first UIA probe must never happen inside the global low-level hook.
        let _ = ink_trigger_mode();
        crate::spatial_ink::start_focus_watcher();
        // Hooks are process-global; spawn_hook_thread keeps exactly one live thread
        // and respawns if a previous one already exited.
        spawn_hook_thread()?;
        Ok(Self {
            events: Mutex::new(rx),
        })
    }

    /// Stops event delivery for this monitor instance, unhooks the low-level hooks
    /// and WAITS for the hook thread to exit (issue #125) so an in-process restart
    /// can install hooks again without racing the dying thread.
    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            if let Ok(mut slot) = EVENT_TX.lock() {
                *slot = None;
            }
            let taken = HOOK_THREAD
                .lock()
                .ok()
                .and_then(|mut slot| slot.take());
            if let Some(thread) = taken {
                // The thread publishes its queue id only after force-creating its
                // message queue; wait for that (or exit) before posting WM_QUIT so the
                // quit message cannot be lost on a non-existent queue.
                let deadline =
                    std::time::Instant::now() + std::time::Duration::from_secs(2);
                while ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst) != thread.generation
                    && !thread.join.is_finished()
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(1));
                }
                let ready =
                    ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst) == thread.generation;
                if ready {
                    // Without WM_QUIT the thread parks in GetMessageW forever and
                    // UnhookWindowsHookEx never runs (issue #65).
                    let tid = HOOK_THREAD_ID.load(Ordering::SeqCst);
                    if tid != 0 {
                        unsafe {
                            use windows::Win32::UI::WindowsAndMessaging::{
                                PostThreadMessageW, WM_QUIT,
                            };
                            use windows::Win32::Foundation::{LPARAM, WPARAM};
                            let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
                        }
                    }
                }
                if ready || thread.join.is_finished() {
                    // Wait for UnhookWindowsHookEx + handle cleanup to finish.
                    let _ = thread.join.join();
                } else {
                    // Never became ready within the bound: detach instead of hanging
                    // the daemon shutdown path.
                    tracing::warn!(
                        "input hook thread did not become ready before shutdown; detaching"
                    );
                }
            }
        }
    }

    /// True while the low-level hook thread has its hooks installed (diagnostics).
    pub fn hooks_installed(&self) -> bool {
        #[cfg(windows)]
        {
            MOUSE_HOOK_HANDLE.load(Ordering::SeqCst) != 0
                && KEYBOARD_HOOK_HANDLE.load(Ordering::SeqCst) != 0
        }
        #[cfg(not(windows))]
        {
            false
        }
    }

    #[cfg(not(windows))]
    pub fn start() -> Result<Self, String> {
        let (_tx, rx) = mpsc::channel();
        Ok(Self {
            events: Mutex::new(rx),
        })
    }

    pub fn sequence(&self) -> u64 {
        INPUT_EVENT_SEQ.load(Ordering::Relaxed)
    }

    pub fn drain(&self) -> Vec<InputNackEvent> {
        let Ok(rx) = self.events.lock() else {
            return Vec::new();
        };
        let mut out = Vec::new();
        while let Ok(event) = rx.try_recv() {
            out.push(event);
        }
        out
    }
}

/// Live hook thread handle + its generation (issue #125): shutdown takes the
/// handle and joins it, so a restart never races an old thread that has not yet
/// unhooked/cleared HOOK_THREAD_ID.
#[cfg(windows)]
struct HookThread {
    generation: u64,
    join: std::thread::JoinHandle<()>,
}

#[cfg(windows)]
static HOOK_THREAD: Mutex<Option<HookThread>> = Mutex::new(None);
#[cfg(windows)]
static HOOK_GENERATION: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static ACTIVE_HOOK_GENERATION: AtomicU64 = AtomicU64::new(0);

#[cfg(windows)]
fn spawn_hook_thread() -> Result<(), String> {
    let mut slot = HOOK_THREAD
        .lock()
        .map_err(|_| "input hook thread slot poisoned".to_string())?;
    if let Some(existing) = slot.as_ref() {
        if !existing.join.is_finished() {
            return Ok(());
        }
    }
    let generation = HOOK_GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    let join = std::thread::Builder::new()
        .name("inframe-input-hooks".into())
        .spawn(move || unsafe { hook_thread_main(generation) })
        .map_err(|err| format!("failed to spawn input hook thread: {err}"))?;
    *slot = Some(HookThread { generation, join });
    Ok(())
}

#[cfg(windows)]
unsafe fn hook_thread_main(generation: u64) {
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        GetAsyncKeyState, VK_ESCAPE, VK_LBUTTON, VK_MENU, VK_SPACE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, PeekMessageW, SetWindowsHookExW,
        TranslateMessage, KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT,
        PM_NOREMOVE, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN,
        WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_SYSKEYDOWN,
        WM_SYSKEYUP,
    };

    const VK_SPACE_CODE: u32 = VK_SPACE.0 as u32;
    const VK_ESCAPE_CODE: u32 = VK_ESCAPE.0 as u32;
    const VK_MENU_CODE: i32 = VK_MENU.0 as i32;

    fn async_key_down(vk: i32) -> bool {
        unsafe { (GetAsyncKeyState(vk) as u16 & 0x8000) != 0 }
    }

    fn left_button_down() -> bool {
        async_key_down(VK_LBUTTON.0 as i32)
    }

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let hook = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            let message = wparam.0 as u32;
            // Precise self-injection filtering: events carrying the daemon's own
            // dwExtraInfo tag are always synthetic-ours regardless of flag quirks.
            let is_self_injected = hook.dwExtraInfo == INFRAME_INJECTED_TAG;
            // Driver-injected events arrive flag-clean like real hardware; the
            // per-DEVICE booking tells our own injections apart (issue #111/#125).
            // Mouse strokes only consume the mouse gate and expire within microseconds.
            let driver_ours = !is_self_injected
                && hook.flags & LLMHF_INJECTED == 0
                && DRIVER_MOUSE_GATE.consume();
            if !is_self_injected && !driver_ours && hook.flags & LLMHF_INJECTED == 0 {
                match message {
                    WM_MOUSEMOVE => {
                        // Drag capture FIRST (issue #111): forward the move exactly
                        // once and swallow it, skipping note_physical_input and the
                        // hover forward — otherwise the page received a duplicate
                        // WM_MOUSEMOVE and the act preemption path saw phantom input.
                        let capture_l1 = crate::claims::pointer_captured().is_l1_webview();
                        if capture_l1 || crate::claims::drag_active() {
                            if (capture_l1 && left_button_down())
                                || crate::claims::drag_active()
                            {
                                // Sliding renewal (issue #125): a long drag never
                                // hits the TTL while it is moving.
                                crate::claims::renew_drag();
                                crate::webview2_layer::queue_mouse_forward(
                                    512, hook.pt.x, hook.pt.y,
                                );
                                return LRESULT(1);
                            }
                            // L1 owned the pointer but the physical button is up and
                            // the TTL lapsed: the UP was lost — self-heal instead of
                            // swallowing every future move.
                            crate::claims::clear_pointer_capture();
                            crate::claims::clear_drag();
                            crate::claims::clear_swallow();
                        }
                        note_physical_input("mouse", "physical_mouse_move");
                        // L1 hover forwarding (issue #83 upgrade A): cursor moves over a
                        // hosted component are relayed into the WebView so crosshair/glow
                        // tracking works — the event itself is NEVER swallowed (the
                        // underlying app still sees the move; zero behavioral change).
                        // A leave is synthesized once on region exit so the page can
                        // clear hover state; tracking stays lock-free on the hook path.
                        let inside = crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y);
                        let was_inside = L1_HOVER_INSIDE.swap(inside, Ordering::Relaxed);
                        if inside || was_inside {
                            crate::webview2_layer::queue_mouse_forward(512, hook.pt.x, hook.pt.y);
                        }
                    }
                    WM_MOUSEWHEEL => {
                        // Wheel over an L1 component scrolls the component (issue #84):
                        // forward + swallow, same contract as clicks — zero focus
                        // change and the app beneath does not double-scroll. Outside
                        // regions it is genuine physical input and preempts as before.
                        if crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y) {
                            let delta = (hook.mouseData >> 16) as i16 as i32;
                            crate::webview2_layer::queue_mouse_forward_wheel(
                                522, delta, hook.pt.x, hook.pt.y,
                            );
                            return LRESULT(1);
                        }
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_LBUTTONDOWN => {
                        // L1 hit-region routing (issue #81 upgrade A): physical clicks
                        // inside an interactive L1 component are swallowed and replayed
                        // into the WebView through SendMouseInput — zero focus change,
                        // zero cursor motion, and the underlying app never sees them.
                        // The swallow target records that this DOWN belongs to L1 so
                        // only its paired UP is replayed as 514 (issue #111).
                        if crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y) {
                            crate::webview2_layer::queue_mouse_forward(513, hook.pt.x, hook.pt.y);
                            crate::claims::note_swallow_target(SwallowTarget::L1WebView);
                            crate::claims::note_pointer_capture(SwallowTarget::L1WebView);
                            crate::claims::note_drag();
                            crate::overlay::request_repaint();
                            return LRESULT(1);
                        }
                        // Interactive-card routing (issue #72): when a click lands on a
                        // quiz option the overlay consumes the down/up pair — otherwise
                        // the same click would punch through to the PDF/browser beneath
                        // and trigger link jumps or text-selection damage. Focus is still
                        // never stolen: the window is WS_EX_NOACTIVATE, so swallowing the
                        // input cannot activate anything. Fully non-blocking try_lock
                        // handling — a contended registry must never stall the global hook.
                        if crate::overlay::quiz_try_handle_click(hook.pt.x, hook.pt.y) {
                            crate::overlay::request_repaint();
                            crate::claims::note_swallow_target(SwallowTarget::L0Quiz);
                            crate::claims::note_pointer_capture(SwallowTarget::L0Quiz);
                            return LRESULT(1);
                        }
                        // Genuine physical left down: drop any stale capture left by a
                        // lost UP so this click's UP cannot be mispaired with it.
                        crate::claims::clear_pointer_capture();
                        crate::claims::clear_drag();
                        crate::claims::clear_swallow();
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_LBUTTONUP => {
                        // Pair the swallowed DOWN exactly once (issue #125): the
                        // pointer capture survives idle holds beyond the TTL, and the
                        // TTL'd swallow target covers the normal case. Only an
                        // L1 WebView click replays 514; an L0 quiz click stays local
                        // (issue #111 — forwarding 514 injected an orphan button-up).
                        let drag_was_active = crate::claims::drag_active();
                        let captured = crate::claims::take_pointer_capture();
                        let claimed = crate::claims::take_swallow_target();
                        crate::claims::clear_drag();
                        let target = if captured != SwallowTarget::None {
                            captured
                        } else if claimed != SwallowTarget::None {
                            claimed
                        } else if drag_was_active {
                            SwallowTarget::L1WebView
                        } else {
                            SwallowTarget::None
                        };
                        match target {
                            SwallowTarget::L1WebView => {
                                crate::webview2_layer::queue_mouse_forward(
                                    514, hook.pt.x, hook.pt.y,
                                );
                                return LRESULT(1);
                            }
                            SwallowTarget::L0Quiz => return LRESULT(1),
                            SwallowTarget::None => {}
                        }
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_RBUTTONDOWN | WM_MBUTTONDOWN => {
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    _ => {}
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    unsafe extern "system" fn keyboard_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let hook = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
            let message = wparam.0 as u32;
            let vk = hook.vkCode;
            // Same precise self-injection filter as the mouse hook: synthetic keys
            // carrying the daemon tag must never be misread as physical preemption.
            let is_self_injected = hook.dwExtraInfo == INFRAME_INJECTED_TAG;
            let is_key_message = matches!(
                message,
                WM_KEYDOWN | WM_KEYUP | WM_SYSKEYDOWN | WM_SYSKEYUP
            );
            // Keyboard strokes only consume the keyboard gate, and only for key
            // events (issue #111/#125): a mouse stroke can never swallow a key and
            // an expired booking can never swallow real input.
            let driver_ours = !is_self_injected
                && !hook.flags.contains(LLKHF_INJECTED)
                && is_key_message
                && DRIVER_KEY_GATE.consume();
            if !is_self_injected && !driver_ours && !hook.flags.contains(LLKHF_INJECTED) {
                match message {
                    WM_KEYDOWN | WM_SYSKEYDOWN => {
                        // Spatial ink typing (issue #96): when ink is active every
                        // keystroke routes into the page editor — swallowed so the host
                        // underneath never sees them. Enter/Esc are handled inside the
                        // page (submit / undo); the daemon forwards faithfully, including
                        // UP events via the pairing bitmap below (issue #98).
                        if crate::spatial_ink::ink_active() {
                            if vk == VK_SPACE_CODE
                                && ink_trigger_allows(
                                    ink_trigger_mode(),
                                    async_key_down(VK_MENU_CODE),
                                )
                            {
                                // Multi-point continuation (issue #98): a Space pressed
                                // after the pointer moved away from the newest anchor
                                // opens another anchor — unless the foreground has
                                // become a text editor (never hijack it).
                                if let Some((x, y)) = cursor_position() {
                                    if crate::spatial_ink::ink_should_open_anchor(x, y)
                                        && !crate::spatial_ink::foreground_is_text_editable()
                                    {
                                        crate::spatial_ink::ink_activate_at(x, y);
                                        SWALLOWED_KEYS.mark(vk);
                                        return LRESULT(1);
                                    }
                                }
                            }
                            crate::spatial_ink::ink_forward_key(vk, true);
                            SWALLOWED_KEYS.mark(vk);
                            return LRESULT(1);
                        }
                        // Space guard (issue #96/#98): a spacebar press with no
                        // editable foreground opens ink at the cursor — consumed so
                        // it never reaches the desktop/PDF. The trigger env is cached
                        // in a OnceLock at startup (no std::env::var per keystroke),
                        // and VK_SPACE is short-circuited before any generic preemption
                        // bookkeeping.
                        if vk == VK_SPACE_CODE {
                            let trigger = ink_trigger_mode();
                            if ink_trigger_allows(trigger, async_key_down(VK_MENU_CODE))
                                && !crate::spatial_ink::foreground_is_text_editable()
                            {
                                if let Some((x, y)) = cursor_position() {
                                    crate::spatial_ink::ink_activate_at(x, y);
                                    SWALLOWED_KEYS.mark(vk);
                                    return LRESULT(1);
                                }
                            }
                        }
                        if vk == VK_ESCAPE_CODE {
                            // Esc over an L1 component (issue #84/#98): the user is
                            // dismissing a card popup/hint, not cancelling the streaming
                            // layer — forward the constant key payload through the
                            // zero-allocation channel and swallow the key so the host
                            // underneath never sees it.
                            let over_l1 = cursor_position()
                                .map(|(x, y)| crate::webview2_layer::hit_test(x, y))
                                .unwrap_or(false);
                            if over_l1 {
                                crate::webview2_layer::queue_static_json(ESC_FORWARD_JSON);
                                SWALLOWED_KEYS.mark(vk);
                                return LRESULT(1);
                            }
                            note_physical_input("esc", "physical_escape_key");
                        } else {
                            // Genuine physical input that preempts automation.
                            note_physical_input("key", "physical_keyboard_input");
                        }
                    }
                    WM_KEYUP | WM_SYSKEYUP => {
                        if SWALLOWED_KEYS.take(vk) {
                            // Release of a key we swallowed on DOWN (issue #98/#111):
                            // swallow the UP as well, and keep the ink page's modifier
                            // state accurate while ink still owns the keyboard.
                            if crate::spatial_ink::ink_active() {
                                crate::spatial_ink::ink_forward_key(vk, false);
                            }
                            return LRESULT(1);
                        }
                        // Not a key we intercepted: pass through without a nack.
                    }
                    _ => {}
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    // Create this thread's message queue BEFORE publishing HOOK_THREAD_ID so
    // shutdown's PostThreadMessageW(WM_QUIT) always lands on a live queue (and
    // never blocks a later unhook/restart).
    let mut queue_probe = MSG::default();
    let _ = PeekMessageW(&mut queue_probe, None, 0, 0, PM_NOREMOVE);
    unsafe {
        HOOK_THREAD_ID.store(
            windows::Win32::System::Threading::GetCurrentThreadId(),
            Ordering::SeqCst,
        );
        ACTIVE_HOOK_GENERATION.store(generation, Ordering::SeqCst);
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0);
        let keyboard_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0);
        if mouse_hook.is_err() || keyboard_hook.is_err() {
            // Half-success rollback (issue #70): release whichever hook did install —
            // an orphaned low-level mouse hook keeps firing into a process that can no
            // longer service it — and reset the thread state so a later restart is possible.
            use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
            if let Ok(hook) = &mouse_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            if let Ok(hook) = &keyboard_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            HOOK_THREAD_ID.store(0, Ordering::SeqCst);
            ACTIVE_HOOK_GENERATION.store(0, Ordering::SeqCst);
            tracing::warn!("failed to install low-level input preemption hooks");
            return;
        }
        // Retain the handles so shutdown actually unhooks: orphaned low-level hooks keep
        // firing into a dying process otherwise (issue #65 P1 zombie-hook audit item).
        MOUSE_HOOK_HANDLE.store(mouse_hook.as_ref().map(|h| h.0 as usize).unwrap_or(0), Ordering::SeqCst);
        KEYBOARD_HOOK_HANDLE.store(keyboard_hook.as_ref().map(|h| h.0 as usize).unwrap_or(0), Ordering::SeqCst);
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
        use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
        if let Ok(hook) = mouse_hook {
            let _ = UnhookWindowsHookEx(hook);
        }
        if let Ok(hook) = keyboard_hook {
            let _ = UnhookWindowsHookEx(hook);
        }
        MOUSE_HOOK_HANDLE.store(0, Ordering::SeqCst);
        KEYBOARD_HOOK_HANDLE.store(0, Ordering::SeqCst);
        HOOK_THREAD_ID.store(0, Ordering::SeqCst);
        ACTIVE_HOOK_GENERATION.store(0, Ordering::SeqCst);
    }
}

/// Injects an absolute mouse move with the daemon's self-injection tag in `dwExtraInfo`,
/// so the preemption hooks can tell it apart from physical input exactly.
#[cfg(windows)]
pub fn inject_mouse_move_tagged(x: i32, y: i32) -> Result<(), String> {
    // CUA backend ladder (issue: system-level input): Interception driver events are
    // indistinguishable from hardware — preferred whenever the filter driver is
    // installed; tagged SendInput remains the fallback.
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_mouse_move_humanized(x, y) {
            tracing::warn!("interception mouse move failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_MOVE,
        MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
    };
    use windows::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN};
    unsafe {
        let vx = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let vy = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let vw = GetSystemMetrics(SM_CXVIRTUALSCREEN);
        let vh = GetSystemMetrics(SM_CYVIRTUALSCREEN);
        if vw <= 0 || vh <= 0 {
            return Err("virtual screen metrics unavailable".into());
        }
        let norm_x = ((x - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32;
        let norm_y = ((y - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32;
        let input = INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: norm_x,
                    dy: norm_y,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: INFRAME_INJECTED_TAG,
                },
            },
        };
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 mouse moves"));
        }
    }
    Ok(())
}


/// Tagged mouse click injection (issue #78): enigo's raw SendInput carries no
/// dwExtraInfo marker, so daemon-driven clicks were indistinguishable from physical
/// user input and self-triggered input.nack preemption. Every injected event must carry
/// INFRAME_INJECTED_TAG so the LL hooks filter it out.
#[cfg(windows)]
pub fn inject_mouse_click_tagged(button: &str) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_click(button) {
            tracing::warn!("interception click failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEINPUT,
    };
    let (down, up) = match button {
        "left" => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        other => return Err(format!("unsupported mouse button: {other}")),
    };
    let make = |flags| INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: INFRAME_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let inputs = [make(down), make(up)];
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent != 2 {
            return Err(format!("SendInput injected {sent}/2 click events"));
        }
    }
    Ok(())
}

/// Wheel scroll injection — Interception driver first, tagged SendInput fallback.
#[cfg(windows)]
pub fn inject_scroll_tagged(delta_y: i32, delta_x: i32) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_scroll(delta_y, delta_x) {
            tracing::warn!("interception scroll failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_WHEEL, MOUSEINPUT,
    };
    let mut inputs = Vec::new();
    if delta_y != 0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta_y as u32,
                    dwFlags: MOUSEEVENTF_WHEEL,
                    time: 0,
                    dwExtraInfo: INFRAME_INJECTED_TAG,
                },
            },
        });
    }
    if delta_x != 0 {
        inputs.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta_x as u32,
                    dwFlags: MOUSEEVENTF_HWHEEL,
                    time: 0,
                    dwExtraInfo: INFRAME_INJECTED_TAG,
                },
            },
        });
    }
    if inputs.is_empty() {
        return Ok(());
    }
    unsafe {
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent as usize != inputs.len() {
            return Err(format!("SendInput injected {sent}/{} scroll events", inputs.len()));
        }
    }
    Ok(())
}

/// Single key press/release by scan code — Interception driver first, tagged SendInput
/// fallback. Used by keyboard.press chords.
#[cfg(windows)]
pub fn inject_key_scancode_tagged(scan: u16, e0: bool, up: bool) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        if let Err(e) = crate::input_backends::interception_key(scan, e0, up) {
            tracing::warn!("interception key failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_EXTENDEDKEY,
        KEYEVENTF_KEYUP, KEYEVENTF_SCANCODE,
    };
    let mut flags = KEYEVENTF_SCANCODE;
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    if e0 {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    let input = INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(0),
                wScan: scan,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: INFRAME_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 key events"));
        }
    }
    Ok(())
}

/// Split-phase button injection for drags: press without release. Interception driver
/// first, tagged SendInput fallback.
#[cfg(windows)]
pub fn inject_mouse_button_tagged(button: &str, down: bool) -> Result<(), String> {
    if crate::input_backends::interception_available() {
        let result = crate::input_backends::interception_button(button, down);
        if let Err(e) = result {
            tracing::warn!("interception button failed, falling back to SendInput: {e}");
        } else {
            return Ok(());
        }
    }
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP,
        MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
        MOUSEINPUT,
    };
    let flags = match (button, down) {
        ("left", true) => MOUSEEVENTF_LEFTDOWN,
        ("left", false) => MOUSEEVENTF_LEFTUP,
        ("right", true) => MOUSEEVENTF_RIGHTDOWN,
        ("right", false) => MOUSEEVENTF_RIGHTUP,
        ("middle", true) => MOUSEEVENTF_MIDDLEDOWN,
        ("middle", false) => MOUSEEVENTF_MIDDLEUP,
        (other, _) => return Err(format!("unsupported mouse button: {other}")),
    };
    let input = INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx: 0,
                dy: 0,
                mouseData: 0,
                dwFlags: flags,
                time: 0,
                dwExtraInfo: INFRAME_INJECTED_TAG,
            },
        },
    };
    unsafe {
        let sent = SendInput(&[input], std::mem::size_of::<INPUT>() as i32);
        if sent != 1 {
            return Err(format!("SendInput injected {sent}/1 button events"));
        }
    }
    Ok(())
}

/// Tagged Unicode text injection (issue #78): same self-preemption rationale as clicks.
/// Uses KEYEVENTF_UNICODE so arbitrary text (including CJK) injects without layout mapping.
/// Mixed CJK/ASCII text is injected as ordered contiguous segments (issue #111): the
/// old "all ASCII first, leftover later" split reordered "中abc" into "abc中".
#[cfg(windows)]
pub fn inject_text_tagged(text: &str) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    // Driver-level ASCII typing is the hardware-level preferred path; only when the
    // Interception backend is actually available do we segment around it.
    if crate::input_backends::interception_available() {
        return inject_text_segmented(text);
    }
    inject_text_unicode_tagged(text)
}

/// Characters the Interception backend can type (hardware scan codes): ASCII with a
/// current-layout VK and scan code. Everything else (CJK, unmappable symbols) must go
/// through KEYEVENTF_UNICODE.
#[cfg(windows)]
fn driver_typable_ascii(ch: char) -> bool {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        MapVirtualKeyW, VkKeyScanW, MAPVK_VK_TO_VSC,
    };
    if !ch.is_ascii() {
        return false;
    }
    let packed: i16 = unsafe { VkKeyScanW(ch as u16) };
    if packed < 0 {
        return false;
    }
    let vk = (packed & 0xff) as u16;
    let scan = unsafe { MapVirtualKeyW(vk as u32, MAPVK_VK_TO_VSC) } as u16;
    scan != 0
}

/// Ordered segmented injection (issue #111): maximal runs of driver-typable ASCII are
/// typed at hardware level, every other run goes through tagged Unicode SendInput, in
/// the original order. Preemption mid-run aborts the WHOLE remaining injection instead
/// of continuing out of order.
#[cfg(windows)]
fn inject_text_segmented(text: &str) -> Result<(), String> {
    let all: Vec<char> = text.chars().collect();
    let mut index = 0usize;
    while index < all.len() {
        let typable = driver_typable_ascii(all[index]);
        let start = index;
        while index < all.len() && driver_typable_ascii(all[index]) == typable {
            index += 1;
        }
        let segment: String = all[start..index].iter().collect();
        if typable {
            match crate::input_backends::interception_text_ascii(&segment) {
                Ok(injected) => {
                    if injected < segment.chars().count() {
                        // Physical input intervened (or the backend bailed): stop
                        // cleanly so nothing is reordered or double-injected.
                        return Ok(());
                    }
                }
                Err(err) => {
                    // Backend failed before pressing any character: fall back for the
                    // whole segment (order preserved), then continue with the rest.
                    tracing::warn!("interception text failed, falling back to SendInput: {err}");
                    inject_text_unicode_tagged(&segment)?;
                }
            }
        } else {
            inject_text_unicode_tagged(&segment)?;
        }
    }
    Ok(())
}

/// Tagged KEYEVENTF_UNICODE injection in preemptible chunks (issue #101/#111): each
/// chunk is sent as one SendInput batch; physical input intervening between chunks
/// aborts the remaining text.
#[cfg(windows)]
fn inject_text_unicode_tagged(text: &str) -> Result<(), String> {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    let baseline = physical_input_seq();
    let chars: Vec<char> = text.chars().collect();
    for chunk in chars.chunks(64) {
        if physical_input_seq() != baseline {
            return Ok(());
        }
        let chunk_text: String = chunk.iter().collect();
        let mut inputs: Vec<INPUT> = Vec::with_capacity(chunk_text.len() * 4);
        for unit in chunk_text.encode_utf16() {
            for flags in [KEYEVENTF_UNICODE, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP] {
                inputs.push(INPUT {
                    r#type: INPUT_KEYBOARD,
                    Anonymous: INPUT_0 {
                        ki: KEYBDINPUT {
                            wVk: windows::Win32::UI::Input::KeyboardAndMouse::VIRTUAL_KEY(0),
                            wScan: unit,
                            dwFlags: flags,
                            time: 0,
                            dwExtraInfo: INFRAME_INJECTED_TAG,
                        },
                    },
                });
            }
        }
        if inputs.is_empty() {
            continue;
        }
        unsafe {
            let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
            if sent as usize != inputs.len() {
                return Err(format!("SendInput injected {sent}/{} key events", inputs.len()));
            }
        }
    }
    Ok(())
}

#[cfg(not(windows))]
pub fn inject_mouse_click_tagged(_button: &str) -> Result<(), String> {
    Err("mouse click injection requires Windows".into())
}

#[cfg(not(windows))]
pub fn inject_text_tagged(_text: &str) -> Result<(), String> {
    Err("text injection requires Windows".into())
}


/// Current physical cursor position in virtual-desktop coordinates.
#[cfg(windows)]
pub fn cursor_position() -> Option<(i32, i32)> {
    use windows::Win32::Foundation::POINT;
    use windows::Win32::UI::WindowsAndMessaging::GetCursorPos;
    unsafe {
        let mut pt = POINT::default();
        if GetCursorPos(&mut pt).is_ok() {
            Some((pt.x, pt.y))
        } else {
            None
        }
    }
}

#[cfg(not(windows))]
pub fn cursor_position() -> Option<(i32, i32)> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(windows)]
    fn wait_for_hooks(monitor: &InputPreemptionMonitor) -> bool {
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(3);
        while !monitor.hooks_installed() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(5));
        }
        monitor.hooks_installed()
    }

    #[test]
    fn monitor_reports_monotonic_sequence() {
        let _guard = crate::claims::test_guard();
        let monitor = InputPreemptionMonitor::start().unwrap();
        assert_eq!(monitor.sequence(), INPUT_EVENT_SEQ.load(Ordering::Relaxed));
        assert!(monitor.drain().is_empty());
        monitor.shutdown();
        #[cfg(windows)]
        assert_eq!(HOOK_THREAD_ID.load(Ordering::SeqCst), 0);
    }

    #[cfg(windows)]
    #[test]
    fn shutdown_joins_hook_thread_and_allows_restart() {
        let _guard = crate::claims::test_guard();
        let first = InputPreemptionMonitor::start().unwrap();
        assert!(wait_for_hooks(&first), "hooks must install on start");
        first.shutdown();
        assert_eq!(
            HOOK_THREAD_ID.load(Ordering::SeqCst),
            0,
            "shutdown must wait for the hook thread to exit (issue #125)"
        );
        assert_eq!(ACTIVE_HOOK_GENERATION.load(Ordering::SeqCst), 0);
        // In-process restart: a fresh start must be able to install hooks again.
        let second = InputPreemptionMonitor::start().unwrap();
        assert!(wait_for_hooks(&second), "restart must reinstall hooks");
        second.shutdown();
        assert_eq!(HOOK_THREAD_ID.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn driver_gates_are_per_device_and_expire() {
        let gate = DriverInjectionGate::new();
        gate.note_at(2, 1_000_000);
        assert!(gate.consume_at(1_050_000));
        assert!(gate.consume_at(1_050_001));
        assert!(!gate.consume_at(1_050_002), "exactly the booked count is consumed");
        // A booking whose event never arrived expires; real input passes through.
        gate.note_at(1, 2_000_000);
        assert!(!gate.consume_at(2_000_000 + DRIVER_INJECTION_TTL_US + 1));
        assert!(!gate.consume_at(2_000_000 + DRIVER_INJECTION_TTL_US + 2));
        assert!(!gate.consume_at(0), "no booking at all never matches");
    }

    #[test]
    fn driver_bookings_do_not_cross_consume() {
        let mouse = DriverInjectionGate::new();
        let keyboard = DriverInjectionGate::new();
        mouse.note_at(1, 10_000);
        assert!(
            !keyboard.consume_at(10_001),
            "a mouse stroke must never be consumed by the keyboard gate (issue #111)"
        );
        assert!(mouse.consume_at(10_001));
        keyboard.note_at(1, 20_000);
        assert!(!mouse.consume_at(20_001));
        assert!(keyboard.consume_at(20_001));
    }

    #[test]
    fn key_swallow_bitmap_pairs_exactly() {
        let map = KeySwallowMap::new();
        map.mark(0x41);
        map.mark(0x20);
        assert!(map.take(0x41));
        assert!(!map.take(0x41), "a key release is consumed only once");
        assert!(map.take(0x20));
        assert!(!map.take(0x10), "a key we never swallowed is not consumed");
        map.mark(300); // out of range: ignored, never panics
        assert!(!map.take(300));
        map.mark(0x41);
        map.clear();
        assert!(!map.take(0x41), "disconnect reset drops stale pairs");
    }

    #[test]
    fn ink_trigger_policy_resolution() {
        assert_eq!(resolve_ink_trigger("off"), InkTriggerMode::Off);
        assert_eq!(resolve_ink_trigger("OFF"), InkTriggerMode::Off);
        assert_eq!(resolve_ink_trigger("alt_space"), InkTriggerMode::AltSpace);
        assert_eq!(resolve_ink_trigger("space"), InkTriggerMode::Space);
        assert_eq!(resolve_ink_trigger(""), InkTriggerMode::Space);
        assert_eq!(resolve_ink_trigger("garbage"), InkTriggerMode::Space);
        assert!(!ink_trigger_allows(InkTriggerMode::Off, true));
        assert!(ink_trigger_allows(InkTriggerMode::Space, false));
        assert!(!ink_trigger_allows(InkTriggerMode::AltSpace, false));
        assert!(ink_trigger_allows(InkTriggerMode::AltSpace, true));
    }
}

#[cfg(not(windows))]
pub fn inject_mouse_move_tagged(_x: i32, _y: i32) -> Result<(), String> {
    Err("tagged mouse injection is only available on Windows".into())
}
