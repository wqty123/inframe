use crate::protocol::ActionOp;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ActionValidationError {
    ProtectedTarget(String),
    MissingPayloadField(&'static str),
    UnsupportedKind(String),
    IrreversibleWithoutRollback,
    InvalidWindowThousandths(String),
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
            Self::InvalidWindowThousandths(reason) => {
                write!(f, "invalid windowThousandths coordinate: {reason}")
            }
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
    if op.payload.contains_key("coordinateSpace") {
        let Some(space) = coordinate_space(op) else {
            return Err(ActionValidationError::InvalidWindowThousandths(
                "coordinateSpace must be a string".into(),
            ));
        };
        if space != WINDOW_THOUSANDTHS_COORDINATE_SPACE {
            return Err(ActionValidationError::InvalidWindowThousandths(format!(
                "unsupported coordinateSpace: {space}"
            )));
        }
        validate_window_thousandths_fields(op)?;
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
/// Issue #114 Phase 2: window-local thousandths coordinate contract.
pub const WINDOW_THOUSANDTHS_COORDINATE_SPACE: &str = "windowThousandths";
/// Machine-readable error marker when the target client rect changed.
pub const WINDOW_CHANGED_CODE: &str = "WINDOW_CHANGED";

/// Target-window client rectangle snapshot (physical screen origin + client size).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ClientRectSnapshot {
    pub left: i32,
    pub top: i32,
    pub width: i32,
    pub height: i32,
}

impl ClientRectSnapshot {
    pub fn same_client_size(&self, other: &Self) -> bool {
        self.width == other.width && self.height == other.height
    }
}

/// Map an integer 0..=999 window-local thousandth onto an inclusive client pixel
/// offset 0..=extent-1 (0 stays at the first pixel, 999 at the last pixel).
pub fn window_thousandth_to_client_pixel(value: i64, extent: i32) -> Result<i32, String> {
    if !(0..=999).contains(&value) {
        return Err(format!(
            "windowThousandths coordinate must be an integer in 0..=999, got {value}"
        ));
    }
    if extent <= 0 {
        return Err("windowThousandths requires a non-empty target client rect".into());
    }
    Ok(((value * (extent as i64 - 1) + 499) / 999) as i32)
}

/// Convert a window-local thousandth point to physical screen coordinates.
pub fn window_thousandths_to_screen(
    x: i64,
    y: i64,
    snapshot: &ClientRectSnapshot,
) -> Result<(i32, i32), String> {
    let dx = window_thousandth_to_client_pixel(x, snapshot.width)?;
    let dy = window_thousandth_to_client_pixel(y, snapshot.height)?;
    Ok((
        snapshot.left.saturating_add(dx),
        snapshot.top.saturating_add(dy),
    ))
}

pub fn coordinate_space(op: &ActionOp) -> Option<&str> {
    op.payload
        .get("coordinateSpace")
        .and_then(serde_json::Value::as_str)
}

pub fn is_window_thousandths_action(op: &ActionOp) -> bool {
    coordinate_space(op) == Some(WINDOW_THOUSANDTHS_COORDINATE_SPACE)
}

fn thousandths_fields(kind: &str) -> &'static [&'static str] {
    match kind {
        "pointer.move" | "pointer.click" | "pointer.scroll" => &["x", "y"],
        "pointer.drag" => &["fromX", "fromY", "toX", "toY"],
        _ => &[],
    }
}

fn validate_window_thousandths_fields(op: &ActionOp) -> Result<(), ActionValidationError> {
    let fields = thousandths_fields(op.kind.as_str());
    if fields.is_empty() {
        return Err(ActionValidationError::InvalidWindowThousandths(format!(
            "coordinateSpace=windowThousandths only applies to pointer.move/click/drag/scroll, not {}",
            op.kind
        )));
    }
    if op
        .payload
        .get("targetHwnd")
        .and_then(serde_json::Value::as_i64)
        .is_none()
    {
        return Err(ActionValidationError::InvalidWindowThousandths(
            "targetHwnd is required".into(),
        ));
    }
    for field in fields {
        let value = op
            .payload
            .get(*field)
            .and_then(serde_json::Value::as_i64)
            .ok_or_else(|| {
                ActionValidationError::InvalidWindowThousandths(format!(
                    "missing integer field {field}"
                ))
            })?;
        if !(0..=999).contains(&value) {
            return Err(ActionValidationError::InvalidWindowThousandths(format!(
                "{field}={value} must be 0..=999"
            )));
        }
    }
    Ok(())
}

/// Replace window-local thousandths fields with physical screen pixels using the
/// client rect snapshot and drop coordinateSpace from the normalized payload.
pub fn normalize_window_thousandths_action(
    op: &ActionOp,
    snapshot: &ClientRectSnapshot,
) -> Result<ActionOp, String> {
    let fields = thousandths_fields(op.kind.as_str());
    if fields.is_empty() {
        return Err(format!(
            "coordinateSpace=windowThousandths only applies to pointer actions, not {}",
            op.kind
        ));
    }
    let mut normalized = op.clone();
    for field in fields {
        let value = normalized
            .payload
            .get(*field)
            .and_then(serde_json::Value::as_i64)
            .ok_or_else(|| format!("windowThousandths requires integer field {field}"))?;
        let is_y = field.ends_with('Y') || *field == "y";
        let (origin, extent) = if is_y {
            (snapshot.top, snapshot.height)
        } else {
            (snapshot.left, snapshot.width)
        };
        let pixel = window_thousandth_to_client_pixel(value, extent)?;
        normalized
            .payload
            .insert((*field).to_string(), serde_json::json!(origin.saturating_add(pixel)));
    }
    normalized.payload.remove("coordinateSpace");
    Ok(normalized)
}

/// Some(reason) when the client size changed between prepare and commit.
pub fn window_changed_reason(
    prepared: &ClientRectSnapshot,
    current: &ClientRectSnapshot,
) -> Option<String> {
    if prepared.same_client_size(current) {
        return None;
    }
    Some(format!(
        "{WINDOW_CHANGED_CODE}: target window resized from {}x{} to {}x{}",
        prepared.width, prepared.height, current.width, current.height
    ))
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
            target: None,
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
            target: None,
        };
        assert_eq!(
            validate_action(&op),
            Err(ActionValidationError::MissingPayloadField("y"))
        );
    }

    fn thousandths_op(kind: &str, payload: serde_json::Value) -> ActionOp {
        ActionOp {
            id: "w".into(),
            kind: kind.into(),
            summary: "test".into(),
            target_kind: None,
            irreversible: false,
            payload: payload.as_object().cloned().unwrap_or_default(),
            target: None,
        }
    }

    #[test]
    fn window_thousandths_map_endpoints_and_midpoint() {
        let snapshot = ClientRectSnapshot {
            left: 100,
            top: 50,
            width: 1000,
            height: 500,
        };
        assert_eq!(window_thousandths_to_screen(0, 0, &snapshot).unwrap(), (100, 50));
        assert_eq!(
            window_thousandths_to_screen(999, 999, &snapshot).unwrap(),
            (1099, 549)
        );
        assert_eq!(window_thousandths_to_screen(500, 500, &snapshot).unwrap(), (600, 300));
        assert!(window_thousandths_to_screen(1000, 0, &snapshot).is_err());
        assert!(window_thousandths_to_screen(-1, 0, &snapshot).is_err());
        let empty = ClientRectSnapshot { left: 0, top: 0, width: 0, height: 10 };
        assert!(window_thousandths_to_screen(0, 0, &empty).is_err());
    }

    #[test]
    fn window_thousandths_validation_rejects_bad_values() {
        let valid = thousandths_op(
            "pointer.move",
            json!({"x": 0, "y": 999, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
        );
        assert!(validate_action(&valid).is_ok());
        for payload in [
            json!({"x": 1.5, "y": 2.0, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
            json!({"x": 1000, "y": 2, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
            json!({"x": -1, "y": 2, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
            json!({"x": 1, "y": 2, "coordinateSpace": "windowThousandths"}),
            json!({"x": 1, "y": 2, "targetHwnd": 42, "coordinateSpace": "screenPixels"}),
            json!({"keys": "enter", "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
        ] {
            let op = thousandths_op("pointer.move", payload.clone());
            let op = if payload.get("keys").is_some() {
                thousandths_op("keyboard.press", payload)
            } else {
                op
            };
            assert!(
                matches!(
                    validate_action(&op),
                    Err(ActionValidationError::InvalidWindowThousandths(_))
                ),
                "payload should be rejected: {op:?}"
            );
        }
        let drag_missing = thousandths_op(
            "pointer.drag",
            json!({"fromX": 0, "fromY": 0, "toX": 10, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
        );
        assert!(validate_action(&drag_missing).is_err());
    }

    #[test]
    fn window_thousandths_normalizes_pointer_payloads_to_physical_pixels() {
        let snapshot = ClientRectSnapshot {
            left: 100,
            top: 50,
            width: 1000,
            height: 500,
        };
        let drag = thousandths_op(
            "pointer.drag",
            json!({"fromX": 0, "fromY": 0, "toX": 999, "toY": 999,
                   "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
        );
        validate_action(&drag).unwrap();
        let normalized = normalize_window_thousandths_action(&drag, &snapshot).unwrap();
        assert_eq!(normalized.payload.get("fromX").unwrap().as_i64(), Some(100));
        assert_eq!(normalized.payload.get("fromY").unwrap().as_i64(), Some(50));
        assert_eq!(normalized.payload.get("toX").unwrap().as_i64(), Some(1099));
        assert_eq!(normalized.payload.get("toY").unwrap().as_i64(), Some(549));
        assert!(normalized.payload.get("coordinateSpace").is_none());
        assert_eq!(normalized.payload.get("targetHwnd").unwrap().as_i64(), Some(42));

        let click = thousandths_op(
            "pointer.click",
            json!({"x": 500, "y": 500, "targetHwnd": 42, "coordinateSpace": "windowThousandths"}),
        );
        let normalized = normalize_window_thousandths_action(&click, &snapshot).unwrap();
        assert_eq!(normalized.payload.get("x").unwrap().as_i64(), Some(600));
        assert_eq!(normalized.payload.get("y").unwrap().as_i64(), Some(300));
    }

    #[test]
    fn window_changed_reason_detects_resize_but_not_move_only() {
        let prepared = ClientRectSnapshot { left: 100, top: 50, width: 1000, height: 500 };
        let moved = ClientRectSnapshot { left: 300, top: 80, width: 1000, height: 500 };
        let resized = ClientRectSnapshot { left: 100, top: 50, width: 800, height: 500 };
        assert_eq!(window_changed_reason(&prepared, &moved), None);
        let reason = window_changed_reason(&prepared, &resized).expect("resize must be detected");
        assert!(reason.contains("WINDOW_CHANGED"));
    }
}

#[cfg(windows)]
mod platform {
    use super::{
        is_window_thousandths_action, normalize_window_thousandths_action, payload_i32,
        payload_string, validate_action, window_changed_reason, ClientRectSnapshot,
        WINDOW_CHANGED_CODE,
    };
    use crate::protocol::ActionOp;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Mutex, OnceLock};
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
        window_snapshot: Option<(isize, ClientRectSnapshot)>,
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
            let (normalized_op, window_snapshot) = if is_window_thousandths_action(op) {
                let target_hwnd = payload_isize(op, "targetHwnd")
                    .ok_or_else(|| "windowThousandths requires targetHwnd".to_string())?;
                let snapshot = client_rect_snapshot(hwnd_from_isize(target_hwnd))?;
                let normalized = normalize_window_thousandths_action(op, &snapshot)?;
                (normalized, Some((target_hwnd, snapshot)))
            } else {
                (op.clone(), None)
            };
            let op = &normalized_op;
            let state = match op.kind.as_str() {
                "pointer.move" => {
                    let to_x = payload_i32(op, "x").map_err(|err| err.to_string())?;
                    let to_y = payload_i32(op, "y").map_err(|err| err.to_string())?;
                    let (from_x, from_y) = crate::input_preemption::cursor_position()
                        .unwrap_or((to_x, to_y));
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
                // Issue #101: every irreversible input kind snapshots its target window
                // at prepare time (explicit `targetHwnd`, the window under the press/
                // scroll point, or the foreground window for keyboard input) so commit
                // can refuse if focus/occlusion moved in between.
                "pointer.click" | "keyboard.text" | "keyboard.press" | "pointer.scroll"
                | "pointer.drag" => PreparedState::Irreversible(with_prepared_target_hwnd(op)),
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
                window_snapshot,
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
            if let Some((target_hwnd, snapshot)) = action.window_snapshot {
                match client_rect_snapshot(hwnd_from_isize(target_hwnd)) {
                    Ok(current) => {
                        if let Some(reason) = window_changed_reason(&snapshot, &current) {
                            return Err(reason);
                        }
                    }
                    Err(err) => {
                        return Err(format!(
                            "{WINDOW_CHANGED_CODE}: target window is no longer measurable: {err}"
                        ));
                    }
                }
            }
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

    /// Issue #114 Phase 2: physical client origin + size snapshot for windowThousandths.
    fn client_rect_snapshot(hwnd: HWND) -> Result<ClientRectSnapshot, String> {
        use windows::Win32::Foundation::{POINT, RECT};
        use windows::Win32::Graphics::Gdi::ClientToScreen;
        use windows::Win32::UI::WindowsAndMessaging::GetClientRect;
        unsafe {
            if !IsWindow(Some(hwnd)).as_bool() {
                return Err(format!("window {} is not valid", hwnd.0 as isize));
            }
            let mut rect = RECT::default();
            GetClientRect(hwnd, &mut rect)
                .map_err(|err| format!("GetClientRect failed: {err}"))?;
            let width = rect.right - rect.left;
            let height = rect.bottom - rect.top;
            if width <= 0 || height <= 0 {
                return Err(format!(
                    "target window client rect is empty: {width}x{height}"
                ));
            }
            let mut origin = POINT { x: 0, y: 0 };
            if !ClientToScreen(hwnd, &mut origin).as_bool() {
                return Err("ClientToScreen failed".into());
            }
            Ok(ClientRectSnapshot {
                left: origin.x,
                top: origin.y,
                width,
                height,
            })
        }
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
        if payload_isize(&op, "targetHwnd").is_some() {
            return op;
        }
        // Issue #101: resolve the target the action will actually land on. Pointer
        // actions use their press/scroll point; keyboard actions have no point and
        // target whichever top-level window currently owns the foreground.
        let point = match op.kind.as_str() {
            "pointer.click" | "pointer.scroll" => {
                match (payload_i32(&op, "x"), payload_i32(&op, "y")) {
                    (Ok(x), Ok(y)) => Some((x, y)),
                    _ => None,
                }
            }
            "pointer.drag" => match (payload_i32(&op, "fromX"), payload_i32(&op, "fromY")) {
                (Ok(x), Ok(y)) => Some((x, y)),
                _ => None,
            },
            _ => None,
        };
        let hwnd = match point {
            Some((x, y)) => window_hwnd_at_point(x, y),
            None if op.kind.starts_with("keyboard.") => {
                let foreground = unsafe { GetForegroundWindow() };
                (!foreground.0.is_null()).then_some(foreground.0 as isize)
            }
            None => None,
        };
        if let Some(hwnd) = hwnd {
            op.payload
                .insert("targetHwnd".into(), serde_json::json!(hwnd));
        }
        op
    }

    fn ensure_irreversible_target_valid(op: &ActionOp) -> Result<(), String> {
        let Some(target_hwnd) = payload_isize(op, "targetHwnd") else {
            return Ok(());
        };
        let target = hwnd_from_isize(target_hwnd);
        // Issue #101: targetHwnd validation covers every irreversible input kind — not
        // just click/text. The check runs against the point the action actually uses
        // (press/scroll point, or the current pointer for coordinate-free scrolls).
        match op.kind.as_str() {
            "pointer.click" | "pointer.scroll" => {
                let coords = (payload_i32(op, "x"), payload_i32(op, "y"));
                let at = match coords {
                    (Ok(x), Ok(y)) => Some((x, y)),
                    // Coordinate-free click/scroll lands at the current pointer.
                    _ => crate::input_preemption::cursor_position(),
                };
                if let Some((x, y)) = at {
                    return ensure_pointer_target_valid(x, y, Some(target_hwnd));
                }
                if !target_root_is_valid(target) {
                    let reason = "pointer target window is no longer valid".to_string();
                    note_target_invalid(&reason);
                    return Err(format!("input.nack: {reason}"));
                }
                Ok(())
            }
            "pointer.drag" => {
                let (Ok(x), Ok(y)) = (payload_i32(op, "fromX"), payload_i32(op, "fromY"))
                else {
                    return Ok(());
                };
                // The drag starts where the button goes down; the drop destination may
                // legitimately be another window, so only the press point is validated.
                ensure_pointer_target_valid(x, y, Some(target_hwnd))
            }
            "keyboard.text" | "keyboard.press" => {
                let foreground = unsafe { GetForegroundWindow() };
                if target_root_is_valid(target)
                    && !foreground.0.is_null()
                    && same_top_level_window(foreground, target)
                {
                    return Ok(());
                }
                let reason = "keyboard target window lost foreground validity".to_string();
                note_target_invalid(&reason);
                Err(format!("input.nack: {reason}"))
            }
            _ => Ok(()),
        }
    }


    /// Outcome of a zero-cursor UIA click probe (issue #101).
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum UiaInvokeOutcome {
        /// A UIA pattern was invoked on the element; the caller must not fall back.
        Invoked,
        /// No invocable element was found (or the probe could not run within its
        /// budget): the caller may use the physical borrow-and-return fallback.
        NotInvocable,
        /// The hit element is protected (password/secure) or disabled. A physical
        /// fallback is forbidden — borrowing the mouse would click a control that must
        /// not be automated or that cannot be clicked.
        Refused,
    }

    /// Reply types carried back from the resident UIA worker thread.
    enum UiaReply {
        Invoke(UiaInvokeOutcome),
        Scroll(bool),
        Value(bool),
    }

    enum UiaCommand {
        InvokeAt {
            x: i32,
            y: i32,
        },
        ScrollAt {
            x: i32,
            y: i32,
            delta_y: i32,
            delta_x: i32,
        },
        SetValueAt {
            x: i32,
            y: i32,
            text: String,
        },
    }

    struct UiaJob {
        command: UiaCommand,
        reply: std::sync::mpsc::SyncSender<UiaReply>,
    }

    struct UiaProbeWorker {
        jobs: Mutex<std::sync::mpsc::SyncSender<UiaJob>>,
    }

    /// Issue #101: UIA probes run on one resident COM (MTA) worker thread instead of
    /// creating a fresh `UIAutomation` (and COM apartment) on every click. Callers wait
    /// at most `UIA_PROBE_TIMEOUT`; a stuck target trips a short breaker so clicks do
    /// not each pay the full timeout while the cross-process call is wedged.
    static UIA_WORKER: OnceLock<Option<UiaProbeWorker>> = OnceLock::new();
    static UIA_BREAKER_OPEN_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
    // Hardware calibration (two clean Win32 fixture runs): the resident UIA
    // worker's first element_from_point + pattern call took 60-87ms, over the old
    // 50ms cap. That spuriously produced NotInvocable and let pointer.click fall
    // back to physical_click_borrowed (cursor moved ~988px). Keep the bounded
    // breaker, but give a genuine cross-process UIA round trip enough budget that
    // the zero-cursor path is deterministic instead of a timing race.
    const UIA_PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_millis(250);
    /// UIAutomation::new on the resident worker is a cold-start cost, not a probe
    /// timeout. Wait boundedly for the worker's ready handshake before ever counting
    /// against the 50ms per-action probe budget; otherwise the first click falls back
    /// to the cursor-borrowing physical path even on a perfectly invocable control.
    const UIA_WORKER_INIT_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(3);
    const UIA_BREAKER_COOLDOWN_MS: u64 = 500;

    fn trip_uia_breaker() {
        let until = crate::overlay::now_ms().saturating_add(UIA_BREAKER_COOLDOWN_MS);
        UIA_BREAKER_OPEN_UNTIL_MS.store(until, Ordering::Release);
    }

    fn uia_worker() -> Option<&'static UiaProbeWorker> {
        UIA_WORKER.get_or_init(spawn_uia_worker).as_ref()
    }

    fn spawn_uia_worker() -> Option<UiaProbeWorker> {
        let (job_tx, job_rx) = std::sync::mpsc::sync_channel::<UiaJob>(1);
        let (ready_tx, ready_rx) = std::sync::mpsc::sync_channel::<()>(1);
        let spawned = std::thread::Builder::new()
            .name("newtype-uia-act".to_string())
            .spawn(move || uia_worker_main(job_rx, ready_tx));
        match spawned {
            Ok(_) => {
                // Do not expose the worker to probes until UIAutomation has been
                // constructed. The first probe used to race this cold-start work and
                // hit the 50ms timeout, causing a physical cursor borrow.
                match ready_rx.recv_timeout(UIA_WORKER_INIT_TIMEOUT) {
                    Ok(()) => Some(UiaProbeWorker {
                        jobs: Mutex::new(job_tx),
                    }),
                    Err(_) => {
                        tracing::warn!("resident UIA act worker initialization timed out");
                        None
                    }
                }
            }
            Err(err) => {
                tracing::warn!("failed to spawn resident UIA act worker: {err}");
                None
            }
        }
    }

    fn uia_worker_main(job_rx: std::sync::mpsc::Receiver<UiaJob>, ready_tx: std::sync::mpsc::SyncSender<()>) {
        let automation = match uiautomation::UIAutomation::new() {
            Ok(automation) => Some(automation),
            Err(err) => {
                tracing::warn!("resident UIA act worker failed to initialize: {err}");
                None
            }
        };
        // Initialization has finished (successfully or not): release the bounded
        // handshake before waiting for the first actual probe job.
        let _ = ready_tx.send(());
        while let Ok(job) = job_rx.recv() {
            let reply = match job.command {
                UiaCommand::InvokeAt { x, y } => UiaReply::Invoke(
                    automation
                        .as_ref()
                        .map_or(UiaInvokeOutcome::NotInvocable, |automation| {
                            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                                uia_invoke_at(automation, x, y)
                            }))
                            .unwrap_or(UiaInvokeOutcome::NotInvocable)
                        }),
                ),
                UiaCommand::ScrollAt {
                    x,
                    y,
                    delta_y,
                    delta_x,
                } => UiaReply::Scroll(automation.as_ref().is_some_and(|automation| {
                    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                        uia_scroll_at(automation, x, y, delta_y, delta_x)
                    }))
                    .unwrap_or(false)
                })),
                UiaCommand::SetValueAt { x, y, text } => UiaReply::Value(
                    automation.as_ref().is_some_and(|automation| {
                        std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                            uia_set_value_at(automation, x, y, &text)
                        }))
                        .unwrap_or(false)
                    }),
                ),
            };
            let _ = job.reply.send(reply);
        }
    }

    /// Send one probe to the resident COM worker and wait at most 50ms for the reply.
    fn send_uia_command(command: UiaCommand) -> Option<UiaReply> {
        if crate::overlay::now_ms() < UIA_BREAKER_OPEN_UNTIL_MS.load(Ordering::Acquire) {
            return None;
        }
        let worker = uia_worker()?;
        let (reply_tx, reply_rx) = std::sync::mpsc::sync_channel::<UiaReply>(1);
        let job = UiaJob {
            command,
            reply: reply_tx,
        };
        let queued = match worker.jobs.lock() {
            // Non-blocking send: a full queue means a previous probe is still wedged
            // inside the cross-process UIA call — trip the breaker instead of piling up.
            Ok(jobs) => jobs.try_send(job).is_ok(),
            Err(_) => false,
        };
        if !queued {
            trip_uia_breaker();
            return None;
        }
        match reply_rx.recv_timeout(UIA_PROBE_TIMEOUT) {
            Ok(reply) => {
                UIA_BREAKER_OPEN_UNTIL_MS.store(0, Ordering::Release);
                Some(reply)
            }
            Err(_) => {
                trip_uia_breaker();
                None
            }
        }
    }

    /// Run on the resident COM worker: walk the control chain and invoke the first
    /// invocable pattern. Protected or disabled controls stop the walk with `Refused`.
    fn uia_invoke_at(
        automation: &uiautomation::UIAutomation,
        x: i32,
        y: i32,
    ) -> UiaInvokeOutcome {
        use uiautomation::patterns::{
            UIExpandCollapsePattern, UIInvokePattern, UISelectionItemPattern, UITogglePattern,
        };
        use uiautomation::types::ExpandCollapseState;

        let Ok(element) = automation.element_from_point(uiautomation::types::Point::new(x, y))
        else {
            return UiaInvokeOutcome::NotInvocable;
        };
        let Ok(walker) = automation.get_control_view_walker() else {
            return UiaInvokeOutcome::NotInvocable;
        };
        // Walk up the control chain looking for an invocable element: the exact hit
        // is often a text leaf inside the button.
        let mut current = Some(element);
        for _ in 0..6 {
            let Some(el) = current else { break };
            // Hard boundaries (issue #101): password/secure fields and disabled
            // controls are refused, not physically clicked as a "fallback".
            if el.is_password().unwrap_or(false) || !el.is_enabled().unwrap_or(true) {
                return UiaInvokeOutcome::Refused;
            }
            // Issue #81: cover the full zero-cursor click surface — buttons expose
            // Invoke, checkboxes Toggle, list items SelectionItem, tree/dropdown nodes
            // ExpandCollapse. Try all four before climbing to the parent.
            if let Ok(pattern) = el.get_pattern::<UIInvokePattern>() {
                return if pattern.invoke().is_ok() {
                    UiaInvokeOutcome::Invoked
                } else {
                    UiaInvokeOutcome::NotInvocable
                };
            }
            if let Ok(pattern) = el.get_pattern::<UITogglePattern>() {
                return if pattern.toggle().is_ok() {
                    UiaInvokeOutcome::Invoked
                } else {
                    UiaInvokeOutcome::NotInvocable
                };
            }
            if let Ok(pattern) = el.get_pattern::<UISelectionItemPattern>() {
                return if pattern.select().is_ok() {
                    UiaInvokeOutcome::Invoked
                } else {
                    UiaInvokeOutcome::NotInvocable
                };
            }
            if let Ok(pattern) = el.get_pattern::<UIExpandCollapsePattern>() {
                // Two-state toggle (issue #83): clicking an already-expanded dropdown
                // or tree node must collapse it, not blindly re-expand.
                let state = pattern.get_state().unwrap_or(ExpandCollapseState::Collapsed);
                let invoked = if state == ExpandCollapseState::Expanded {
                    pattern.collapse().is_ok()
                } else {
                    pattern.expand().is_ok()
                };
                return if invoked {
                    UiaInvokeOutcome::Invoked
                } else {
                    UiaInvokeOutcome::NotInvocable
                };
            }
            current = walker.get_parent(&el).ok();
        }
        UiaInvokeOutcome::NotInvocable
    }

    /// Run on the resident COM worker: prefer the target's ScrollPattern over physical
    /// wheel input (issue #101). Returns true when the scroll was dispatched through UIA.
    fn uia_scroll_at(
        automation: &uiautomation::UIAutomation,
        x: i32,
        y: i32,
        delta_y: i32,
        delta_x: i32,
    ) -> bool {
        use uiautomation::patterns::UIScrollPattern;
        use uiautomation::types::ScrollAmount;

        fn wheel_notches(delta: i32) -> u32 {
            let magnitude = delta.unsigned_abs();
            // Same notch convention as the physical wheel path: values below 120 are
            // already notch counts; larger values are WHEEL_DELTA multiples.
            let notches = if magnitude < 120 {
                magnitude
            } else {
                (magnitude + 119) / 120
            };
            notches.min(10)
        }

        let vertical_notches = wheel_notches(delta_y);
        let horizontal_notches = wheel_notches(delta_x);
        if vertical_notches == 0 && horizontal_notches == 0 {
            return false;
        }
        let Ok(element) = automation.element_from_point(uiautomation::types::Point::new(x, y))
        else {
            return false;
        };
        let Ok(walker) = automation.get_control_view_walker() else {
            return false;
        };
        let mut current = Some(element);
        for _ in 0..8 {
            let Some(el) = current else { break };
            if let Ok(pattern) = el.get_pattern::<UIScrollPattern>() {
                let can_vertical = vertical_notches == 0
                    || pattern.is_vertically_scrollable().unwrap_or(false);
                let can_horizontal = horizontal_notches == 0
                    || pattern.is_horizontally_scrollable().unwrap_or(false);
                if can_vertical && can_horizontal {
                    // A positive wheel delta scrolls content up → UIA Decrement.
                    let vertical = if delta_y > 0 {
                        ScrollAmount::SmallDecrement
                    } else if delta_y < 0 {
                        ScrollAmount::SmallIncrement
                    } else {
                        ScrollAmount::NoAmount
                    };
                    let horizontal = if delta_x > 0 {
                        ScrollAmount::SmallIncrement
                    } else if delta_x < 0 {
                        ScrollAmount::SmallDecrement
                    } else {
                        ScrollAmount::NoAmount
                    };
                    let mut dispatched = true;
                    for _ in 0..vertical_notches {
                        if pattern.scroll(ScrollAmount::NoAmount, vertical).is_err() {
                            dispatched = false;
                            break;
                        }
                    }
                    if dispatched {
                        for _ in 0..horizontal_notches {
                            if pattern.scroll(horizontal, ScrollAmount::NoAmount).is_err() {
                                dispatched = false;
                                break;
                            }
                        }
                    }
                    // Either the pattern scrolled the view or the call failed; in both
                    // cases there is nothing further to climb for — on failure the
                    // caller falls back to the physical wheel.
                    return dispatched;
                }
            }
            current = walker.get_parent(&el).ok();
        }
        false
    }

    /// Run on the resident COM worker: zero-cursor, zero-focus text entry via the UIA
    /// ValuePattern (issue #80). Password/readonly/disabled targets return false so the
    /// caller refuses instead of blind-typing into the foreground window.
    fn uia_set_value_at(
        automation: &uiautomation::UIAutomation,
        x: i32,
        y: i32,
        text: &str,
    ) -> bool {
        use uiautomation::patterns::UIValuePattern;

        let Ok(element) = automation.element_from_point(uiautomation::types::Point::new(x, y))
        else {
            return false;
        };
        let Ok(walker) = automation.get_control_view_walker() else {
            return false;
        };
        let mut current = Some(element);
        for _ in 0..6 {
            let Some(el) = current else { break };
            // Password fields are a hard boundary (issue #81): never write into them
            // through automation, and report the protection verdict distinctly so the
            // caller cannot fall back to physical keystrokes either.
            if el.is_password().unwrap_or(false) || !el.is_enabled().unwrap_or(true) {
                return false;
            }
            if let Ok(pattern) = el.get_pattern::<UIValuePattern>() {
                if pattern.is_readonly().unwrap_or(false) {
                    return false;
                }
                return pattern.set_value(text).is_ok();
            }
            current = walker.get_parent(&el).ok();
        }
        false
    }

    fn try_uia_invoke_at(x: i32, y: i32) -> UiaInvokeOutcome {
        match send_uia_command(UiaCommand::InvokeAt { x, y }) {
            Some(UiaReply::Invoke(outcome)) => outcome,
            _ => UiaInvokeOutcome::NotInvocable,
        }
    }

    fn try_uia_scroll_at(x: i32, y: i32, delta_y: i32, delta_x: i32) -> bool {
        matches!(
            send_uia_command(UiaCommand::ScrollAt {
                x,
                y,
                delta_y,
                delta_x
            }),
            Some(UiaReply::Scroll(true))
        )
    }

    fn try_uia_set_value_at(x: i32, y: i32, text: &str) -> bool {
        matches!(
            send_uia_command(UiaCommand::SetValueAt {
                x,
                y,
                text: text.to_string(),
            }),
            Some(UiaReply::Value(true))
        )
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

    /// RAII key-up guard for `execute_key_chord_with` (Refs #373): once any modifier or
    /// main key-down succeeds, every exit path — mid-chord `input.nack` preemption,
    /// backend error, or panic unwinding — releases all pressed keys in reverse (LIFO)
    /// order so Ctrl/Alt/Shift/Win can never remain stuck down on the host desktop.
    #[cfg(windows)]
    struct KeyReleaseGuard<F: FnMut(u16, bool, bool) -> Result<(), String>> {
        pressed: Vec<(u16, bool)>,
        inject: F,
    }

    #[cfg(windows)]
    impl<F: FnMut(u16, bool, bool) -> Result<(), String>> KeyReleaseGuard<F> {
        fn new(inject: F) -> Self {
            Self {
                pressed: Vec::new(),
                inject,
            }
        }

        fn press(&mut self, scan: u16, e0: bool) -> Result<(), String> {
            (self.inject)(scan, e0, false)?;
            self.pressed.push((scan, e0));
            Ok(())
        }

        /// Releases the most recently pressed key. On failure the key remains queued so
        /// `Drop` retries once while unwinding through the remaining modifiers.
        fn release_top(&mut self) -> Result<(), String> {
            let Some(&(scan, e0)) = self.pressed.last() else {
                return Ok(());
            };
            (self.inject)(scan, e0, true)?;
            self.pressed.pop();
            Ok(())
        }

        /// Releases all remaining pressed keys in LIFO order. A failure on one key does
        /// not short-circuit releasing the rest; the first error is returned.
        fn release_all(mut self) -> Result<(), String> {
            let mut first_err: Option<String> = None;
            while let Some((scan, e0)) = self.pressed.pop() {
                if let Err(err) = (self.inject)(scan, e0, true) {
                    tracing::warn!(scan, e0, error = %err, "failed to release chord key");
                    if first_err.is_none() {
                        first_err = Some(err);
                    }
                }
            }
            match first_err {
                Some(err) => Err(err),
                None => Ok(()),
            }
        }
    }

    #[cfg(windows)]
    impl<F: FnMut(u16, bool, bool) -> Result<(), String>> Drop for KeyReleaseGuard<F> {
        fn drop(&mut self) {
            while let Some((scan, e0)) = self.pressed.pop() {
                if let Err(err) = (self.inject)(scan, e0, true) {
                    tracing::warn!(
                        scan,
                        e0,
                        error = %err,
                        "failed to release chord key during abort/unwind"
                    );
                }
            }
        }
    }

    #[cfg(windows)]
    fn execute_key_chord_with<F>(spec: &str, inject: F) -> Result<(), String>
    where
        F: FnMut(u16, bool, bool) -> Result<(), String>,
    {
        let parts: Vec<&str> = spec
            .split('+')
            .map(|p| p.trim())
            .filter(|p| !p.is_empty())
            .collect();
        if parts.is_empty() {
            return Err("keyboard.press keys spec is empty".into());
        }
        let (main, modifiers) = parts.split_last().unwrap();
        let mut mod_scans = Vec::with_capacity(modifiers.len());
        for modifier in modifiers {
            let scan = modifier_scan(modifier)
                .ok_or_else(|| format!("unknown modifier key: {modifier}"))?;
            mod_scans.push(scan);
        }
        let (scan, e0) = key_scan(main).ok_or_else(|| format!("unknown key: {main}"))?;
        let mut guard = KeyReleaseGuard::new(inject);
        for &(mod_scan, mod_e0) in &mod_scans {
            guard.press(mod_scan, mod_e0)?;
        }
        guard.press(scan, e0)?;
        guard.release_top()?;
        guard.release_all()
    }

    /// Press a key chord like "ctrl+c" or "alt+tab": modifiers down, main key tap,
    /// modifiers up — hardware-level through the backend ladder.
    #[cfg(windows)]
    fn execute_key_chord(spec: &str) -> Result<(), String> {
        execute_key_chord_with(spec, crate::input_preemption::inject_key_scancode_tagged)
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

    /// RAII left-button release for drags (issue #101): once the button-down has been
    /// injected, every exit — step injection error, physical-input preemption, panic
    /// unwinding — must release it, otherwise the desktop is left with a stuck button.
    struct ButtonReleaseGuard {
        button: &'static str,
        armed: bool,
    }

    impl ButtonReleaseGuard {
        fn new(button: &'static str) -> Self {
            Self {
                button,
                armed: true,
            }
        }

        /// Explicit release. On failure the guard stays armed so `Drop` retries once.
        fn release(mut self) -> Result<(), String> {
            let result = crate::input_preemption::inject_mouse_button_tagged(self.button, false);
            if result.is_ok() {
                self.armed = false;
            }
            result
        }
    }

    impl Drop for ButtonReleaseGuard {
        fn drop(&mut self) {
            if self.armed {
                if let Err(err) =
                    crate::input_preemption::inject_mouse_button_tagged(self.button, false)
                {
                    tracing::warn!(error = %err, "failed to release drag button after abort");
                }
            }
        }
    }

    fn execute_irreversible(op: &ActionOp) -> Result<(), String> {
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
                    // or focus). Physical injection is the borrow-and-return last resort —
                    // but only when UIA did not positively refuse a protected/disabled
                    // control (issue #101).
                    if button == "left" {
                        match try_uia_invoke_at(x, y) {
                            UiaInvokeOutcome::Invoked => return Ok(()),
                            UiaInvokeOutcome::Refused => {
                                return Err(format!(
                                    "pointer.click target at ({x},{y}) is a protected or disabled control; refusing physical fallback"
                                ));
                            }
                            UiaInvokeOutcome::NotInvocable => {}
                        }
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
                // UIA ScrollPattern first (issue #101): zero cursor movement and no
                // synthetic wheel when the target exposes a scrollable pattern. A
                // coordinate-free scroll probes whatever sits under the pointer.
                if delta_y != 0 || delta_x != 0 {
                    let probe = match coords {
                        (Ok(x), Ok(y)) => Some((x, y)),
                        _ => crate::input_preemption::cursor_position(),
                    };
                    if let Some((x, y)) = probe {
                        if try_uia_scroll_at(x, y, delta_y, delta_x) {
                            return Ok(());
                        }
                    }
                }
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
                let preempt_baseline = crate::input_preemption::physical_input_seq();
                crate::input_preemption::inject_mouse_move_tagged(from_x, from_y)?;
                if crate::input_preemption::physical_input_seq() != preempt_baseline {
                    // Physical input interrupted the approach before the press: never
                    // start a drag the user did not intend.
                    let _ = crate::input_preemption::inject_mouse_move_tagged(original.0, original.1);
                    return Ok(());
                }
                crate::input_preemption::inject_mouse_button_tagged("left", true)?;
                // From here on the left button is held: the guard releases it on every
                // exit path (issue #101).
                let guard = ButtonReleaseGuard::new("left");
                const STEPS: i32 = 8;
                for step in 1..=STEPS {
                    if crate::input_preemption::physical_input_seq() != preempt_baseline {
                        tracing::info!("pointer.drag aborted mid-flight: physical input preempted");
                        break;
                    }
                    let ix = from_x + (to_x - from_x) * step / STEPS;
                    let iy = from_y + (to_y - from_y) * step / STEPS;
                    crate::input_preemption::inject_mouse_move_tagged(ix, iy)?;
                    std::thread::sleep(std::time::Duration::from_millis(8));
                }
                guard.release()?;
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

    #[cfg(test)]
    mod platform_tests {
        use super::*;
        use serde_json::json;

        fn irreversible_op(kind: &str, payload: serde_json::Value) -> ActionOp {
            ActionOp {
                id: "a".into(),
                kind: kind.into(),
                summary: "test".into(),
                target_kind: None,
                irreversible: true,
                payload: payload.as_object().cloned().unwrap_or_default(),
                target: None,
            }
        }

        fn assert_invalid_target_refused(op: &ActionOp) {
            let err = ensure_irreversible_target_valid(op)
                .expect_err("stale/invalid targetHwnd must be refused");
            assert!(err.contains("input.nack"), "{}: {err}", op.kind);
        }

        #[test]
        fn target_validation_covers_keyboard_press_pointer_scroll_and_drag() {
            let stale = json!(0x7fff_fff0isize);
            assert_invalid_target_refused(&irreversible_op(
                "keyboard.press",
                json!({"keys": "ctrl+c", "targetHwnd": stale}),
            ));
            assert_invalid_target_refused(&irreversible_op(
                "pointer.scroll",
                json!({"deltaY": 1, "x": 10, "y": 10, "targetHwnd": stale}),
            ));
            // Coordinate-free scrolls land at the current pointer position and must
            // still reject a stale target.
            assert_invalid_target_refused(&irreversible_op(
                "pointer.scroll",
                json!({"deltaY": 1, "targetHwnd": stale}),
            ));
            assert_invalid_target_refused(&irreversible_op(
                "pointer.drag",
                json!({"fromX": 10, "fromY": 10, "toX": 50, "toY": 50, "targetHwnd": stale}),
            ));
        }

        #[test]
        fn prepare_snapshot_keeps_explicit_target_for_newly_covered_kinds() {
            for (kind, payload) in [
                ("keyboard.press", json!({"keys": "enter", "targetHwnd": 42})),
                ("pointer.scroll", json!({"deltaY": 1, "x": 1, "y": 1, "targetHwnd": 42})),
                (
                    "pointer.drag",
                    json!({"fromX": 1, "fromY": 1, "toX": 2, "toY": 2, "targetHwnd": 42}),
                ),
            ] {
                let prepared = with_prepared_target_hwnd(&irreversible_op(kind, payload));
                assert_eq!(payload_isize(&prepared, "targetHwnd"), Some(42), "{kind}");
            }
        }

        #[test]
        fn execute_key_chord_presses_and_releases_modifiers_in_lifo_order() {
            let mut events = Vec::new();
            execute_key_chord_with("ctrl+shift+win+f1", |scan, e0, up| {
                events.push((scan, e0, up));
                Ok(())
            })
            .expect("valid chord must succeed");
            assert_eq!(
                events,
                vec![
                    (0x1D, false, false),
                    (0x2A, false, false),
                    (0x5B, true, false),
                    (0x3B, false, false),
                    (0x3B, false, true),
                    (0x5B, true, true),
                    (0x2A, false, true),
                    (0x1D, false, true),
                ]
            );
        }

        #[test]
        fn execute_key_chord_releases_pressed_keys_on_mid_chord_error() {
            let mut events = Vec::new();
            let err = execute_key_chord_with("ctrl+alt+del", |scan, e0, up| {
                events.push((scan, e0, up));
                if scan == 0x38 && !up {
                    return Err("input.nack: physical preempt".into());
                }
                Ok(())
            })
            .expect_err("2nd modifier failure must propagate");
            assert!(err.contains("input.nack"));
            assert_eq!(
                events,
                vec![
                    (0x1D, false, false),
                    (0x38, false, false),
                    (0x1D, false, true),
                ]
            );

            let mut events = Vec::new();
            let mut f1_up_attempts = 0;
            let err = execute_key_chord_with("ctrl+alt+f1", |scan, e0, up| {
                events.push((scan, e0, up));
                if scan == 0x3B && up {
                    f1_up_attempts += 1;
                    if f1_up_attempts == 1 {
                        return Err("transient key-up failure".into());
                    }
                }
                Ok(())
            })
            .expect_err("initial main key-up error must surface");
            assert!(err.contains("transient key-up failure"));
            assert_eq!(
                events,
                vec![
                    (0x1D, false, false),
                    (0x38, false, false),
                    (0x3B, false, false),
                    (0x3B, false, true),
                    (0x3B, false, true),
                    (0x38, false, true),
                    (0x1D, false, true),
                ]
            );
        }

        #[test]
        fn execute_key_chord_continues_releasing_remaining_modifiers_when_one_release_fails() {
            let mut events = Vec::new();
            let err = execute_key_chord_with("ctrl+alt+f1", |scan, e0, up| {
                events.push((scan, e0, up));
                if scan == 0x38 && up {
                    return Err("alt release failed".into());
                }
                Ok(())
            })
            .expect_err("modifier release error must propagate");
            assert_eq!(err, "alt release failed");
            assert_eq!(
                events,
                vec![
                    (0x1D, false, false),
                    (0x38, false, false),
                    (0x3B, false, false),
                    (0x3B, false, true),
                    (0x38, false, true),
                    (0x1D, false, true),
                ]
            );
        }

        #[test]
        fn execute_key_chord_guard_releases_pressed_keys_on_panic_unwind() {
            let events = std::sync::Mutex::new(Vec::new());
            let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let _ = execute_key_chord_with("ctrl+shift+f1", |scan, e0, up| {
                    events.lock().unwrap().push((scan, e0, up));
                    if scan == 0x3B && !up {
                        panic!("simulated backend panic after modifiers pressed");
                    }
                    Ok(())
                });
            }));
            assert!(outcome.is_err(), "panic must unwind");
            assert_eq!(
                *events.lock().unwrap(),
                vec![
                    (0x1D, false, false),
                    (0x2A, false, false),
                    (0x3B, false, false),
                    (0x2A, false, true),
                    (0x1D, false, true),
                ]
            );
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
