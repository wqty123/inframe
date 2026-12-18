use crate::protocol::ActionOp;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActionValidationError {
    ProtectedTarget(String),
    MissingPayloadField(&'static str),
    UnsupportedKind(String),
    IrreversibleWithoutRollback,
}

impl std::fmt::Display for ActionValidationError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ProtectedTarget(target) => {
                write!(f, "protected target kind is refused: {target}")
            }
            Self::MissingPayloadField(field) => write!(f, "missing action payload field: {field}"),
            Self::UnsupportedKind(kind) => write!(f, "unsupported action kind: {kind}"),
            Self::IrreversibleWithoutRollback => write!(f, "action cannot provide rollback"),
        }
    }
}

impl std::error::Error for ActionValidationError {}

pub fn is_protected_target_kind(target_kind: Option<&str>) -> Option<&'static str> {
    let target = target_kind?.to_ascii_lowercase();
    if target.contains("password")
        || target.contains("credential")
        || target.contains("secure_desktop")
    {
        Some("credential or secure desktop")
    } else if target.contains("payment") || target.contains("bank") || target.contains("card") {
        Some("payment surface")
    } else if target.contains("admin") || target.contains("uac") {
        Some("elevated administrative surface")
    } else {
        None
    }
}

pub fn validate_action(op: &ActionOp) -> Result<(), ActionValidationError> {
    if let Some(reason) = is_protected_target_kind(op.target_kind.as_deref()) {
        return Err(ActionValidationError::ProtectedTarget(reason.into()));
    }
    match op.kind.as_str() {
        "pointer.move" => {
            payload_i32(op, "x")?;
            payload_i32(op, "y")?;
        }
        "wallpaper.set" => {
            payload_string(op, "path")?;
        }
        "pointer.click" | "keyboard.text" | "keyboard.press" | "pointer.drag" => {}
        "pointer.scroll" => {
            if payload_i32(op, "deltaY").is_err() && payload_i32(op, "deltaX").is_err() {
                return Err(ActionValidationError::MissingPayloadField("deltaY|deltaX"));
            }
        }
        kind => return Err(ActionValidationError::UnsupportedKind(kind.into())),
    }
    Ok(())
}

fn payload_i32(op: &ActionOp, field: &'static str) -> Result<i32, ActionValidationError> {
    op.payload
        .get(field)
        .and_then(serde_json::Value::as_i64)
        .and_then(|value| i32::try_from(value).ok())
        .ok_or(ActionValidationError::MissingPayloadField(field))
}

fn payload_string(op: &ActionOp, field: &'static str) -> Result<String, ActionValidationError> {
    op.payload
        .get(field)
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
        .ok_or(ActionValidationError::MissingPayloadField(field))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn protected_targets_are_refused() {
        let op = ActionOp {
            id: "a".into(),
            kind: "keyboard.text".into(),
            summary: "type".into(),
            target_kind: Some("password_field".into()),
            irreversible: true,
            payload: Default::default(),
        };
        assert!(matches!(
            validate_action(&op),
            Err(ActionValidationError::ProtectedTarget(_))
        ));
    }

    #[test]
    fn pointer_move_requires_coordinates() {
        let op = ActionOp {
            id: "a".into(),
            kind: "pointer.move".into(),
            summary: "move".into(),
            target_kind: None,
            irreversible: false,
            payload: json!({"x": 1}).as_object().unwrap().clone(),
        };
        assert_eq!(
            validate_action(&op),
            Err(ActionValidationError::MissingPayloadField("y"))
        );
    }
}

#[cfg(windows)]
mod platform {
    use super::{payload_i32, payload_string, validate_action};
    use crate::protocol::ActionOp;
    use enigo::Mouse;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{HWND, POINT};
    use windows::Win32::System::Com::{
        CoCreateInstance, CoInitializeEx, CoTaskMemFree, CLSCTX_ALL, COINIT_MULTITHREADED,
    };
    use windows::Win32::UI::Shell::{
        DesktopWallpaper, IDesktopWallpaper, DESKTOP_WALLPAPER_POSITION, DWPOS_CENTER, DWPOS_FILL,
        DWPOS_FIT, DWPOS_SPAN, DWPOS_STRETCH, DWPOS_TILE,
    };
    use windows::Win32::UI::WindowsAndMessaging::{
        GetAncestor, GetForegroundWindow, IsWindow, WindowFromPoint, GA_ROOT,
    };

    static TOKEN_COUNTER: AtomicU64 = AtomicU64::new(1);

    #[derive(Debug)]
    enum PreparedState {
        PointerMove {
            from_x: i32,
            from_y: i32,
            to_x: i32,
            to_y: i32,
            target_hwnd: Option<isize>,
        },
        Wallpaper {
            target: WallpaperTarget,
            path: String,
            position: Option<DESKTOP_WALLPAPER_POSITION>,
            undo: WallpaperUndo,
        },
        Irreversible(ActionOp),
    }

    #[derive(Debug, Clone)]
    enum WallpaperTarget {
        Monitor(String),
        All,
    }

    #[derive(Debug, Clone)]
    struct WallpaperUndo {
        monitor_paths: Vec<(String, String)>,
        position: DESKTOP_WALLPAPER_POSITION,
    }

    pub struct PreparedAction {
        #[allow(dead_code)]
        pub token: String,
        state: PreparedState,
    }

    pub struct ActionExecutor {
        prepared: Mutex<HashMap<String, PreparedAction>>,
        /// Committed actions awaiting possible rollback (issue #78): commit consumes the
        /// one-shot prepared token and archives the state here — replaying an old token
        /// becomes impossible and memory stays bounded.
        committed: Mutex<std::collections::VecDeque<(String, PreparedAction)>>,
    }

    impl Default for ActionExecutor {
        fn default() -> Self {
            Self::new()
        }
    }

    impl ActionExecutor {
        pub fn new() -> Self {
            Self {
                prepared: Mutex::new(HashMap::new()),
                committed: Mutex::new(std::collections::VecDeque::new()),
            }
        }

        pub fn prepare(&self, op: &ActionOp) -> Result<String, String> {
            validate_action(op).map_err(|err| err.to_string())?;
            let state = match op.kind.as_str() {
                "pointer.move" => {
                    let to_x = payload_i32(op, "x").map_err(|err| err.to_string())?;
                    let to_y = payload_i32(op, "y").map_err(|err| err.to_string())?;
                    let enigo = new_enigo()?;
                    let (from_x, from_y) = enigo.location().map_err(|err| err.to_string())?;
                    PreparedState::PointerMove {
                        from_x,
                        from_y,
                        to_x,
                        to_y,
                        target_hwnd: resolve_pointer_target_hwnd(op, to_x, to_y),
                    }
                }
                "wallpaper.set" => {
                    let path = payload_string(op, "path").map_err(|err| err.to_string())?;
                    if !std::path::Path::new(&path).is_file() {
                        return Err(format!("wallpaper file does not exist: {path}"));
                    }
                    let target = op
                        .payload
                        .get("monitor_id")
                        .and_then(serde_json::Value::as_str)
                        .map(|value| WallpaperTarget::Monitor(value.to_string()))
                        .unwrap_or(WallpaperTarget::All);
                    let position = op
                        .payload
                        .get("position")
                        .and_then(serde_json::Value::as_str)
                        .map(parse_wallpaper_position)
                        .transpose()?;
                    let undo = snapshot_wallpaper(&target)?;
                    PreparedState::Wallpaper {
                        target,
                        path,
                        position,
                        undo,
                    }
                }
                "pointer.click" | "keyboard.text" => {
                    PreparedState::Irreversible(with_prepared_target_hwnd(op))
                }
                "keyboard.press" | "pointer.scroll" | "pointer.drag" => {
                    PreparedState::Irreversible(op.clone())
                }
                kind => return Err(format!("unsupported action kind: {kind}")),
            };
            let counter = TOKEN_COUNTER.fetch_add(1, Ordering::Relaxed);
            let seed = format!(
                "{}:{}:{}:{}",
                op.id,
                counter,
                std::process::id(),
                crate::overlay::now_ms()
            );
            let token = format!("{:x}", stable_hash(seed.as_bytes()));
            let prepared_action = PreparedAction {
                token: token.clone(),
                state,
            };
            self.prepared
                .lock()
                .map_err(|_| "prepared action mutex poisoned".to_string())?
                .insert(token.clone(), prepared_action);
            Ok(token)
        }

        pub fn preview(&self, token: &str) -> Result<(), String> {
            if !self
                .prepared
                .lock()
                .map_err(|_| "prepared action mutex poisoned".to_string())?
                .contains_key(token)
            {
                return Err("unknown prepared action token".into());
            }
            Ok(())
        }

        pub fn commit(&self, token: &str) -> Result<(), String> {
            let action = {
                let mut prepared = self
                    .prepared
                    .lock()
                    .map_err(|_| "prepared action mutex poisoned".to_string())?;
                prepared
                    .remove(token)
                    .ok_or_else(|| "unknown prepared action token".to_string())?
            };
            let state = clone_state(&action.state);
            // Archive for potential rollback in a bounded queue (oldest evicted first).
            if let Ok(mut committed) = self.committed.lock() {
                committed.push_back((token.to_string(), action));
                while committed.len() > 64 {
                    committed.pop_front();
                }
            }
            match state {
                PreparedState::PointerMove {
                    to_x,
                    to_y,
                    target_hwnd,
                    ..
                } => {
                    ensure_pointer_target_valid(to_x, to_y, target_hwnd)?;
                    crate::input_preemption::inject_mouse_move_tagged(to_x, to_y)?;
                }
                PreparedState::Wallpaper {
                    target,
                    path,
                    position,
                    ..
                } => {
                    apply_wallpaper(&target, &path, position)?;
                }
                PreparedState::Irreversible(op) => {
                    ensure_irreversible_target_valid(&op)?;
                    execute_irreversible(&op)?;
                }
            }
            Ok(())
        }

        pub fn rollback(&self, token: &str) -> Result<(), String> {
            let action = {
                let mut committed = self
                    .committed
                    .lock()
                    .map_err(|_| "committed action mutex poisoned".to_string())?;
                match committed.iter().position(|(t, _)| t == token) {
                    Some(index) => committed.remove(index).expect("index exists").1,
                    None => {
                        // Preview-stage rollback: commit never ran, so no system mutation
                        // exists to undo — just release the prepared state and report
                        // success rather than failing the executor's cleanup path.
                        if let Ok(mut prepared) = self.prepared.lock() {
                            if prepared.remove(token).is_some() {
                                return Ok(());
                            }
                        }
                        return Err("unknown committed action token".to_string());
                    }
                }
            };
            match action.state {
                PreparedState::PointerMove { from_x, from_y, .. } => {
                    crate::input_preemption::inject_mouse_move_tagged(from_x, from_y)?;
                }
                PreparedState::Wallpaper { undo, .. } => restore_wallpaper(&undo)?,
                PreparedState::Irreversible(_) => {
                    return Err("action is irreversible and cannot be rolled back".into())
                }
            }
            Ok(())
        }

        pub fn discard(&self, token: &str) {
            if let Ok(mut prepared) = self.prepared.lock() {
                prepared.remove(token);
            }
            if let Ok(mut committed) = self.committed.lock() {
                if let Some(index) = committed.iter().position(|(t, _)| t == token) {
                    committed.remove(index);
                }
            }
        }
    }

    fn clone_state(state: &PreparedState) -> PreparedState {
        match state {
            PreparedState::PointerMove {
                from_x,
                from_y,
                to_x,
                to_y,
                target_hwnd,
            } => PreparedState::PointerMove {
                from_x: *from_x,
                from_y: *from_y,
                to_x: *to_x,
                to_y: *to_y,
                target_hwnd: *target_hwnd,
            },
            PreparedState::Wallpaper {
                target,
                path,
                position,
                undo,
            } => PreparedState::Wallpaper {
                target: target.clone(),
                path: path.clone(),
                position: *position,
                undo: undo.clone(),
            },
            PreparedState::Irreversible(op) => PreparedState::Irreversible(op.clone()),
        }
    }

    fn hwnd_from_isize(value: isize) -> HWND {
        HWND(value as *mut core::ffi::c_void)
    }

    fn payload_isize(op: &ActionOp, field: &str) -> Option<isize> {
        op.payload
            .get(field)
            .and_then(serde_json::Value::as_i64)
            .and_then(|value| isize::try_from(value).ok())
    }

    fn window_hwnd_at_point(x: i32, y: i32) -> Option<isize> {
        let hwnd = unsafe { WindowFromPoint(POINT { x, y }) };
        if hwnd.0.is_null() {
            None
        } else {
            Some(hwnd.0 as isize)
        }
    }

    fn resolve_pointer_target_hwnd(op: &ActionOp, x: i32, y: i32) -> Option<isize> {
        payload_isize(op, "targetHwnd").or_else(|| window_hwnd_at_point(x, y))
    }

    fn same_top_level_window(left: HWND, right: HWND) -> bool {
        if left == right {
            return true;
        }
        unsafe { GetAncestor(left, GA_ROOT) == GetAncestor(right, GA_ROOT) }
    }

    fn target_root_is_valid(target: HWND) -> bool {
        unsafe { IsWindow(Some(target)).as_bool() }
    }

    fn note_target_invalid(reason: &str) {
        crate::input_preemption::note_target_invalid(reason);
    }

    fn ensure_pointer_target_valid(
        x: i32,
        y: i32,
        target_hwnd: Option<isize>,
    ) -> Result<(), String> {
        let Some(target_hwnd) = target_hwnd else {
            return Ok(());
        };
        let target = hwnd_from_isize(target_hwnd);
        let hit = window_hwnd_at_point(x, y).map(hwnd_from_isize);
        if target_root_is_valid(target) && hit.is_some_and(|hit| same_top_level_window(hit, target))
        {
            return Ok(());
        }
        let reason = format!("pointer target window invalid or occluded at ({x},{y})");
        note_target_invalid(&reason);
        Err(format!("input.nack: {reason}"))
    }

    fn with_prepared_target_hwnd(op: &ActionOp) -> ActionOp {
        let mut op = op.clone();
        if op.kind == "pointer.click" && payload_isize(&op, "targetHwnd").is_none() {
            if let (Ok(x), Ok(y)) = (payload_i32(&op, "x"), payload_i32(&op, "y")) {
                if let Some(hwnd) = window_hwnd_at_point(x, y) {
                    op.payload
                        .insert("targetHwnd".into(), serde_json::json!(hwnd));
                }
            }
        }
        op
    }

    fn ensure_irreversible_target_valid(op: &ActionOp) -> Result<(), String> {
        let Some(target_hwnd) = payload_isize(op, "targetHwnd") else {
            return Ok(());
        };
        let target = hwnd_from_isize(target_hwnd);
        if op.kind == "pointer.click" {
            if let (Ok(x), Ok(y)) = (payload_i32(op, "x"), payload_i32(op, "y")) {
                return ensure_pointer_target_valid(x, y, Some(target_hwnd));
            }
        }
        if op.kind == "keyboard.text" {
            let foreground = unsafe { GetForegroundWindow() };
            if target_root_is_valid(target)
                && !foreground.0.is_null()
                && same_top_level_window(foreground, target)
            {
                return Ok(());
            }
            let reason = "keyboard target window lost foreground validity".to_string();
            note_target_invalid(&reason);
            return Err(format!("input.nack: {reason}"));
        }
        Ok(())
    }


    /// Zero-cursor, zero-focus click via UIA InvokePattern (standing rule: no operation
    /// may steal the mouse or focus). Returns true when an invocable element was found at
    /// the point and the invocation was dispatched — the caller must NOT fall back to
    /// physical injection in that case.
    #[cfg(windows)]
    fn try_uia_invoke_at(x: i32, y: i32) -> bool {
        std::panic::catch_unwind(|| -> Option<bool> {
            let automation = uiautomation::UIAutomation::new().ok()?;
            let element = automation
                .element_from_point(uiautomation::types::Point::new(x, y))
                .ok()?;
            // Walk up the control chain looking for an invocable element: the exact hit
            // is often a text leaf inside the button.
            let mut current = Some(element);
            for _ in 0..6 {
                let el = current?;
                // Issue #81: cover the full zero-cursor click surface — buttons expose
                // Invoke, checkboxes Toggle, list items SelectionItem, tree/dropdown nodes
                // ExpandCollapse. Try all four before climbing to the parent.
                if let Ok(pattern) = el.get_pattern::<uiautomation::patterns::UIInvokePattern>() {
                    return Some(pattern.invoke().is_ok());
                }
                if let Ok(pattern) = el.get_pattern::<uiautomation::patterns::UITogglePattern>() {
                    return Some(pattern.toggle().is_ok());
                }
                if let Ok(pattern) = el.get_pattern::<uiautomation::patterns::UISelectionItemPattern>() {
                    return Some(pattern.select().is_ok());
                }
                if let Ok(pattern) = el.get_pattern::<uiautomation::patterns::UIExpandCollapsePattern>() {
                    // Two-state toggle (issue #83): clicking an already-expanded dropdown
                    // or tree node must collapse it, not blindly re-expand.
                    use uiautomation::types::ExpandCollapseState;
                    let state = pattern.get_state().unwrap_or(ExpandCollapseState::Collapsed);
                    return Some(if state == ExpandCollapseState::Expanded {
                        pattern.collapse().is_ok()
                    } else {
                        pattern.expand().is_ok()
                    });
                }
                let walker = automation.get_control_view_walker().ok()?;
                current = walker.get_parent(&el).ok();
            }
            None
        })
        .ok()
        .flatten()
        .unwrap_or(false)
    }

    /// Zero-cursor, zero-focus text entry via UIA ValuePattern (issue #80: the production
    /// act engine must never steal the mouse or focus). Returns true when a value-bearing
    /// element was found at the point and the text was set — the caller must NOT fall back
    /// to physical injection in that case.
    #[cfg(windows)]
    fn try_uia_set_value_at(x: i32, y: i32, text: &str) -> bool {
        std::panic::catch_unwind(|| -> Option<bool> {
            let automation = uiautomation::UIAutomation::new().ok()?;
            let element = automation
                .element_from_point(uiautomation::types::Point::new(x, y))
                .ok()?;
            let mut current = Some(element);
            for _ in 0..6 {
                let el = current?;
                // Password fields are a hard boundary (issue #81): never write into them
                // through automation, and report the protection verdict distinctly so the
                // caller cannot fall back to physical keystrokes either.
                if el.is_password().unwrap_or(false) {
                    return Some(false);
                }
                if let Ok(pattern) = el.get_pattern::<uiautomation::patterns::UIValuePattern>() {
                    if pattern.is_readonly().unwrap_or(false) {
                        return Some(false);
                    }
                    return Some(pattern.set_value(text).is_ok());
                }
                let walker = automation.get_control_view_walker().ok()?;
                current = walker.get_parent(&el).ok();
            }
            None
        })
        .ok()
        .flatten()
        .unwrap_or(false)
    }

    /// Key name → PS/2 scan code (set 1) for CUA keyboard.press chords. `e0` marks
    /// extended keys. Covers the standard computer-use action set: navigation, editing,
    /// modifiers and function keys.
    #[cfg(windows)]
    fn key_scan(name: &str) -> Option<(u16, bool)> {
        let n = name.trim().to_ascii_lowercase();
        let direct: (u16, bool) = match n.as_str() {
            "esc" | "escape" => (0x01, false),
            "backspace" => (0x0E, false),
            "tab" => (0x0F, false),
            "enter" | "return" => (0x1C, false),
            "ctrl" | "control" | "lctrl" => (0x1D, false),
            "rctrl" => (0x1D, true),
            "shift" | "lshift" => (0x2A, false),
            "rshift" => (0x36, false),
            "alt" | "lalt" => (0x38, false),
            "ralt" | "altgr" => (0x38, true),
            "space" => (0x39, false),
            "capslock" => (0x3A, false),
            "f1" => (0x3B, false),
            "f2" => (0x3C, false),
            "f3" => (0x3D, false),
            "f4" => (0x3E, false),
            "f5" => (0x3F, false),
            "f6" => (0x40, false),
            "f7" => (0x41, false),
            "f8" => (0x42, false),
            "f9" => (0x43, false),
            "f10" => (0x44, false),
            "f11" => (0x57, false),
            "f12" => (0x58, false),
            "printscreen" | "prtsc" => (0x37, true),
            "scrolllock" => (0x46, false),
            "pause" => (0x45, false),
            "insert" => (0x52, true),
            "delete" | "del" => (0x53, true),
            "home" => (0x47, true),
            "end" => (0x4F, true),
            "pageup" | "pgup" => (0x49, true),
            "pagedown" | "pgdn" => (0x51, true),
            "up" => (0x48, true),
            "down" => (0x50, true),
            "left" => (0x4B, true),
            "right" => (0x4D, true),
            "win" | "meta" | "super" | "lwin" => (0x5B, true),
            "rwin" => (0x5C, true),
            "menu" | "apps" => (0x5D, true),
            "numlock" => (0x45, false),
            _ => {
                // Single printable characters go through layout-aware mapping.
                if n.chars().count() == 1 {
                    let ch = n.chars().next()?;
                    use windows::Win32::UI::Input::KeyboardAndMouse::{
                        MapVirtualKeyW, VkKeyScanW, MAPVK_VK_TO_VSC,
                    };
                    let packed: i16 = unsafe { VkKeyScanW(ch as u16) };
                    if packed < 0 {
                        return None;
                    }
                    let vk = (packed & 0xff) as u32;
                    let scan = unsafe { MapVirtualKeyW(vk, MAPVK_VK_TO_VSC) } as u16;
                    if scan == 0 {
                        return None;
                    }
                    (scan, false)
                } else {
                    return None;
                }
            }
        };
        Some(direct)
    }

    fn modifier_scan(name: &str) -> Option<(u16, bool)> {
        key_scan(name)
    }

    /// Press a key chord like "ctrl+c" or "alt+tab": modifiers down, main key tap,
    /// modifiers up — hardware-level through the backend ladder.
    #[cfg(windows)]
    fn execute_key_chord(spec: &str) -> Result<(), String> {
        let parts: Vec<&str> = spec.split('+').map(|p| p.trim()).filter(|p| !p.is_empty()).collect();
        if parts.is_empty() {
            return Err("keyboard.press keys spec is empty".into());
        }
        let (main, modifiers) = parts.split_last().unwrap();
        let mut mod_scans = Vec::new();
        for modifier in modifiers {
            let scan = modifier_scan(modifier)
                .ok_or_else(|| format!("unknown modifier key: {modifier}"))?;
            mod_scans.push(scan);
        }
        let (scan, e0) = key_scan(main).ok_or_else(|| format!("unknown key: {main}"))?;
        for (mod_scan, mod_e0) in &mod_scans {
            crate::input_preemption::inject_key_scancode_tagged(*mod_scan, *mod_e0, false)?;
        }
        crate::input_preemption::inject_key_scancode_tagged(scan, e0, false)?;
        crate::input_preemption::inject_key_scancode_tagged(scan, e0, true)?;
        for (mod_scan, mod_e0) in mod_scans.iter().rev() {
            crate::input_preemption::inject_key_scancode_tagged(*mod_scan, *mod_e0, true)?;
        }
        Ok(())
    }

    /// Borrow-and-return physical click: the cursor is moved, clicked, and restored in a
    /// single tight sequence so the user's pointer never visibly jumps. Last resort when
    /// the target exposes no UIA invoke contract.
    #[cfg(windows)]
    fn physical_click_borrowed(x: i32, y: i32, button: &str) -> Result<(), String> {
        let original = crate::input_preemption::cursor_position().unwrap_or((x, y));
        crate::input_preemption::inject_mouse_move_tagged(x, y)?;
        crate::input_preemption::inject_mouse_click_tagged(button)?;
        crate::input_preemption::inject_mouse_move_tagged(original.0, original.1)?;
        Ok(())
    }

    fn execute_irreversible(op: &ActionOp) -> Result<(), String> {
        use enigo::{Button, Direction, Keyboard, Mouse};
        let mut enigo = new_enigo()?;
        match op.kind.as_str() {
            "pointer.click" => {
                let button = op
                    .payload
                    .get("button")
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or("left");
                let coords = (payload_i32(op, "x"), payload_i32(op, "y"));
                if let (Ok(x), Ok(y)) = coords {
                    // UIA-first execution (standing rule: operations never steal the mouse
                    // or focus). Physical injection is the borrow-and-return last resort.
                    if button == "left" && try_uia_invoke_at(x, y) {
                        return Ok(());
                    }
                    physical_click_borrowed(x, y, button)?;
                } else {
                    crate::input_preemption::inject_mouse_click_tagged(button)?;
                }
            }
            "keyboard.text" => {
                let text = payload_string(op, "text").map_err(|err| err.to_string())?;
                // UIA-first (issue #80): when the op carries target coordinates, set the
                // value through the UIA ValuePattern with zero cursor movement and zero
                // focus change. Physical keystroke injection remains only for coordinate-
                // free entry into whatever already has focus.
                let coords = (payload_i32(op, "x"), payload_i32(op, "y"));
                if let (Ok(x), Ok(y)) = coords {
                    if try_uia_set_value_at(x, y, &text) {
                        return Ok(());
                    }
                    // Coordinate-targeted entry that fails UIA must NOT blind-type into
                    // whatever unrelated window happens to hold focus (issue #81): the
                    // text would land in the wrong document and destroy the zero-intrusion
                    // guarantee. Fail loudly instead.
                    return Err("keyboard.text target rejected UIA value injection (read-only or protected); refusing to blind-type into the foreground window".to_string());
                }
                crate::input_preemption::inject_text_tagged(&text)?;
            }
            "keyboard.press" => {
                let keys = payload_string(op, "keys").map_err(|err| err.to_string())?;
                execute_key_chord(&keys)?;
            }
            "pointer.scroll" => {
                let delta_y = op
                    .payload
                    .get("deltaY")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(0) as i32;
                let delta_x = op
                    .payload
                    .get("deltaX")
                    .and_then(serde_json::Value::as_i64)
                    .unwrap_or(0) as i32;
                // Wheel deltas use the WHEEL_DELTA(120) convention; treat small values as
                // notch counts and scale them.
                let scale = |v: i32| {
                    if v.abs() < 120 { v * 120 } else { v }
                };
                // Optional targeting: scroll at specific coordinates borrows the cursor,
                // matching the click contract; coordinate-free scroll goes to the pointer's
                // current position.
                let coords = (payload_i32(op, "x"), payload_i32(op, "y"));
                if let (Ok(x), Ok(y)) = coords {
                    let original = crate::input_preemption::cursor_position().unwrap_or((x, y));
                    crate::input_preemption::inject_mouse_move_tagged(x, y)?;
                    crate::input_preemption::inject_scroll_tagged(scale(delta_y), scale(delta_x))?;
                    crate::input_preemption::inject_mouse_move_tagged(original.0, original.1)?;
                } else {
                    crate::input_preemption::inject_scroll_tagged(scale(delta_y), scale(delta_x))?;
                }
            }
            "pointer.drag" => {
                let from_x = payload_i32(op, "fromX").map_err(|err| err.to_string())?;
                let from_y = payload_i32(op, "fromY").map_err(|err| err.to_string())?;
                let to_x = payload_i32(op, "toX").map_err(|err| err.to_string())?;
                let to_y = payload_i32(op, "toY").map_err(|err| err.to_string())?;
                // Borrowed drag: press at source, step the pointer along a short
                // interpolated path (drag-and-drop needs intermediate moves), release at
                // target, restore the original cursor position.
                let original = crate::input_preemption::cursor_position().unwrap_or((from_x, from_y));
                crate::input_preemption::inject_mouse_move_tagged(from_x, from_y)?;
                crate::input_preemption::inject_mouse_button_tagged("left", true)?;
                const STEPS: i32 = 8;
                for step in 1..=STEPS {
                    let ix = from_x + (to_x - from_x) * step / STEPS;
                    let iy = from_y + (to_y - from_y) * step / STEPS;
                    crate::input_preemption::inject_mouse_move_tagged(ix, iy)?;
                    std::thread::sleep(std::time::Duration::from_millis(8));
                }
                crate::input_preemption::inject_mouse_button_tagged("left", false)?;
                crate::input_preemption::inject_mouse_move_tagged(original.0, original.1)?;
            }
            kind => return Err(format!("unsupported irreversible action kind: {kind}")),
        }
        Ok(())
    }

    fn stable_hash(bytes: &[u8]) -> u128 {
        let mut hash = 0xcbf29ce484222325u128;
        for byte in bytes {
            hash ^= u128::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        hash
    }

    fn new_enigo() -> Result<enigo::Enigo, String> {
        enigo::Enigo::new(&enigo::Settings::default()).map_err(|err| err.to_string())
    }

    fn wide(text: &str) -> Vec<u16> {
        text.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn parse_wallpaper_position(value: &str) -> Result<DESKTOP_WALLPAPER_POSITION, String> {
        match value.to_ascii_lowercase().as_str() {
            "center" => Ok(DWPOS_CENTER),
            "tile" => Ok(DWPOS_TILE),
            "stretch" => Ok(DWPOS_STRETCH),
            "fit" => Ok(DWPOS_FIT),
            "fill" => Ok(DWPOS_FILL),
            "span" => Ok(DWPOS_SPAN),
            _ => Err(format!("unknown wallpaper position: {value}")),
        }
    }

    fn desktop_wallpaper() -> Result<IDesktopWallpaper, String> {
        unsafe {
            CoInitializeEx(None, COINIT_MULTITHREADED)
                .ok()
                .map_err(|err| format!("COM initialization failed: {err}"))?;
            CoCreateInstance(&DesktopWallpaper, None, CLSCTX_ALL)
                .map_err(|err| format!("IDesktopWallpaper creation failed: {err}"))
        }
    }

    fn snapshot_wallpaper(target: &WallpaperTarget) -> Result<WallpaperUndo, String> {
        unsafe {
            let wallpaper = desktop_wallpaper()?;
            let position = wallpaper
                .GetPosition()
                .map_err(|err| format!("GetPosition failed: {err}"))?;
            let monitors = monitor_ids(&wallpaper, target)?;
            let mut monitor_paths = Vec::new();
            for monitor in monitors {
                let monitor_wide = wide(&monitor);
                let raw = wallpaper
                    .GetWallpaper(PCWSTR::from_raw(monitor_wide.as_ptr()))
                    .map_err(|err| format!("GetWallpaper failed: {err}"))?;
                let path = raw
                    .to_string()
                    .map_err(|err| format!("invalid wallpaper path: {err}"))?;
                CoTaskMemFree(Some(raw.as_ptr().cast()));
                monitor_paths.push((monitor, path));
            }
            Ok(WallpaperUndo {
                monitor_paths,
                position,
            })
        }
    }

    fn monitor_ids(
        wallpaper: &IDesktopWallpaper,
        target: &WallpaperTarget,
    ) -> Result<Vec<String>, String> {
        unsafe {
            match target {
                WallpaperTarget::Monitor(monitor) => Ok(vec![monitor.clone()]),
                WallpaperTarget::All => {
                    let count = wallpaper
                        .GetMonitorDevicePathCount()
                        .map_err(|err| format!("GetMonitorDevicePathCount failed: {err}"))?;
                    let mut monitors = Vec::new();
                    for index in 0..count {
                        let raw = wallpaper
                            .GetMonitorDevicePathAt(index)
                            .map_err(|err| format!("GetMonitorDevicePathAt failed: {err}"))?;
                        monitors.push(
                            raw.to_string()
                                .map_err(|err| format!("invalid monitor id: {err}"))?,
                        );
                        CoTaskMemFree(Some(raw.as_ptr().cast()));
                    }
                    Ok(monitors)
                }
            }
        }
    }

    fn apply_wallpaper(
        target: &WallpaperTarget,
        path: &str,
        position: Option<DESKTOP_WALLPAPER_POSITION>,
    ) -> Result<(), String> {
        unsafe {
            let wallpaper = desktop_wallpaper()?;
            let monitors = monitor_ids(&wallpaper, target)?;
            let path_wide = wide(path);
            for monitor in monitors {
                let monitor_wide = wide(&monitor);
                wallpaper
                    .SetWallpaper(
                        PCWSTR::from_raw(monitor_wide.as_ptr()),
                        PCWSTR::from_raw(path_wide.as_ptr()),
                    )
                    .map_err(|err| format!("SetWallpaper failed: {err}"))?;
            }
            if let Some(position) = position {
                wallpaper
                    .SetPosition(position)
                    .map_err(|err| format!("SetPosition failed: {err}"))?;
            }
            Ok(())
        }
    }

    fn restore_wallpaper(undo: &WallpaperUndo) -> Result<(), String> {
        unsafe {
            let wallpaper = desktop_wallpaper()?;
            for (monitor, path) in &undo.monitor_paths {
                let monitor_wide = wide(monitor);
                let path_wide = wide(path);
                wallpaper
                    .SetWallpaper(
                        PCWSTR::from_raw(monitor_wide.as_ptr()),
                        PCWSTR::from_raw(path_wide.as_ptr()),
                    )
                    .map_err(|err| format!("wallpaper rollback failed: {err}"))?;
            }
            wallpaper
                .SetPosition(undo.position)
                .map_err(|err| format!("wallpaper position rollback failed: {err}"))?;
            Ok(())
        }
    }
}

#[cfg(windows)]
pub use platform::{ActionExecutor, PreparedAction};

#[cfg(not(windows))]
pub struct ActionExecutor;

#[cfg(not(windows))]
impl ActionExecutor {
    pub fn new() -> Self {
        Self
    }
}

#[cfg(not(windows))]
impl Default for ActionExecutor {
    fn default() -> Self {
        Self
    }
}
