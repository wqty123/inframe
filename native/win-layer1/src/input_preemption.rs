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

#[cfg(windows)]
static EVENT_TX: std::sync::OnceLock<mpsc::Sender<InputNackEvent>> = std::sync::OnceLock::new();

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
    let callback = PHYSICAL_INPUT_CANCEL_CALLBACK
        .lock()
        .ok()
        .and_then(|slot| slot.clone());
    if let Some(callback) = callback {
        callback();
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
    if let Some(tx) = event_sender() {
        let _ = tx.send(event);
    }
}

#[cfg(windows)]
pub fn note_target_invalid(reason: &str) {
    note_physical_input("target_invalid", reason);
}

#[cfg(windows)]
fn event_sender() -> Option<&'static mpsc::Sender<InputNackEvent>> {
    EVENT_TX.get()
}

pub struct InputPreemptionMonitor {
    events: Mutex<Receiver<InputNackEvent>>,
}

impl InputPreemptionMonitor {
    #[cfg(windows)]
    pub fn start() -> Result<Self, String> {
        let (tx, rx) = mpsc::channel();
        let first = EVENT_TX.set(tx).is_ok();
        if !first {
            return Err("input preemption monitor is already started".into());
        }
        spawn_hook_thread()?;
        Ok(Self {
            events: Mutex::new(rx),
        })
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
        WH_MOUSE_LL, WM_KEYDOWN, WM_LBUTTONDOWN, WM_MBUTTONDOWN, WM_MOUSEMOVE, WM_MOUSEWHEEL,
        WM_RBUTTONDOWN, WM_SYSKEYDOWN,
    };

    unsafe extern "system" fn mouse_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        if code >= 0 {
            let hook = &*(lparam.0 as *const MSLLHOOKSTRUCT);
            if hook.flags & LLMHF_INJECTED == 0 {
                match wparam.0 as u32 {
                    WM_MOUSEMOVE => note_physical_input("mouse", "physical_mouse_move"),
                    WM_LBUTTONDOWN | WM_RBUTTONDOWN | WM_MBUTTONDOWN | WM_MOUSEWHEEL => {
                        note_physical_input("mouse", "physical_mouse_button_or_wheel")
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
            if !hook.flags.contains(LLKHF_INJECTED)
                && matches!(wparam.0 as u32, WM_KEYDOWN | WM_SYSKEYDOWN)
            {
                if hook.vkCode == u32::from(VK_ESCAPE.0) {
                    note_physical_input("esc", "physical_escape_key");
                } else {
                    note_physical_input("key", "physical_keyboard_input");
                }
            }
        }
        CallNextHookEx(None, code, wparam, lparam)
    }

    unsafe {
        let mouse_hook = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_proc), None, 0);
        let keyboard_hook = SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_proc), None, 0);
        if mouse_hook.is_err() || keyboard_hook.is_err() {
            tracing::warn!("failed to install low-level input preemption hooks");
            return;
        }
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).0 > 0 {
            let _ = TranslateMessage(&message);
            DispatchMessageW(&message);
        }
    }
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
