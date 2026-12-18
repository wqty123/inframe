use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

static INPUT_EVENT_SEQ: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_MOUSE_NACK_MS: AtomicU64 = AtomicU64::new(0);
#[cfg(windows)]
static LAST_KEY_NACK_MS: AtomicU64 = AtomicU64::new(0);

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
static HOOK_THREAD_ID: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);
#[cfg(windows)]
static MOUSE_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(windows)]
static QUIZ_CLICK_SWALLOWED: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
#[cfg(windows)]
static KEYBOARD_HOOK_HANDLE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
/// Count of in-flight driver-level (Interception) injected events (issue: CUA system-level
/// input). Hardware-stack events carry no `dwExtraInfo` tag — indistinguishable from real
/// input by design — so the hooks skip exactly the number of events we injected, via this
/// counter. The suppression window is microseconds: a real event squeezing in is lost to
/// preemption detection but never to delivery.
#[cfg(windows)]
static DRIVER_INJECTION_PENDING: std::sync::atomic::AtomicU32 = std::sync::atomic::AtomicU32::new(0);

/// Hook-thread hover state for L1 hit-region move forwarding (issue #83).
static L1_HOVER_INSIDE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
/// Drag capture state (issue #91 gap 2): after an LBUTTONDOWN inside an L1 hit
/// region, every move is forwarded AND swallowed until the up — slider/node
/// drags must not leak into the document underneath even when the cursor races
/// outside the control. Stores the capture timestamp (ms), 0 = inactive.
static L1_DRAG_SINCE_MS: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

/// Called by the interception backend AFTER each successful stroke send (issue
/// #84): per-stroke accounting stays exact even for multi-stroke humanized
/// sequences — injectors no longer pre-book events.
#[cfg(windows)]
/// Disconnect degradation (issue #97): when a control client vanishes mid-drag or
/// mid-click, its capture state must not keep swallowing the user's physical input.
/// Idempotent — safe to call on every pipe disconnect regardless of which client it was.
pub fn reset_interaction_capture_state() {
    #[cfg(windows)]
    {
        L1_DRAG_SINCE_MS.store(0, Ordering::Relaxed);
        QUIZ_CLICK_SWALLOWED.store(0, Ordering::SeqCst);
    }
}

pub fn note_driver_injection_sent(count: u32) {
    DRIVER_INJECTION_PENDING.fetch_add(count, Ordering::SeqCst);
}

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
        let _ = tx.send(event);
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
        // Hooks are process-global; respawning them on restart is harmless because the
        // previous hook thread exits with its message loop when the daemon process does,
        // and within one process we keep exactly one thread via HOOK_THREAD_ID.
        let already_running = HOOK_THREAD_ID.load(Ordering::SeqCst) != 0;
        if !already_running {
            spawn_hook_thread()?;
        }
        Ok(Self {
            events: Mutex::new(rx),
        })
    }

    /// Stops event delivery for this monitor instance and releases the sender slot so the
    /// monitor can be restarted in-process (daemon lifecycle restart support).
    pub fn shutdown(&self) {
        #[cfg(windows)]
        {
            if let Ok(mut slot) = EVENT_TX.lock() {
                *slot = None;
            }
            // Ask the hook thread's message loop to exit so UnhookWindowsHookEx actually
            // runs; without WM_QUIT the thread parks in GetMessageW forever (issue #65).
            let tid = HOOK_THREAD_ID.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    use windows::Win32::UI::WindowsAndMessaging::{PostThreadMessageW, WM_QUIT};
                    use windows::Win32::Foundation::{LPARAM, WPARAM};
                    let _ = PostThreadMessageW(tid, WM_QUIT, WPARAM(0), LPARAM(0));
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

#[cfg(windows)]
fn spawn_hook_thread() -> Result<(), String> {
    std::thread::Builder::new()
        .name("inframe-input-hooks".into())
        .spawn(|| unsafe { hook_thread_main() })
        .map(|_| ())
        .map_err(|err| format!("failed to spawn input hook thread: {err}"))
}

#[cfg(windows)]
unsafe fn hook_thread_main() {
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::UI::Input::KeyboardAndMouse::VK_ESCAPE;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage,
        KBDLLHOOKSTRUCT, LLKHF_INJECTED, LLMHF_INJECTED, MSG, MSLLHOOKSTRUCT, WH_KEYBOARD_LL,
        WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_LBUTTONUP, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEWHEEL,
        WM_RBUTTONDOWN, WM_SYSKEYDOWN,
    };

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let hook = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            // Precise self-injection filtering: events carrying the daemon's own
            // dwExtraInfo tag are always synthetic-ours regardless of flag quirks.
            let is_self_injected = hook.dwExtraInfo == INFRAME_INJECTED_TAG;
            // Driver-injected events arrive flag-clean like real hardware; the pending
            // counter tells our own injections apart. fetch_update-style decrement only
            // when nonzero so real input never absorbs the accounting.
            let driver_ours = hook.flags & LLMHF_INJECTED == 0
                && DRIVER_INJECTION_PENDING
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                        // then(|| ..) not then_some(n - 1): the argument is eagerly
                        // evaluated, so n=0 would compute 0-1 -> underflow panic inside
                        // a non-unwinding hook callback -> process abort.
                        (n > 0).then(|| n - 1)
                    })
                    .is_ok();
            if !is_self_injected && !driver_ours && hook.flags & LLMHF_INJECTED == 0 {
                match wparam.0 as u32 {
                    WM_MOUSEMOVE => {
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
                        // Drag capture (issue #91 gap 2): moves during an L1 drag are
                        // swallowed so the PDF underneath never sees stray selection
                        // drags — even when the cursor leaves the control bounds.
                        if L1_DRAG_SINCE_MS.load(Ordering::Relaxed) != 0 {
                            // Self-heal: button physically released without a visible UP
                            // (UIPI edge) releases capture after 2s.
                            let since = L1_DRAG_SINCE_MS.load(Ordering::Relaxed);
                            if now_ms() as usize - since > 2_000
                                && unsafe {
                                    windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(
                                        windows::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON.0 as i32,
                                    )
                                } >= 0
                            {
                                L1_DRAG_SINCE_MS.store(0, Ordering::Relaxed);
                            } else {
                                crate::webview2_layer::queue_mouse_forward(512, hook.pt.x, hook.pt.y);
                                return LRESULT(1);
                            }
                        }
                    }
                    WM_MOUSEWHEEL => {
                        // Wheel over an L1 component scrolls the component (issue #84):
                        // forward + swallow, same contract as clicks — zero focus
                        // change and the app beneath does not double-scroll. Outside
                        // regions it is genuine physical input and preempts as before.
                        if crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y) {
                            let delta = (hook.mouseData >> 16) as i16 as i32;
                            crate::webview2_layer::queue_mouse_forward_wheel(522, delta, hook.pt.x, hook.pt.y);
                            return LRESULT(1);
                        }
                        note_physical_input("mouse", "physical_mouse_button_or_wheel");
                    }
                    WM_LBUTTONDOWN | WM_LBUTTONUP | WM_RBUTTONDOWN | WM_MBUTTONDOWN => {
                        // Interactive-card routing BEFORE preemption bookkeeping (issue #74):
                        // a click consumed by a quiz card is not a physical-input preemption
                        // event — it must neither advance INPUT_EVENT_SEQ nor emit input.nack,
                        // otherwise answering a quiz kills a concurrently prepared act.
                        if wparam.0 as u32 == WM_LBUTTONDOWN {
                            // L1 hit-region routing (issue #81 upgrade A): physical clicks
                            // inside an interactive L1 component are swallowed and replayed
                            // into the WebView through SendMouseInput — zero focus change,
                            // zero cursor motion, and the underlying app never sees them.
                            // Everything outside the regions passes through untouched.
                            if crate::webview2_layer::hit_test(hook.pt.x, hook.pt.y) {
                                crate::webview2_layer::queue_mouse_forward(513, hook.pt.x, hook.pt.y);
                                QUIZ_CLICK_SWALLOWED.store(now_ms() as usize, Ordering::SeqCst);
                                L1_DRAG_SINCE_MS.store(now_ms() as usize, Ordering::Relaxed);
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
                                QUIZ_CLICK_SWALLOWED.store(now_ms() as usize, Ordering::SeqCst);
                                return LRESULT(1);
                            }
                        }
                        if wparam.0 as u32 == WM_LBUTTONUP {
                            L1_DRAG_SINCE_MS.store(0, Ordering::Relaxed);
                            if QUIZ_CLICK_SWALLOWED.swap(0, Ordering::SeqCst) != 0 {
                                crate::webview2_layer::queue_mouse_forward(514, hook.pt.x, hook.pt.y);
                                return LRESULT(1);
                            }
                        }
                        // Self-heal (issue #84): a swallowed DOWN whose UP never arrives
                        // (UIPI blocks the LL hook above our integrity level, or the
                        // press was interrupted) must not stick forever and eat the
                        // NEXT unrelated UP — expire the swallow after 2s or when the
                        // physical button is already released.
                        if wparam.0 as u32 != WM_LBUTTONUP {
                            let stamp = QUIZ_CLICK_SWALLOWED.load(Ordering::SeqCst);
                            if stamp != 0
                                && (now_ms() as usize - stamp > 2_000
                                    || unsafe {
                                        windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(
                                            windows::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON.0 as i32,
                                        )
                                    } >= 0)
                            {
                                QUIZ_CLICK_SWALLOWED.store(0, Ordering::SeqCst);
                            }
                        }
                        // Reaching here means the input was not consumed by an interactive
                        // card — genuine physical input that preempts automation.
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
            // Same precise self-injection filter as the mouse hook: synthetic keys
            // carrying the daemon tag must never be misread as physical preemption.
            let is_self_injected = hook.dwExtraInfo == INFRAME_INJECTED_TAG;
            let driver_ours = !hook.flags.contains(LLKHF_INJECTED)
                && DRIVER_INJECTION_PENDING
                    .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| {
                        (n > 0).then(|| n - 1)
                    })
                    .is_ok();
            if !is_self_injected
                && !driver_ours
                && !hook.flags.contains(LLKHF_INJECTED)
                && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN)
            {
                // Spatial ink typing (issue #96): when ink is active every keystroke
                // routes into the page editor — swallowed so the host underneath
                // never sees them. Enter/Esc are handled inside the page (submit /
                // undo); the daemon only needs to forward faithfully.
                if crate::spatial_ink::ink_active() {
                    let down = matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN);
                    crate::spatial_ink::ink_forward_key(hook.vkCode, down);
                    return LRESULT(1);
                }
                // Space guard: a spacebar press with no editable text context opens
                // ink at the cursor — consumed so it never reaches the desktop/PDF.
                // Trigger policy (issue #96): `space` per spec default; `alt_space` for
                // hosts where bare space is meaningful (video pause); `off` disables.
                let ink_trigger_ok = match std::env::var("INFRAME_INK_TRIGGER")
                    .unwrap_or_else(|_| "space".to_string())
                    .as_str()
                {
                    "off" => false,
                    "alt_space" => unsafe {
                        windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(
                            windows::Win32::UI::Input::KeyboardAndMouse::VK_MENU.0 as i32,
                        ) < 0
                    },
                    _ => true,
                };
                if hook.vkCode == u32::from(windows::Win32::UI::Input::KeyboardAndMouse::VK_SPACE.0)
                    && ink_trigger_ok
                    && !crate::spatial_ink::foreground_is_text_editable()
                {
                    let mut pt = windows::Win32::Foundation::POINT::default();
                    if unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut pt) }.is_ok() {
                        crate::spatial_ink::ink_activate_at(pt.x, pt.y);
                    }
                    return LRESULT(1);
                }
                if hook.vkCode == u32::from(VK_ESCAPE.0) {
                    // Esc over an L1 component (issue #84): the user is dismissing a
                    // card popup/hint, not cancelling the streaming layer — forward
                    // the key to the host page instead of triggering global
                    // CancelEphemeral. The event still passes through unswallowed;
                    // only our own preemption bookkeeping is skipped.
                    let mut pt = windows::Win32::Foundation::POINT::default();
                    let over_l1 = unsafe {
                        windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut pt).is_ok()
                    } && crate::webview2_layer::hit_test(pt.x, pt.y);
                    if over_l1 {
                        crate::webview2_layer::queue_json(
                            serde_json::json!({"kind": "key", "key": "escape"}).to_string(),
                        );
                    } else {
                        note_physical_input("esc", "physical_escape_key");
                    }
                } else {
                    note_physical_input("key", "physical_keyboard_input");
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    HOOK_THREAD_ID.store(
        windows::Win32::System::Threading::GetCurrentThreadId(),
        Ordering::SeqCst,
    );
    unsafe {
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0);
        let keyboard_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0);
        if mouse_hook.is_err() || keyboard_hook.is_err() {
            // Half-success rollback (issue #70): release whichever hook did install —
            // an orphaned low-level mouse hook keeps firing into a process that can no
            // longer service it — and reset HOOK_THREAD_ID so a later restart is possible.
            use windows::Win32::UI::WindowsAndMessaging::UnhookWindowsHookEx;
            if let Ok(hook) = &mouse_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            if let Ok(hook) = &keyboard_hook {
                let _ = UnhookWindowsHookEx(*hook);
            }
            HOOK_THREAD_ID.store(0, Ordering::SeqCst);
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
#[cfg(windows)]
pub fn inject_text_tagged(text: &str) -> Result<(), String> {
    // Driver-level ASCII typing first (hardware-level scan codes); characters that have
    // no scan-code representation (CJK etc.) fall through to tagged SendInput.
    let mut remainder: Option<String> = None;
    if crate::input_backends::interception_available() {
        // Split ASCII (driver-typed, per-stroke pending counted at send) from
        // characters with no scan-code representation (CJK) that fall through to
        // the tagged SendInput path below.
        use windows::Win32::UI::Input::KeyboardAndMouse::VkKeyScanW;
        let mut ascii_only = String::new();
        let mut leftover = String::new();
        for ch in text.chars() {
            let packed: i16 = if ch.is_ascii() {
                unsafe { VkKeyScanW(ch as u16) }
            } else {
                -1
            };
            if packed >= 0 {
                ascii_only.push(ch);
            } else {
                leftover.push(ch);
            }
        }
        match crate::input_backends::interception_text_ascii(&ascii_only) {
            Ok(0) => {
                if leftover.is_empty() {
                    return Ok(());
                }
                remainder = Some(leftover);
            }
            _ => {
                remainder = Some(text.to_string());
            }
        }
    }
    let text = remainder.as_deref().unwrap_or(text);
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE,
    };
    let mut inputs: Vec<INPUT> = Vec::with_capacity(text.len() * 4);
    for unit in text.encode_utf16() {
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
        return Ok(());
    }
    unsafe {
        let sent = SendInput(&inputs, std::mem::size_of::<INPUT>() as i32);
        if sent as usize != inputs.len() {
            return Err(format!("SendInput injected {sent}/{} key events", inputs.len()));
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

    #[test]
    fn monitor_reports_monotonic_sequence() {
        let monitor = InputPreemptionMonitor::start().unwrap();
        assert_eq!(monitor.sequence(), INPUT_EVENT_SEQ.load(Ordering::Relaxed));
        assert!(monitor.drain().is_empty());
    }
}

#[cfg(not(windows))]
pub fn inject_mouse_move_tagged(_x: i32, _y: i32) -> Result<(), String> {
    Err("tagged mouse injection is only available on Windows".into())
}
