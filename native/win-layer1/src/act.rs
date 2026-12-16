//! Reversible OS action primitives: `prepare → (preview) → commit → rollback`.
//!
//! Two layers:
//! - **Pure contract** ([`ActionOp`], [`ActionLifecycle`], [`validate_op`], [`check_policy`]):
//!   the same fail-closed rules as `runtime/src/executor.ts` — hard-protected target kinds
//!   (`password_field`, `secure_input`) are unconditionally blocked, `read_only` denies all
//!   writes, `confirm_writes` and irreversible actions require an explicit host confirmation,
//!   and lifecycle transitions are single-shot (no double prepare / double rollback).
//! - **OS engine** ([`ActionEngine`], `#[cfg(windows)]` paths): `enigo` pointer/keyboard
//!   injection and Win32 `IDesktopWallpaper` COM wallpaper get/set with rollback to the
//!   previous wallpaper. Injection is tagged with `INFRAME_INJECT_TAG` in `dwExtraInfo` so
//!   the physical-override detector can distinguish synthetic from human input.

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::VecDeque;

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActError {
    pub code: String,
    pub message: String,
}

impl ActError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self { code: code.to_string(), message: message.into() }
    }
}

impl std::fmt::Display for ActError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for ActError {}

// ---------------------------------------------------------------------------
// Action contract
// ---------------------------------------------------------------------------

/// Target kinds that may never be mutated by automation (no bypass flag exists).
pub const HARD_PROTECTED_TARGET_KINDS: [&str; 2] = ["password_field", "secure_input"];

/// `dwExtraInfo` marker attached to every synthetic input event produced by this daemon.
pub const INFRAME_INJECT_TAG: usize = 0x494E_4652; // "INFR"

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionOp {
    pub id: String,
    pub kind: String,
    pub summary: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub target_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub irreversible: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionMode {
    ReadOnly,
    ConfirmWrites,
    FullAccess,
}

impl Default for PermissionMode {
    fn default() -> Self {
        PermissionMode::ConfirmWrites
    }
}

#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExecuteOptions {
    #[serde(default)]
    pub preview: bool,
    #[serde(default)]
    pub permission_mode: Option<PermissionMode>,
    /// Host confirmation result for this call. `None` = no confirmation callback present.
    #[serde(default)]
    pub confirmed: Option<bool>,
}

impl Default for ExecuteOptions {
    fn default() -> Self {
        Self { preview: false, permission_mode: None, confirmed: None }
    }
}

/// Returns `true` for target kinds that are unconditionally blocked.
pub fn is_hard_protected_target(target_kind: Option<&str>) -> bool {
    target_kind.map(|k| HARD_PROTECTED_TARGET_KINDS.contains(&k)).unwrap_or(false)
}

/// Validates the op shape and the hard-protected invariant.
pub fn validate_op(op: &ActionOp) -> Result<(), ActError> {
    if op.id.trim().is_empty() {
        return Err(ActError::new("INVALID_ACTION", "action id must not be empty"));
    }
    if op.kind.trim().is_empty() {
        return Err(ActError::new("INVALID_ACTION", "action kind must not be empty"));
    }
    if let Some(t) = op.target_kind.as_deref() {
        if is_hard_protected_target(Some(t)) {
            return Err(ActError::new(
                "PROTECTED_TARGET_BLOCKED",
                format!("Refusing to mutate hard-protected target kind \"{t}\""),
            ));
        }
    }
    Ok(())
}

/// Mirrors `ReversibleExecutor.execute` policy checks (before any OS side effect).
pub fn check_policy(op: &ActionOp, mode: PermissionMode, confirmed: Option<bool>) -> Result<(), ActError> {
    validate_op(op)?;
    if mode == PermissionMode::ReadOnly {
        return Err(ActError::new("PERMISSION_DENIED", "Write actions are blocked in read_only mode"));
    }
    let irreversible = op.irreversible.unwrap_or(false);
    if mode == PermissionMode::ConfirmWrites || irreversible {
        let reason = if irreversible { "irreversible_action" } else { "confirm_writes" };
        match confirmed {
            None => {
                return Err(ActError::new(
                    "CONFIRMATION_REQUIRED",
                    format!("Host confirmation is required for \"{}\" ({reason})", op.id),
                ));
            }
            Some(false) => {
                return Err(ActError::new("CONFIRMATION_REJECTED", format!("User rejected action \"{}\"", op.id)));
            }
            Some(true) => {}
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActionState {
    Prepared,
    Previewed,
    Committed,
    RolledBack,
    Failed,
}

/// Pure single-action lifecycle state machine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ActionLifecycle {
    pub id: String,
    pub state: ActionState,
    pub previewed: bool,
}

impl ActionLifecycle {
    pub fn prepare(id: &str) -> Self {
        Self { id: id.to_string(), state: ActionState::Prepared, previewed: false }
    }

    /// Returns `true` when the state actually changed (a preview hook may be absent).
    pub fn mark_previewed(&mut self) -> Result<bool, ActError> {
        match self.state {
            ActionState::Prepared => {
                self.state = ActionState::Previewed;
                self.previewed = true;
                Ok(true)
            }
            other => Err(ActError::new(
                "INVALID_TRANSITION",
                format!("cannot preview '{}' from {other:?}", self.id),
            )),
        }
    }

    pub fn commit(&mut self) -> Result<(), ActError> {
        match self.state {
            ActionState::Prepared | ActionState::Previewed => {
                self.state = ActionState::Committed;
                Ok(())
            }
            other => Err(ActError::new(
                "INVALID_TRANSITION",
                format!("cannot commit '{}' from {other:?}", self.id),
            )),
        }
    }

    pub fn fail(&mut self) {
        if matches!(self.state, ActionState::Prepared | ActionState::Previewed) {
            self.state = ActionState::Failed;
        }
    }

    /// Rollback is allowed once from Prepared / Previewed / Committed / Failed.
    pub fn rollback(&mut self) -> Result<(), ActError> {
        match self.state {
            ActionState::RolledBack => Err(ActError::new(
                "ALREADY_ROLLED_BACK",
                format!("action '{}' was already rolled back", self.id),
            )),
            _ => {
                self.state = ActionState::RolledBack;
                Ok(())
            }
        }
    }
}

// ---------------------------------------------------------------------------
// Payload helpers (pure)
// ---------------------------------------------------------------------------

pub fn payload_str<'a>(payload: Option<&'a Value>, key: &str) -> Result<&'a str, ActError> {
    payload
        .and_then(|p| p.get(key))
        .and_then(|v| v.as_str())
        .ok_or_else(|| ActError::new("INVALID_PAYLOAD", format!("missing string payload field '{key}'")))
}

pub fn payload_i64(payload: Option<&Value>, key: &str) -> Result<i64, ActError> {
    payload
        .and_then(|p| p.get(key))
        .and_then(|v| v.as_i64())
        .ok_or_else(|| ActError::new("INVALID_PAYLOAD", format!("missing integer payload field '{key}'")))
}

pub fn payload_opt_i64(payload: Option<&Value>, key: &str) -> Result<Option<i64>, ActError> {
    match payload.and_then(|p| p.get(key)) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_i64()
            .map(Some)
            .ok_or_else(|| ActError::new("INVALID_PAYLOAD", format!("payload field '{key}' must be an integer"))),
    }
}

pub fn payload_opt_str<'a>(payload: Option<&'a Value>, key: &str) -> Result<Option<&'a str>, ActError> {
    match payload.and_then(|p| p.get(key)) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => v
            .as_str()
            .map(Some)
            .ok_or_else(|| ActError::new("INVALID_PAYLOAD", format!("payload field '{key}' must be a string"))),
    }
}

/// Strips common Windows verbatim/extension quirks for a friendly comparison.
pub fn is_absolute_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    let drive = b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'\\' || b[2] == b'/');
    let unc = p.starts_with("\\\\");
    drive || unc
}

pub fn op_irreversible(op: &ActionOp) -> bool {
    op.irreversible.unwrap_or(false) || op.kind == "shell.open"
}

// ---------------------------------------------------------------------------
// Undo operations
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq)]
pub enum UndoOp {
    PointerRestore { x: i32, y: i32 },
    WallpaperRestore { monitor_id: Option<String>, previous: String },
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionResult {
    pub id: String,
    pub kind: String,
    pub state: ActionState,
    pub summary: String,
    pub undo_available: bool,
    pub previewed: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RollbackReport {
    pub rolled_back: Vec<String>,
    pub count: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub skipped: Vec<String>,
}

struct ActionRecord {
    op: ActionOp,
    lifecycle: ActionLifecycle,
    undo: Vec<UndoOp>,
}

// ---------------------------------------------------------------------------
// enigo key mapping (pure)
// ---------------------------------------------------------------------------

#[cfg(windows)]
fn enigo_key(name: &str) -> Result<enigo::Key, ActError> {
    use enigo::Key;
    let lower = name.trim().to_ascii_lowercase();
    let k = match lower.as_str() {
        "enter" | "return" => Key::Return,
        "esc" | "escape" => Key::Escape,
        "tab" => Key::Tab,
        "space" => Key::Space,
        "backspace" => Key::Backspace,
        "delete" | "del" => Key::Delete,
        "insert" | "ins" => Key::Insert,
        "home" => Key::Home,
        "end" => Key::End,
        "pageup" | "pgup" => Key::PageUp,
        "pagedown" | "pgdn" => Key::PageDown,
        "up" | "uparrow" => Key::UpArrow,
        "down" | "downarrow" => Key::DownArrow,
        "left" | "leftarrow" => Key::LeftArrow,
        "right" | "rightarrow" => Key::RightArrow,
        "ctrl" | "control" => Key::Control,
        "shift" => Key::Shift,
        "alt" => Key::Alt,
        "meta" | "win" | "super" => Key::Meta,
        "f1" => Key::F1,
        "f2" => Key::F2,
        "f3" => Key::F3,
        "f4" => Key::F4,
        "f5" => Key::F5,
        "f6" => Key::F6,
        "f7" => Key::F7,
        "f8" => Key::F8,
        "f9" => Key::F9,
        "f10" => Key::F10,
        "f11" => Key::F11,
        "f12" => Key::F12,
        _ => {
            let mut chars = name.trim().chars();
            match (chars.next(), chars.next()) {
                (Some(c), None) => Key::Unicode(c),
                _ => return Err(ActError::new("INVALID_PAYLOAD", format!("unsupported key '{name}'"))),
            }
        }
    };
    Ok(k)
}

/// Splits `"ctrl+shift+t"` into modifiers + main key name.
#[cfg(windows)]
fn parse_key_combo(combo: &str) -> Result<(Vec<enigo::Key>, enigo::Key), ActError> {
    let parts: Vec<&str> = combo.split('+').map(str::trim).filter(|s| !s.is_empty()).collect();
    if parts.is_empty() {
        return Err(ActError::new("INVALID_PAYLOAD", "empty key combo"));
    }
    let main = *parts.last().unwrap();
    let mut mods = Vec::new();
    for p in &parts[..parts.len() - 1] {
        mods.push(enigo_key(p)?);
    }
    Ok((mods, enigo_key(main)?))
}

// ---------------------------------------------------------------------------
// Platform implementation
// ---------------------------------------------------------------------------

#[cfg(windows)]
mod platform {
    use super::*;
    use enigo::{Axis, Button, Coordinate, Direction, Enigo, Keyboard, Mouse, Settings};
    use windows::core::{HSTRING, PCWSTR};
    use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_APARTMENTTHREADED};
    use windows::Win32::UI::Shell::{DesktopWallpaper, IDesktopWallpaper, ShellExecuteW};
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::SW_SHOWNORMAL;

    pub struct Platform {
        enigo: Option<Enigo>,
        com_ready: bool,
    }

    fn wide(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    impl Platform {
        pub fn new() -> Self {
            Self { enigo: None, com_ready: false }
        }

        fn enigo(&mut self) -> Result<&mut Enigo, ActError> {
            if self.enigo.is_none() {
                let mut settings = Settings::default();
                settings.windows_dw_extra_info = Some(INFRAME_INJECT_TAG);
                settings.release_keys_when_dropped = true;
                let e = Enigo::new(&settings)
                    .map_err(|e| ActError::new("INPUT_INJECTION_UNAVAILABLE", format!("enigo init: {e}")))?;
                self.enigo = Some(e);
            }
            Ok(self.enigo.as_mut().unwrap())
        }

        fn wallpaper(&mut self) -> Result<IDesktopWallpaper, ActError> {
            if !self.com_ready {
                unsafe {
                    let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
                }
                self.com_ready = true;
            }
            unsafe { CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL) }
                .map_err(|e| ActError::new("WALLPAPER_UNAVAILABLE", format!("CoCreateInstance(DesktopWallpaper): {e}")))
        }

        fn pwstr_to_string_free(p: windows::core::PWSTR) -> Result<String, ActError> {
            if p.is_null() {
                return Err(ActError::new("WALLPAPER_FAILED", "COM returned a null string"));
            }
            let s = unsafe { p.to_string() }.map_err(|e| ActError::new("WALLPAPER_FAILED", format!("PWSTR: {e}")));
            unsafe { CoTaskMemFree(Some(p.0 as *const std::ffi::c_void)) };
            s
        }

        pub fn resolve_monitor_id(&mut self, index: u32) -> Result<String, ActError> {
            let wp = self.wallpaper()?;
            let count = unsafe { wp.GetMonitorDevicePathCount() }
                .map_err(|e| ActError::new("WALLPAPER_FAILED", format!("GetMonitorDevicePathCount: {e}")))?;
            if index >= count {
                return Err(ActError::new(
                    "WALLPAPER_FAILED",
                    format!("monitor index {index} out of range (count {count})"),
                ));
            }
            let pw = unsafe { wp.GetMonitorDevicePathAt(index) }
                .map_err(|e| ActError::new("WALLPAPER_FAILED", format!("GetMonitorDevicePathAt: {e}")))?;
            Self::pwstr_to_string_free(pw)
        }

        pub fn get_wallpaper(&mut self, monitor_id: Option<&str>) -> Result<String, ActError> {
            let wp = self.wallpaper()?;
            let w = monitor_id.map(wide);
            let pw = unsafe {
                match &w {
                    Some(w) => wp.GetWallpaper(PCWSTR(w.as_ptr())),
                    None => wp.GetWallpaper(PCWSTR::null()),
                }
            }
            .map_err(|e| ActError::new("WALLPAPER_FAILED", format!("GetWallpaper: {e}")))?;
            Self::pwstr_to_string_free(pw)
        }

        pub fn set_wallpaper(&mut self, monitor_id: Option<&str>, path: &str) -> Result<(), ActError> {
            let wp = self.wallpaper()?;
            let wa = wide(path);
            let wm = monitor_id.map(wide);
            unsafe {
                match &wm {
                    Some(m) => wp.SetWallpaper(PCWSTR(m.as_ptr()), PCWSTR(wa.as_ptr())),
                    None => wp.SetWallpaper(PCWSTR::null(), PCWSTR(wa.as_ptr())),
                }
            }
            .map_err(|e| ActError::new("WALLPAPER_FAILED", format!("SetWallpaper: {e}")))
        }

        pub fn pointer_location(&mut self) -> Result<(i32, i32), ActError> {
            self.enigo()?
                .location()
                .map_err(|e| ActError::new("INPUT_INJECTION_FAILED", format!("pointer location: {e}")))
        }

        pub fn pointer_move(&mut self, x: i32, y: i32) -> Result<(), ActError> {
            self.enigo()?
                .move_mouse(x, y, Coordinate::Abs)
                .map_err(|e| ActError::new("INPUT_INJECTION_FAILED", format!("move_mouse: {e}")))
        }

        pub fn pointer_button_click(&mut self, button: &str) -> Result<(), ActError> {
            let b = match button.to_ascii_lowercase().as_str() {
                "left" => Button::Left,
                "right" => Button::Right,
                "middle" => Button::Middle,
                other => return Err(ActError::new("INVALID_PAYLOAD", format!("unsupported button '{other}'"))),
            };
            self.enigo()?
                .button(b, Direction::Click)
                .map_err(|e| ActError::new("INPUT_INJECTION_FAILED", format!("button: {e}")))
        }

        pub fn pointer_scroll(&mut self, delta: i32, axis: &str) -> Result<(), ActError> {
            let ax = match axis.to_ascii_lowercase().as_str() {
                "vertical" | "v" => Axis::Vertical,
                "horizontal" | "h" => Axis::Horizontal,
                other => return Err(ActError::new("INVALID_PAYLOAD", format!("unsupported axis '{other}'"))),
            };
            self.enigo()?
                .scroll(delta, ax)
                .map_err(|e| ActError::new("INPUT_INJECTION_FAILED", format!("scroll: {e}")))
        }

        pub fn type_text(&mut self, text: &str) -> Result<(), ActError> {
            self.enigo()?
                .text(text)
                .map_err(|e| ActError::new("INPUT_INJECTION_FAILED", format!("text: {e}")))
        }

        pub fn press_combo(&mut self, combo: &str) -> Result<(), ActError> {
            let (mods, key) = parse_key_combo(combo)?;
            let e = self.enigo()?;
            for m in &mods {
                e.key(*m, Direction::Press)
                    .map_err(|err| ActError::new("INPUT_INJECTION_FAILED", format!("key press: {err}")))?;
            }
            let res = e.key(key, Direction::Click);
            for m in mods.iter().rev() {
                let _ = e.key(*m, Direction::Release);
            }
            res.map_err(|err| ActError::new("INPUT_INJECTION_FAILED", format!("key click: {err}")))
        }

        pub fn shell_open(&mut self, target: &str) -> Result<(), ActError> {
            let verb = wide("open");
            let file = wide(target);
            let r = unsafe {
                ShellExecuteW(
                    HWND::default(),
                    PCWSTR(verb.as_ptr()),
                    PCWSTR(file.as_ptr()),
                    PCWSTR::null(),
                    PCWSTR::null(),
                    SW_SHOWNORMAL,
                )
            };
            if r.0 as isize > 32 {
                Ok(())
            } else {
                Err(ActError::new(
                    "SHELL_OPEN_FAILED",
                    format!("ShellExecuteW failed with code {}", r.0 as isize),
                ))
            }
        }
    }

    // Keep HSTRING import referenced for future SetWallpaper variants.
    #[allow(dead_code)]
    fn _hstring(s: &str) -> HSTRING {
        HSTRING::from(s)
    }
}

// ---------------------------------------------------------------------------
// ActionEngine
// ---------------------------------------------------------------------------

pub struct ActionEngine {
    #[cfg(windows)]
    platform: platform::Platform,
    records: VecDeque<ActionRecord>,
}

impl Default for ActionEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl ActionEngine {
    pub fn new() -> Self {
        Self {
            #[cfg(windows)]
            platform: platform::Platform::new(),
            records: VecDeque::new(),
        }
    }

    pub fn committed_count(&self) -> usize {
        self.records.iter().filter(|r| r.lifecycle.state == ActionState::Committed).count()
    }

    /// `prepare → (preview) → commit`; on any failure after `prepare` the partial work is
    /// rolled back. Nothing irreversible happens before the policy check passes.
    pub fn execute(&mut self, op: ActionOp, opts: &ExecuteOptions) -> Result<ActionResult, ActError> {
        let mode = opts.permission_mode.unwrap_or_default();
        // Hard-protected + policy checks happen before any OS side effect (fail-closed).
        let effective_op = ActionOp { irreversible: Some(op_irreversible(&op)), ..op.clone() };
        check_policy(&effective_op, mode, opts.confirmed)?;

        // 1) prepare: validate payload, capture undo state.
        let (undo, prepared) = self.prepare(&op)?;
        let mut lifecycle = ActionLifecycle::prepare(&op.id);
        let mut undo = undo;

        let result = (|| -> Result<(), ActError> {
            // 2) optional preview (side-effect-free by construction: prepare already snapshotted).
            if opts.preview {
                lifecycle.mark_previewed()?;
            }
            // 3) commit.
            self.commit(&op, &mut undo)?;
            lifecycle.commit()?;
            Ok(())
        })();

        match result {
            Ok(()) => {
                let out = ActionResult {
                    id: op.id.clone(),
                    kind: op.kind.clone(),
                    state: lifecycle.state,
                    summary: op.summary.clone(),
                    undo_available: undo.iter().any(|u| !matches!(u, UndoOp::None)),
                    previewed: lifecycle.previewed,
                };
                let _ = prepared;
                self.records.push_back(ActionRecord { op, lifecycle, undo });
                Ok(out)
            }
            Err(e) => {
                lifecycle.fail();
                // Roll back any partial effect from commit.
                let _ = self.rollback_undo(&op, &mut undo);
                if opts.preview {
                    // A preview that was not confirmed is discarded (rolled back).
                    lifecycle.rollback().ok();
                }
                Err(e)
            }
        }
    }

    /// Rollback LIFO: either a single action by `id` or (when `None`) every committed action.
    pub fn rollback(&mut self, id: Option<&str>) -> Result<RollbackReport, ActError> {
        let mut rolled_back = Vec::new();
        let mut skipped = Vec::new();
        match id {
            Some(target) => {
                if let Some(pos) = self.records.iter().rposition(|r| r.op.id == target) {
                    // pop target from the middle to preserve order of the rest
                    let mut rec = self.records.remove(pos).unwrap();
                    match self.rollback_record(&mut rec) {
                        Ok(()) => rolled_back.push(rec.op.id.clone()),
                        Err(e) => {
                            skipped.push(format!("{}: {}", rec.op.id, e.message));
                            return Err(e);
                        }
                    }
                } else {
                    return Err(ActError::new("ACTION_NOT_FOUND", format!("no action with id '{target}'")));
                }
            }
            None => {
                while let Some(mut rec) = self.records.pop_back() {
                    if rec.lifecycle.state == ActionState::RolledBack {
                        skipped.push(rec.op.id.clone());
                        continue;
                    }
                    match self.rollback_record(&mut rec) {
                        Ok(()) => rolled_back.push(rec.op.id.clone()),
                        Err(e) => skipped.push(format!("{}: {}", rec.op.id, e.message)),
                    }
                }
            }
        }
        let count = rolled_back.len();
        Ok(RollbackReport { rolled_back, count, skipped })
    }

    fn rollback_record(&mut self, rec: &mut ActionRecord) -> Result<(), ActError> {
        rec.lifecycle.rollback()?;
        let mut undo = std::mem::take(&mut rec.undo);
        self.rollback_undo(&rec.op, &mut undo)
    }

    fn rollback_undo(&mut self, op: &ActionOp, undo: &mut Vec<UndoOp>) -> Result<(), ActError> {
        let mut first_err = None;
        while let Some(u) = undo.pop() {
            let res = self.apply_undo(u);
            if let Err(e) = res {
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
        }
        match first_err {
            Some(e) => Err(ActError::new(
                &e.code,
                format!("rollback of '{}' incomplete: {}", op.id, e.message),
            )),
            None => Ok(()),
        }
    }

    fn apply_undo(&mut self, undo: UndoOp) -> Result<(), ActError> {
        match undo {
            UndoOp::None => Ok(()),
            UndoOp::PointerRestore { x, y } => {
                #[cfg(windows)]
                {
                    self.platform.pointer_move(x, y)
                }
                #[cfg(not(windows))]
                {
                    let _ = (x, y);
                    Err(ActError::new("PLATFORM_ERROR", "pointer restore requires Windows"))
                }
            }
            UndoOp::WallpaperRestore { monitor_id, previous } => {
                #[cfg(windows)]
                {
                    self.platform.set_wallpaper(monitor_id.as_deref(), &previous)
                }
                #[cfg(not(windows))]
                {
                    let _ = (monitor_id, previous);
                    Err(ActError::new("PLATFORM_ERROR", "wallpaper restore requires Windows"))
                }
            }
        }
    }

    /// Phase 1: validate + snapshot everything needed for rollback. No visible side effects.
    fn prepare(&mut self, op: &ActionOp) -> Result<(Vec<UndoOp>, bool), ActError> {
        let payload = op.payload.as_ref();
        match op.kind.as_str() {
            "pointer.move" => {
                let x = payload_i64(payload, "x")?;
                let y = payload_i64(payload, "y")?;
                let _ = (x, y);
                #[cfg(windows)]
                {
                    let (px, py) = self.platform.pointer_location()?;
                    Ok((vec![UndoOp::PointerRestore { x: px, y: py }], true))
                }
                #[cfg(not(windows))]
                {
                    Err(ActError::new("PLATFORM_ERROR", "pointer injection requires Windows"))
                }
            }
            "pointer.click" => {
                let _ = payload_opt_i64(payload, "x")?;
                let _ = payload_opt_i64(payload, "y")?;
                let button = payload_opt_str(payload, "button")?.unwrap_or("left");
                if !matches!(button.to_ascii_lowercase().as_str(), "left" | "right" | "middle") {
                    return Err(ActError::new("INVALID_PAYLOAD", format!("unsupported button '{button}'")));
                }
                #[cfg(windows)]
                {
                    let (px, py) = self.platform.pointer_location()?;
                    Ok((vec![UndoOp::PointerRestore { x: px, y: py }], true))
                }
                #[cfg(not(windows))]
                {
                    Err(ActError::new("PLATFORM_ERROR", "pointer injection requires Windows"))
                }
            }
            "pointer.scroll" => {
                let _ = payload_i64(payload, "delta")?;
                let axis = payload_opt_str(payload, "axis")?.unwrap_or("vertical");
                if !matches!(axis.to_ascii_lowercase().as_str(), "vertical" | "v" | "horizontal" | "h") {
                    return Err(ActError::new("INVALID_PAYLOAD", format!("unsupported axis '{axis}'")));
                }
                Ok((vec![UndoOp::None], false))
            }
            "keyboard.text" => {
                let text = payload_str(payload, "text")?;
                if text.len() > 64 * 1024 {
                    return Err(ActError::new("INVALID_PAYLOAD", "keyboard.text payload exceeds 64 KiB"));
                }
                Ok((vec![UndoOp::None], false))
            }
            "keyboard.key" => {
                let combo = payload_str(payload, "key")?;
                #[cfg(windows)]
                {
                    let _ = parse_key_combo(combo)?;
                }
                #[cfg(not(windows))]
                {
                    let _ = combo;
                }
                Ok((vec![UndoOp::None], false))
            }
            "wallpaper.set" => {
                let path = payload_str(payload, "path")?;
                if path.trim().is_empty() {
                    return Err(ActError::new("INVALID_PAYLOAD", "wallpaper.set needs a non-empty 'path'"));
                }
                let monitor_id = payload_opt_str(payload, "monitorId")?.map(str::to_string);
                let monitor_index = payload_opt_i64(payload, "monitorIndex")?;
                #[cfg(windows)]
                {
                    let monitor_id = match (monitor_id, monitor_index) {
                        (Some(id), _) => Some(id),
                        (None, Some(idx)) => {
                            if idx < 0 {
                                return Err(ActError::new("INVALID_PAYLOAD", "monitorIndex must be >= 0"));
                            }
                            Some(self.platform.resolve_monitor_id(idx as u32)?)
                        }
                        (None, None) => None, // all monitors
                    };
                    let previous = self.platform.get_wallpaper(monitor_id.as_deref())?;
                    Ok((vec![UndoOp::WallpaperRestore { monitor_id, previous }], true))
                }
                #[cfg(not(windows))]
                {
                    let _ = (monitor_id, monitor_index, path);
                    Err(ActError::new("PLATFORM_ERROR", "IDesktopWallpaper requires Windows"))
                }
            }
            "shell.open" => {
                let target = payload_str(payload, "target")?;
                if target.trim().is_empty() {
                    return Err(ActError::new("INVALID_PAYLOAD", "shell.open needs a non-empty 'target'"));
                }
                Ok((vec![UndoOp::None], false))
            }
            other => Err(ActError::new("UNSUPPORTED_KIND", format!("unsupported action kind '{other}'"))),
        }
    }

    /// Phase 2: perform the side effect. `undo` may be appended to (e.g. second-stage undo).
    fn commit(&mut self, op: &ActionOp, undo: &mut Vec<UndoOp>) -> Result<(), ActError> {
        let payload = op.payload.as_ref();
        match op.kind.as_str() {
            "pointer.move" => {
                let x = payload_i64(payload, "x")? as i32;
                let y = payload_i64(payload, "y")? as i32;
                #[cfg(windows)]
                {
                    self.platform.pointer_move(x, y)
                }
                #[cfg(not(windows))]
                {
                    let _ = (x, y);
                    Err(ActError::new("PLATFORM_ERROR", "pointer injection requires Windows"))
                }
            }
            "pointer.click" => {
                let x = payload_opt_i64(payload, "x")?;
                let y = payload_opt_i64(payload, "y")?;
                let button = payload_opt_str(payload, "button")?.unwrap_or("left").to_string();
                let count = payload_opt_i64(payload, "count")?.unwrap_or(1);
                if !(1..=5).contains(&count) {
                    return Err(ActError::new("INVALID_PAYLOAD", "count must be 1..=5"));
                }
                #[cfg(windows)]
                {
                    if let (Some(x), Some(y)) = (x, y) {
                        self.platform.pointer_move(x as i32, y as i32)?;
                    }
                    for _ in 0..count {
                        self.platform.pointer_button_click(&button)?;
                        if count > 1 {
                            std::thread::sleep(std::time::Duration::from_millis(40));
                        }
                    }
                    Ok(())
                }
                #[cfg(not(windows))]
                {
                    let _ = (x, y, button, count, undo);
                    Err(ActError::new("PLATFORM_ERROR", "pointer injection requires Windows"))
                }
            }
            "pointer.scroll" => {
                let delta = payload_i64(payload, "delta")? as i32;
                let axis = payload_opt_str(payload, "axis")?.unwrap_or("vertical").to_string();
                #[cfg(windows)]
                {
                    self.platform.pointer_scroll(delta, &axis)
                }
                #[cfg(not(windows))]
                {
                    let _ = (delta, axis);
                    Err(ActError::new("PLATFORM_ERROR", "pointer injection requires Windows"))
                }
            }
            "keyboard.text" => {
                let text = payload_str(payload, "text")?;
                #[cfg(windows)]
                {
                    self.platform.type_text(text)
                }
                #[cfg(not(windows))]
                {
                    let _ = text;
                    Err(ActError::new("PLATFORM_ERROR", "keyboard injection requires Windows"))
                }
            }
            "keyboard.key" => {
                let combo = payload_str(payload, "key")?;
                #[cfg(windows)]
                {
                    self.platform.press_combo(combo)
                }
                #[cfg(not(windows))]
                {
                    let _ = combo;
                    Err(ActError::new("PLATFORM_ERROR", "keyboard injection requires Windows"))
                }
            }
            "wallpaper.set" => {
                let path = payload_str(payload, "path")?;
                let monitor_id = match undo.iter().find_map(|u| match u {
                    UndoOp::WallpaperRestore { monitor_id, .. } => Some(monitor_id.clone()),
                    _ => None,
                }) {
                    Some(m) => m,
                    None => payload_opt_str(payload, "monitorId")?.map(str::to_string),
                };
                #[cfg(windows)]
                {
                    self.platform.set_wallpaper(monitor_id.as_deref(), path)
                }
                #[cfg(not(windows))]
                {
                    let _ = (monitor_id, path);
                    Err(ActError::new("PLATFORM_ERROR", "IDesktopWallpaper requires Windows"))
                }
            }
            "shell.open" => {
                let target = payload_str(payload, "target")?;
                #[cfg(windows)]
                {
                    self.platform.shell_open(target)
                }
                #[cfg(not(windows))]
                {
                    let _ = target;
                    Err(ActError::new("PLATFORM_ERROR", "shell.open requires Windows"))
                }
            }
            other => Err(ActError::new("UNSUPPORTED_KIND", format!("unsupported action kind '{other}'"))),
        }
    }
}

// ---------------------------------------------------------------------------
// Tests (pure state machine + policy + serde)
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn op(kind: &str, target: Option<&str>, irreversible: Option<bool>) -> ActionOp {
        ActionOp {
            id: "a1".into(),
            kind: kind.into(),
            summary: "s".into(),
            target_kind: target.map(str::to_string),
            irreversible,
            payload: None,
        }
    }

    #[test]
    fn hard_protected_targets_always_blocked() {
        for t in ["password_field", "secure_input"] {
            assert!(is_hard_protected_target(Some(t)));
            let e = validate_op(&op("keyboard.text", Some(t), None)).unwrap_err();
            assert_eq!(e.code, "PROTECTED_TARGET_BLOCKED");
            // Even full_access + explicit confirmation cannot bypass.
            let e = check_policy(&op("keyboard.text", Some(t), Some(true)), PermissionMode::FullAccess, Some(true)).unwrap_err();
            assert_eq!(e.code, "PROTECTED_TARGET_BLOCKED");
            let mut engine = ActionEngine::new();
            let err = engine
                .execute(
                    ActionOp { payload: Some(json!({"text":"x"})), ..op("keyboard.text", Some(t), None) },
                    &ExecuteOptions { preview: false, permission_mode: Some(PermissionMode::FullAccess), confirmed: Some(true) },
                )
                .unwrap_err();
            assert_eq!(err.code, "PROTECTED_TARGET_BLOCKED");
            assert_eq!(engine.committed_count(), 0);
        }
        assert!(!is_hard_protected_target(Some("button")));
        assert!(!is_hard_protected_target(None));
    }

    #[test]
    fn policy_modes_mirror_runtime_executor() {
        let a = op("pointer.scroll", Some("scroll_area"), None);
        // read_only denies everything
        assert_eq!(check_policy(&a, PermissionMode::ReadOnly, Some(true)).unwrap_err().code, "PERMISSION_DENIED");
        // confirm_writes without confirmation → CONFIRMATION_REQUIRED
        assert_eq!(check_policy(&a, PermissionMode::ConfirmWrites, None).unwrap_err().code, "CONFIRMATION_REQUIRED");
        assert_eq!(check_policy(&a, PermissionMode::ConfirmWrites, Some(false)).unwrap_err().code, "CONFIRMATION_REJECTED");
        assert!(check_policy(&a, PermissionMode::ConfirmWrites, Some(true)).is_ok());
        // full_access: reversible actions need no confirmation
        assert!(check_policy(&a, PermissionMode::FullAccess, None).is_ok());
        // irreversible always needs confirmation, even in full_access
        let irr = op("shell.open", None, Some(true));
        assert_eq!(check_policy(&irr, PermissionMode::FullAccess, None).unwrap_err().code, "CONFIRMATION_REQUIRED");
        assert!(check_policy(&irr, PermissionMode::FullAccess, Some(true)).is_ok());
    }

    #[test]
    fn action_op_serde_matches_runtime_shape() {
        let raw = r#"{"id":"act-1","kind":"wallpaper.set","summary":"set wallpaper","targetKind":"desktop","payload":{"path":"C:\\wp.png","monitorIndex":0}}"#;
        let a: ActionOp = serde_json::from_str(raw).unwrap();
        assert_eq!(a.id, "act-1");
        assert_eq!(a.target_kind.as_deref(), Some("desktop"));
        assert_eq!(payload_str(a.payload.as_ref(), "path").unwrap(), "C:\\wp.png");
        assert_eq!(payload_i64(a.payload.as_ref(), "monitorIndex").unwrap(), 0);
        assert!(payload_opt_i64(a.payload.as_ref(), "missing").unwrap().is_none());
        assert_eq!(payload_i64(a.payload.as_ref(), "missing").unwrap_err().code, "INVALID_PAYLOAD");
    }

    #[test]
    fn lifecycle_single_shot_transitions() {
        let mut l = ActionLifecycle::prepare("x");
        assert_eq!(l.state, ActionState::Prepared);
        assert!(l.mark_previewed().unwrap());
        assert_eq!(l.state, ActionState::Previewed);
        assert_eq!(l.mark_previewed().unwrap_err().code, "INVALID_TRANSITION");
        l.commit().unwrap();
        assert_eq!(l.state, ActionState::Committed);
        assert_eq!(l.commit().unwrap_err().code, "INVALID_TRANSITION");
        l.rollback().unwrap();
        assert_eq!(l.state, ActionState::RolledBack);
        assert_eq!(l.rollback().unwrap_err().code, "ALREADY_ROLLED_BACK");
        assert_eq!(l.commit().unwrap_err().code, "INVALID_TRANSITION");
    }

    #[test]
    fn lifecycle_commit_directly_and_fail() {
        let mut l = ActionLifecycle::prepare("y");
        l.commit().unwrap();
        assert_eq!(l.state, ActionState::Committed);
        let mut f = ActionLifecycle::prepare("z");
        f.fail();
        assert_eq!(f.state, ActionState::Failed);
        assert_eq!(f.commit().unwrap_err().code, "INVALID_TRANSITION");
        f.rollback().unwrap();
        assert_eq!(f.state, ActionState::RolledBack);
    }

    #[test]
    fn payload_helpers_and_paths() {
        let p = json!({"x": -5, "s": "hi", "n": null, "b": true});
        assert_eq!(payload_i64(Some(&p), "x").unwrap(), -5);
        assert_eq!(payload_opt_i64(Some(&p), "n").unwrap(), None);
        assert!(payload_opt_i64(Some(&p), "s").is_err());
        assert_eq!(payload_opt_str(Some(&p), "s").unwrap(), Some("hi"));
        assert!(payload_opt_str(Some(&p), "b").is_err());
        assert!(is_absolute_windows_path("C:\\Users\\a.png"));
        assert!(is_absolute_windows_path("D:/x.png"));
        assert!(is_absolute_windows_path("\\\\server\\share\\x.png"));
        assert!(!is_absolute_windows_path("relative.png"));
        assert!(!is_absolute_windows_path("C:relative.png"));
    }

    #[test]
    fn engine_rejects_unsupported_kind_and_bad_payload_without_side_effects() {
        let mut engine = ActionEngine::new();
        let o = ActionOp {
            id: "a".into(),
            kind: "does.not.exist".into(),
            summary: "".into(),
            target_kind: None,
            irreversible: None,
            payload: None,
        };
        let e = engine.execute(o, &ExecuteOptions { permission_mode: Some(PermissionMode::FullAccess), ..Default::default() }).unwrap_err();
        assert_eq!(e.code, "UNSUPPORTED_KIND");
        let bad = ActionOp {
            id: "b".into(),
            kind: "keyboard.text".into(),
            summary: "".into(),
            target_kind: None,
            irreversible: None,
            payload: Some(json!({"not_text": 1})),
        };
        let e = engine.execute(bad, &ExecuteOptions { permission_mode: Some(PermissionMode::FullAccess), ..Default::default() }).unwrap_err();
        assert_eq!(e.code, "INVALID_PAYLOAD");
        let e = engine.rollback(None).unwrap();
        assert_eq!(e.count, 0);
    }

    #[test]
    fn engine_irreversible_requires_confirmation() {
        let mut engine = ActionEngine::new();
        let o = ActionOp {
            id: "s".into(),
            kind: "shell.open".into(),
            summary: "open".into(),
            target_kind: None,
            irreversible: Some(true),
            payload: Some(json!({"target": "notepad.exe"})),
        };
        let e = engine.execute(o.clone(), &ExecuteOptions { permission_mode: Some(PermissionMode::FullAccess), ..Default::default() }).unwrap_err();
        assert_eq!(e.code, "CONFIRMATION_REQUIRED");
        let e = engine.execute(o.clone(), &ExecuteOptions { permission_mode: Some(PermissionMode::FullAccess), confirmed: Some(false), ..Default::default() }).unwrap_err();
        assert_eq!(e.code, "CONFIRMATION_REJECTED");
        // Nothing was prepared or committed by the rejected attempts.
        assert_eq!(engine.committed_count(), 0);
        assert_eq!(engine.rollback(None).unwrap().count, 0);
    }

    /// Live desktop probe: reads the current wallpaper, sets the *same* path through
    /// `IDesktopWallpaper::SetWallpaper`, then rolls back to the previous path.
    /// Run with `cargo test -- --ignored live_wallpaper_set_and_rollback`.
    #[test]
    #[ignore = "touches the live desktop wallpaper (sets the current path, then rolls back)"]
    fn live_wallpaper_set_and_rollback() {
        if !cfg!(windows) {
            return;
        }
        let mut engine = ActionEngine::new();
        let current = engine.platform.get_wallpaper(None).expect("read current wallpaper");
        assert!(!current.is_empty(), "current wallpaper path should be non-empty");
        let op = ActionOp {
            id: "wp-live".into(),
            kind: "wallpaper.set".into(),
            summary: "set current wallpaper path (probe)".into(),
            target_kind: Some("desktop".into()),
            irreversible: None,
            payload: Some(json!({ "path": current.clone() })),
        };
        let res = engine
            .execute(
                op,
                &ExecuteOptions {
                    preview: false,
                    permission_mode: Some(PermissionMode::FullAccess),
                    confirmed: Some(true),
                },
            )
            .expect("wallpaper.set execute");
        assert_eq!(res.state, ActionState::Committed);
        assert!(res.undo_available);
        let after = engine.platform.get_wallpaper(None).expect("read wallpaper after set");
        assert_eq!(after, current, "setting the same path must leave the wallpaper unchanged");
        let report = engine.rollback(Some("wp-live")).expect("wallpaper rollback");
        assert_eq!(report.count, 1);
        let restored = engine.platform.get_wallpaper(None).expect("read wallpaper after rollback");
        assert_eq!(restored, current, "rollback must restore the previous wallpaper path");
    }

    /// Live desktop probe: moves the pointer through `enigo`, verifies the OS cursor
    /// actually moved, then rolls back to the original position.
    /// Run with `cargo test -- --ignored live_pointer_move_and_rollback`.
    #[test]
    #[ignore = "briefly moves the live mouse cursor and restores it"]
    fn live_pointer_move_and_rollback() {
        if !cfg!(windows) {
            return;
        }
        let mut engine = ActionEngine::new();
        let (ox, oy) = engine.platform.pointer_location().expect("read cursor");
        let (tx, ty) = ((ox + 12).min(2550), (oy + 8).min(1590));
        let op = ActionOp {
            id: "ptr-live".into(),
            kind: "pointer.move".into(),
            summary: "move pointer (probe)".into(),
            target_kind: None,
            irreversible: None,
            payload: Some(json!({ "x": tx, "y": ty })),
        };
        let res = engine
            .execute(
                op,
                &ExecuteOptions {
                    preview: false,
                    permission_mode: Some(PermissionMode::FullAccess),
                    confirmed: Some(true),
                },
            )
            .expect("pointer.move execute");
        assert_eq!(res.state, ActionState::Committed);
        let (mx, my) = engine.platform.pointer_location().expect("read moved cursor");
        assert!((mx - tx).abs() <= 2 && (my - ty).abs() <= 2, "cursor at ({mx},{my}), expected ~({tx},{ty})");
        let report = engine.rollback(Some("ptr-live")).expect("pointer rollback");
        assert_eq!(report.count, 1);
        let (rx, ry) = engine.platform.pointer_location().expect("read restored cursor");
        assert!((rx - ox).abs() <= 2 && (ry - oy).abs() <= 2, "cursor restored to ({rx},{ry}), expected ~({ox},{oy})");
    }

    // ---- live keyboard/click probe helpers (own window only) ----
    static PROBE_EVENTS: std::sync::Mutex<Vec<u32>> = std::sync::Mutex::new(Vec::new());
    const PROBE_LBUTTONDOWN: u32 = 0xFFFF_FFFE;

    #[cfg(windows)]
    unsafe extern "system" fn probe_wnd_proc(
        hwnd: windows::Win32::Foundation::HWND,
        msg: u32,
        wparam: windows::Win32::Foundation::WPARAM,
        lparam: windows::Win32::Foundation::LPARAM,
    ) -> windows::Win32::Foundation::LRESULT {
        use windows::Win32::Foundation::LRESULT;
        use windows::Win32::UI::WindowsAndMessaging::{DefWindowProcW, WM_CHAR, WM_LBUTTONDOWN};
        match msg {
            WM_CHAR => {
                PROBE_EVENTS.lock().unwrap().push(wparam.0 as u32);
                LRESULT(0)
            }
            WM_LBUTTONDOWN => {
                PROBE_EVENTS.lock().unwrap().push(PROBE_LBUTTONDOWN);
                LRESULT(0)
            }
            _ => DefWindowProcW(hwnd, msg, wparam, lparam),
        }
    }

    /// Live desktop probe for the remaining injection paths: creates an owned
    /// topmost probe window, brings it to the foreground (aborting *before* any
    /// typing if it is not foreground), injects real text through `enigo`
    /// (`keyboard.text`), verifies the window received the exact `WM_CHAR`s,
    /// then injects a real left click at the window's center and verifies
    /// `WM_LBUTTONDOWN`. Focus and pointer are restored and the window destroyed.
    ///
    /// Run with `cargo test -- --ignored live_keyboard_text_and_click_into_own_window`.
    #[test]
    #[ignore = "briefly shows an owned probe window, focuses it, injects real typed text and a click into it, then restores focus"]
    fn live_keyboard_text_and_click_into_own_window() {
        if !cfg!(windows) {
            return;
        }
        use windows::core::{w, PCWSTR};
        use windows::Win32::Foundation::HWND;
        use windows::Win32::System::LibraryLoader::GetModuleHandleW;
        use windows::Win32::System::Threading::{AttachThreadInput, GetCurrentThreadId};
        use windows::Win32::UI::Input::KeyboardAndMouse::SetFocus;
        use windows::Win32::UI::WindowsAndMessaging::{
            BringWindowToTop, CreateWindowExW, DestroyWindow, DispatchMessageW, GetForegroundWindow,
            GetWindowThreadProcessId, PeekMessageW, RegisterClassW, SetForegroundWindow, ShowWindow,
            TranslateMessage, MSG, PM_REMOVE, SW_SHOW, WNDCLASSW, WNDCLASS_STYLES, WS_EX_TOOLWINDOW,
            WS_EX_TOPMOST, WS_POPUP, WS_VISIBLE,
        };

        fn pump() {
            unsafe {
                let mut msg = MSG::default();
                while PeekMessageW(&mut msg, HWND::default(), 0, 0, PM_REMOVE).as_bool() {
                    let _ = TranslateMessage(&msg);
                    DispatchMessageW(&msg);
                }
            }
        }

        const X: i32 = 320;
        const Y: i32 = 420;
        const W: i32 = 260;
        const H: i32 = 140;
        PROBE_EVENTS.lock().unwrap().clear();

        unsafe {
            let hmodule = GetModuleHandleW(None).expect("GetModuleHandleW");
            let class_name = w!("InframeProbeWindow");
            let wc = WNDCLASSW {
                style: WNDCLASS_STYLES(0),
                lpfnWndProc: Some(probe_wnd_proc),
                cbClsExtra: 0,
                cbWndExtra: 0,
                hInstance: hmodule.into(),
                hIcon: Default::default(),
                hCursor: Default::default(),
                hbrBackground: Default::default(),
                lpszMenuName: PCWSTR::null(),
                lpszClassName: class_name,
            };
            assert!(RegisterClassW(&wc) != 0, "RegisterClassW failed");

            let hwnd = CreateWindowExW(
                WS_EX_TOPMOST | WS_EX_TOOLWINDOW,
                class_name,
                w!("Inframe live probe - injections land in this window only"),
                WS_POPUP | WS_VISIBLE,
                X,
                Y,
                W,
                H,
                None,
                None,
                None,
                None,
            )
            .expect("CreateWindowExW failed");
            let _ = ShowWindow(hwnd, SW_SHOW);

            let prev_fg = GetForegroundWindow();
            let fg_tid = GetWindowThreadProcessId(prev_fg, None);
            let me = GetCurrentThreadId();
            let _ = AttachThreadInput(me, fg_tid, windows::Win32::Foundation::BOOL::from(true));
            let _ = BringWindowToTop(hwnd);
            let _ = SetForegroundWindow(hwnd);
            let _ = SetFocus(hwnd);
            let _ = AttachThreadInput(me, fg_tid, windows::Win32::Foundation::BOOL::from(false));
            pump();

            if GetForegroundWindow() != hwnd {
                // Safety: never type into an arbitrary foreground window.
                let _ = DestroyWindow(hwnd);
                if !prev_fg.0.is_null() {
                    let _ = SetForegroundWindow(prev_fg);
                }
                panic!("could not make the probe window foreground; keyboard injection aborted without typing");
            }

            let mut engine = ActionEngine::new();
            let typed = "inf";
            let res = engine
                .execute(
                    ActionOp {
                        id: "kbd-live".into(),
                        kind: "keyboard.text".into(),
                        summary: "type into own probe window".into(),
                        target_kind: None,
                        irreversible: None,
                        payload: Some(json!({ "text": typed })),
                    },
                    &ExecuteOptions {
                        preview: false,
                        permission_mode: Some(PermissionMode::FullAccess),
                        confirmed: Some(true),
                    },
                )
                .expect("keyboard.text execute");
            assert_eq!(res.state, ActionState::Committed);
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(25));
                pump();
            }
            {
                let ev = PROBE_EVENTS.lock().unwrap();
                let collected: String = ev.iter().filter_map(|c| char::from_u32(*c)).collect();
                assert_eq!(
                    collected, typed,
                    "probe window received WM_CHAR '{collected}' (events: {:?})",
                    *ev
                );
            }

            let (cx, cy) = (X + W / 2, Y + H / 2);
            let res = engine
                .execute(
                    ActionOp {
                        id: "click-live".into(),
                        kind: "pointer.click".into(),
                        summary: "click into own probe window".into(),
                        target_kind: None,
                        irreversible: None,
                        payload: Some(json!({ "x": cx, "y": cy, "button": "left" })),
                    },
                    &ExecuteOptions {
                        preview: false,
                        permission_mode: Some(PermissionMode::FullAccess),
                        confirmed: Some(true),
                    },
                )
                .expect("pointer.click execute");
            assert_eq!(res.state, ActionState::Committed);
            for _ in 0..20 {
                std::thread::sleep(std::time::Duration::from_millis(25));
                pump();
            }
            {
                let ev = PROBE_EVENTS.lock().unwrap();
                assert!(
                    ev.contains(&PROBE_LBUTTONDOWN),
                    "probe window received no WM_LBUTTONDOWN (events: {:?})",
                    *ev
                );
            }

            let report = engine.rollback(None).expect("pointer rollback after click");
            assert!(report.count >= 1, "click rollback should restore the pointer");

            let _ = DestroyWindow(hwnd);
            pump();
            if !prev_fg.0.is_null() {
                let _ = SetForegroundWindow(prev_fg);
            }
        }
    }
}
