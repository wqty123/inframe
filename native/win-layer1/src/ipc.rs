use crate::ai_service::AiService;
#[cfg(windows)]
use crate::protocol::{
    ActPrepareResult, ActionOp, METHOD_ACT_COMMIT, METHOD_ACT_PREPARE, METHOD_ACT_PREVIEW,
    METHOD_ACT_ROLLBACK,
};
use crate::protocol::{
    AiDetectElementsRequest, AiDetectElementsResult, AiSegmentRequest, AiSegmentResult,
    AiSegmentSharedResult, CaptureRoiRequest,
    CaptureRoiResult, ImagePayload, ObserveRequest, PaintOperation, PointerSample, RpcRequest,
    RpcResponse, WindowInfo, WindowInfoRequest, METHOD_AI_DETECT_ELEMENTS,
    METHOD_AI_SEGMENT, METHOD_AI_SEGMENT_SHARED, METHOD_AI_STATUS,
    METHOD_CAPTURE_ROI, METHOD_OBSERVE, METHOD_PAINT, METHOD_SHUTDOWN, METHOD_WINDOW_INFO,
};
use serde_json::Value;
#[cfg(windows)]
use std::collections::HashMap;
use std::sync::{Arc, Mutex};

pub fn decode_rle_mask8(mask: &crate::ai_service::SegmentationMaskRle) -> Vec<u8> {
    let total = mask.width as usize * mask.height as usize;
    let mut out = Vec::with_capacity(total);
    let mut foreground = false;
    for count in &mask.counts {
        let value = if foreground { 1u8 } else { 0u8 };
        out.extend(std::iter::repeat_n(value, *count as usize));
        foreground = !foreground;
    }
    out.resize(total, 0);
    out.truncate(total);
    out
}

pub fn rle_mask_bounds(
    mask: &crate::ai_service::SegmentationMaskRle,
) -> Option<crate::protocol::Rect> {
    let mut index = 0usize;
    let mut foreground = false;
    let mut min_x = i32::MAX;
    let mut min_y = i32::MAX;
    let mut max_x = i32::MIN;
    let mut max_y = i32::MIN;
    for count in &mask.counts {
        if foreground {
            for position in index..index + *count as usize {
                let x = (position % mask.width as usize) as i32 + mask.origin_x;
                let y = (position / mask.width as usize) as i32 + mask.origin_y;
                min_x = min_x.min(x);
                min_y = min_y.min(y);
                max_x = max_x.max(x);
                max_y = max_y.max(y);
            }
        }
        index += *count as usize;
        foreground = !foreground;
    }
    if min_x == i32::MAX {
        None
    } else {
        Some(crate::protocol::Rect {
            x: min_x,
            y: min_y,
            width: max_x - min_x + 1,
            height: max_y - min_y + 1,
        })
    }
}

pub struct Layer1Daemon {
    pub overlay: crate::overlay::OverlayHandle,
    pub sense: crate::sense::SenseHandle,
    pub ai: std::sync::Arc<AiService>,
    pub shared_memory: crate::shared_memory::SharedMemoryBroker,
    pub input_preemption: crate::input_preemption::InputPreemptionMonitor,
    #[cfg(windows)]
    pub actions: crate::act::ActionExecutor,
    #[cfg(windows)]
    prepared_input_sequences: Mutex<HashMap<String, u64>>,
    last_emitted_pointer: Mutex<Option<(i32, i32, u64)>>,
}

/// Forward rich component payloads (quiz/diagram/chart/table/figure) to the L1 WebView2
/// host page as `{"kind":"render","component":...}` JSON (issue #79 upgrade B bridge).
/// The D2D native rendering path stays the fallback/primary until the host page reports
/// readiness; this is additive, lossless, and a no-op when no rich payload is present.
fn forward_l1_component(params: &Value) {
    let op_name = params.get("op").and_then(|v| v.as_str()).unwrap_or("");
    // Lifecycle operations must reach the host page too (issue #81): otherwise removed
    // or expired components linger on screen as ghost DOM forever.
    // The runtime wire terminus is spelled `cancelled` (streaming protocol) — accept
    // both spellings or stream teardown leaks ghost DOM in the host page.
    if op_name == "remove" || op_name == "clear_all" || op_name == "cancel" || op_name == "cancelled" {
        let envelope = serde_json::json!({
            "kind": "lifecycle",
            "op": if op_name == "cancelled" { "cancel" } else { op_name },
            "id": params.get("id").cloned().unwrap_or(serde_json::Value::Null),
            "streamId": params.get("streamId").cloned().unwrap_or(serde_json::Value::Null),
        });
        crate::webview2_layer::queue_json(envelope.to_string());
        // Keep the L1-owned registry in step (issue #83): remove drops one id,
        // clear_all/cancel release everything the host may still be showing.
        match op_name {
            "remove" => {
                if let Some(id) = params.get("id").and_then(|v| v.as_str()) {
                    crate::webview2_layer::l1_unregister(id);
                }
            }
            _ => crate::webview2_layer::l1_clear_owned(),
        }
        return;
    }
    let has_component = ["quiz", "diagram", "chart", "table", "figure", "quizDeck", "liveSurface", "live_surface"]
        .iter()
        .any(|key| params.get(*key).is_some_and(|v| !v.is_null()));
    if !has_component {
        return;
    }
    if let Some(id) = params.get("id").and_then(|v| v.as_str()) {
        crate::webview2_layer::l1_register(id);
    }
    let envelope = serde_json::json!({
        "kind": "render",
        "component": params,
    });
    crate::webview2_layer::queue_json(envelope.to_string());
}

fn decode_paint_image_payload(
    params: &Value,
    broker: &crate::shared_memory::SharedMemoryBroker,
) -> Result<Option<ImagePayload>, String> {
    let Some(image_value) = params.get("image") else {
        return Ok(None);
    };
    let descriptor: crate::shared_memory::SharedMemoryDescriptor =
        serde_json::from_value(image_value.clone())
            .map_err(|err| format!("invalid paint image descriptor: {err}"))?;
    if descriptor.format != "bgra8" {
        return Err(format!(
            "unsupported paint image format {}; expected bgra8",
            descriptor.format
        ));
    }
    let Some(bytes) = broker.read(&descriptor.name)? else {
        return Err(format!(
            "paint image shared memory {} is no longer retained",
            descriptor.name
        ));
    };
    if bytes.len() != descriptor.size_bytes as usize
        || bytes.len() < crate::shared_memory::SHARED_MEMORY_HEADER_BYTES
    {
        return Err("paint image shared memory size mismatch".into());
    }
    let header = &bytes[..crate::shared_memory::SHARED_MEMORY_HEADER_BYTES];
    let magic = u32::from_le_bytes(header[0..4].try_into().expect("fixed header"));
    let version = u32::from_le_bytes(header[4..8].try_into().expect("fixed header"));
    if magic != crate::shared_memory::SHARED_MEMORY_MAGIC
        || version != crate::shared_memory::SHARED_MEMORY_VERSION
    {
        return Err("paint image shared memory header mismatch".into());
    }
    let width = u32::from_le_bytes(header[8..12].try_into().expect("fixed header"));
    let height = u32::from_le_bytes(header[12..16].try_into().expect("fixed header"));
    let payload_bytes = u32::from_le_bytes(header[24..28].try_into().expect("fixed header"));
    if width != descriptor.width || height != descriptor.height {
        return Err("paint image shared memory geometry mismatch".into());
    }
    let expected = width as usize * height as usize * 4;
    if expected != payload_bytes as usize
        || bytes.len() != crate::shared_memory::SHARED_MEMORY_HEADER_BYTES + expected
    {
        return Err("paint image bgra payload length mismatch".into());
    }
    Ok(Some(ImagePayload {
        width,
        height,
        bgra: bytes[crate::shared_memory::SHARED_MEMORY_HEADER_BYTES..].to_vec(),
    }))
}

#[cfg(windows)]
fn query_uia_scroll_state(hwnd_value: isize) -> Option<crate::scroll::ScrollState> {
    crate::scroll::scroll_state_async(hwnd_value)
}

#[cfg(windows)]
fn query_window_info(hwnd_value: isize, include_scroll_state: bool) -> Result<WindowInfo, String> {
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        GetClassNameW, GetClientRect, GetWindowTextLengthW, GetWindowTextW,
        GetWindowThreadProcessId, IsWindow,
    };

    if hwnd_value == 0 {
        return Err("hwnd must be non-zero".into());
    }
    let hwnd = HWND(hwnd_value as *mut core::ffi::c_void);
    unsafe {
        if !IsWindow(Some(hwnd)).as_bool() {
            return Err(format!("window {hwnd_value} is not valid"));
        }
        let title_len = GetWindowTextLengthW(hwnd).max(0) as usize;
        let mut title = vec![0_u16; title_len + 1];
        let copied = GetWindowTextW(hwnd, &mut title) as usize;
        title.truncate(copied);
        let mut class_name = vec![0_u16; 256];
        let class_len = GetClassNameW(hwnd, &mut class_name) as usize;
        class_name.truncate(class_len);
        let mut process_id = 0_u32;
        let _ = GetWindowThreadProcessId(hwnd, Some(&mut process_id));
        let mut client_rect = windows::Win32::Foundation::RECT::default();
        let mut client_origin = windows::Win32::Foundation::POINT { x: 0, y: 0 };
        let client_metrics = if GetClientRect(hwnd, &mut client_rect).is_ok() {
            let _ = windows::Win32::Graphics::Gdi::ClientToScreen(hwnd, &mut client_origin);
            (
                client_origin.x,
                client_origin.y,
                client_rect.right - client_rect.left,
                client_rect.bottom - client_rect.top,
            )
        } else {
            (0, 0, 0, 0)
        };
        let scroll = include_scroll_state
            .then(|| query_uia_scroll_state(hwnd_value))
            .flatten();
        let document = include_scroll_state
            .then(|| crate::document::document_identity_async(hwnd_value))
            .flatten();
        Ok(WindowInfo {
            hwnd: hwnd_value,
            title: String::from_utf16_lossy(&title),
            class_name: String::from_utf16_lossy(&class_name),
            process_id,
            client_x: client_metrics.0,
            client_y: client_metrics.1,
            client_width: client_metrics.2,
            client_height: client_metrics.3,
            document_uri: document.as_ref().and_then(|identity| identity.uri.clone()),
            document_hash: document.as_ref().and_then(|identity| identity.hash.clone()),
            scroll_x_ratio: scroll.and_then(|state| state.x_ratio),
            scroll_y_ratio: scroll.and_then(|state| state.y_ratio),
            scroll_x_view_percent: scroll.map(|state| state.x_view_percent),
            scroll_y_view_percent: scroll.map(|state| state.y_view_percent),
        })
    }
}

#[cfg(windows)]
fn query_pointer_sample() -> Option<PointerSample> {
    let mut point = windows::Win32::Foundation::POINT::default();
    unsafe { windows::Win32::UI::WindowsAndMessaging::GetCursorPos(&mut point) }.ok()?;
    if let Some((x, y)) = crate::debug_override::cursor_override() {
        point.x = x;
        point.y = y;
    }
    let left_down = unsafe {
        windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(
            windows::Win32::UI::Input::KeyboardAndMouse::VK_LBUTTON.0 as i32,
        )
    } < 0;
    Some(PointerSample {
        x: point.x,
        y: point.y,
        ts_ms: crate::input_preemption::now_ms(),
        left_down,
    })
}

#[cfg(not(windows))]
fn query_pointer_sample() -> Option<PointerSample> {
    None
}

#[cfg(windows)]
fn query_foreground_window_info() -> Option<WindowInfo> {
    let foreground = if let Some(hwnd) = crate::debug_override::foreground_override() {
        windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void)
    } else {
        unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() }
    };
    if foreground.0.is_null() {
        None
    } else {
        query_window_info(foreground.0 as isize, true).ok()
    }
}

#[cfg(not(windows))]
fn query_foreground_window_info() -> Option<WindowInfo> {
    None
}

#[cfg(not(windows))]
fn query_window_info(
    _hwnd_value: isize,
    _include_scroll_state: bool,
) -> Result<WindowInfo, String> {
    Err("layer1.windowInfo is only available on Windows".into())
}

impl Layer1Daemon {
    pub fn start() -> Result<Self, String> {
        let overlay = crate::overlay::OverlayHandle::spawn()?;
        let sense = match crate::sense::SenseHandle::start() {
            Ok(sense) => sense,
            Err(err) => {
                let _ = overlay.shutdown();
                return Err(err);
            }
        };
        let input_preemption = match crate::input_preemption::InputPreemptionMonitor::start() {
            Ok(monitor) => monitor,
            Err(err) => {
                let _ = overlay.shutdown();
                return Err(err);
            }
        };
        #[cfg(windows)]
        {
            use std::sync::atomic::{AtomicU64, Ordering};
            use std::sync::Arc;

            let overlay_sender = overlay.command_sender();
            let last_cancel_ms = Arc::new(AtomicU64::new(0));
            crate::input_preemption::set_physical_input_cancel_callback(Arc::new(move || {
                let now = crate::overlay::now_ms();
                let last = last_cancel_ms.load(Ordering::Relaxed);
                if now.saturating_sub(last) < 16 {
                    return;
                }
                last_cancel_ms.store(now, Ordering::Relaxed);
                let _ = overlay_sender.send(crate::overlay::OverlayCommand::CancelEphemeral);
            }));
        }
        Ok(Self {
            overlay,
            sense,
            ai: std::sync::Arc::new(AiService::start_from_env()),
            shared_memory: crate::shared_memory::SharedMemoryBroker::new(),
            input_preemption,
            #[cfg(windows)]
            actions: crate::act::ActionExecutor::new(),
            #[cfg(windows)]
            prepared_input_sequences: Mutex::new(HashMap::new()),
            last_emitted_pointer: Mutex::new(None),
        })
    }

    fn throttle_pointer_sample(&self, sample: PointerSample) -> Option<PointerSample> {
        let mut last = self.last_emitted_pointer.lock().ok()?;
        let should_emit = match *last {
            Some((last_x, last_y, last_ts)) => {
                sample.x != last_x
                    || sample.y != last_y
                    || sample.ts_ms.saturating_sub(last_ts) >= 200
            }
            None => true,
        };
        if should_emit {
            *last = Some((sample.x, sample.y, sample.ts_ms));
            Some(sample)
        } else {
            None
        }
    }

    pub fn handle_rpc(
        &self,
        request: &RpcRequest,
        shutdown: &tokio::sync::watch::Sender<bool>,
    ) -> RpcResponse {
        let id = request.id.unwrap_or(0);
        match request.method.as_str() {
            METHOD_OBSERVE => {
                match serde_json::from_value::<ObserveRequest>(request.params.clone()) {
                    Ok(params) => {
                        if params.wait_events_ms > 0 {
                            let started = std::time::Instant::now();
                            let budget =
                                std::time::Duration::from_millis(params.wait_events_ms.min(250));
                            while started.elapsed() < budget {
                                if self.ai.status().buffered_asr_events > 0
                                    || self.sense.has_pending_hotkeys()
                                {
                                    break;
                                }
                                std::thread::sleep(std::time::Duration::from_millis(1));
                            }
                        }
                        match self.sense.observe(&params) {
                            Ok(mut result) => {
                                result.foreground_window = query_foreground_window_info();
                                result.pointer = query_pointer_sample()
                                    .and_then(|sample| self.throttle_pointer_sample(sample));
                                result.asr_word_events = self.ai.drain_asr_events();
                                result.input_nacks = self.input_preemption.drain();
                                result.ui_events = crate::overlay::drain_ui_events();
                                result.ai_status = Some(self.ai.status());
                                RpcResponse::ok(
                                    id,
                                    serde_json::to_value(result).unwrap_or(Value::Null),
                                )
                            }
                            Err(err) => RpcResponse::err(id, -32010, err),
                        }
                    }
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.observe params: {err}"),
                    ),
                }
            }
            #[cfg(debug_assertions)]
            "layer1.debugClick" => {
                // Validation-only escape hatch: the LL hook deliberately ignores injected
                // input, so automated harnesses cannot exercise quiz hit-testing through
                // synthetic clicks. This debug-build-only RPC drives the same hit-test
                // entry point the hook uses. Release builds do not expose it.
                let x = request.params.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                let y = request.params.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                crate::overlay::quiz_handle_click(x, y);
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            "layer1.debugSetForegroundOverride" => {
                #[cfg(all(windows, debug_assertions))]
                {
                    let hwnd = request.params.get("hwnd").and_then(|v| v.as_i64()).map(|v| v as isize);
                    crate::debug_override::set_foreground_override(hwnd);
                    // Visibility clipping depends on the foreground window — repaint
                    // immediately or a static host leaves the override invisible (issue #80).
                    crate::overlay::request_repaint();
                    RpcResponse::ok(id, serde_json::json!({"ok": true}))
                }
                #[cfg(not(all(windows, debug_assertions)))]
                {
                    RpcResponse::err(id, -32042, "debugSetForegroundOverride is unavailable in release builds")
                }
            }
            "layer1.debugSetCursorOverride" => {
                #[cfg(all(windows, debug_assertions))]
                {
                    let x = request.params.get("x").and_then(|v| v.as_i64()).map(|v| v as i32);
                    let y = request.params.get("y").and_then(|v| v.as_i64()).map(|v| v as i32);
                    crate::debug_override::set_cursor_override(x.zip(y));
                    RpcResponse::ok(id, serde_json::json!({"ok": true}))
                }
                #[cfg(not(all(windows, debug_assertions)))]
                {
                    RpcResponse::err(id, -32041, "debugSetCursorOverride is unavailable in release builds")
                }
            }
            "layer1.debugSimulateInput" => {
                // Zero-intrusion validation channel (user red line): drives the same
                // preemption path as the low-level hook WITHOUT moving the physical
                // cursor or stealing focus. Debug builds only.
                let kind = request
                    .params
                    .get("kind")
                    .and_then(|v| v.as_str())
                    .unwrap_or("mousemove");
                match crate::input_preemption::debug_simulate_physical_input(kind) {
                    Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
                    Err(err) => RpcResponse::err(id, -32040, err),
                }
            }
            "layer1.debugHostMessage" => {
                // Host-page loopback test channel: queue a raw JSON message into the
                // L1 host page exactly as the production paths do — lets probes verify
                // ink/quiz/live-surface rendering without physical input.
                // ink_activate must flow through the daemon-side activation path:
                // zero-chrome ink requires window-region reservations (SetWindowRgn
                // clips everything outside patch geometry), which only ink_activate_at
                // registers. Raw-queueing it would test a path that can never work.
                let msg = request.params.get("message").cloned().unwrap_or(Value::Null);
                if msg.get("kind").and_then(|k| k.as_str()) == Some("ink_activate") {
                    let x = msg.get("x").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    let y = msg.get("y").and_then(|v| v.as_i64()).unwrap_or(0) as i32;
                    crate::spatial_ink::ink_activate_at(x, y);
                } else {
                    crate::webview2_layer::queue_json(msg.to_string());
                }
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            "layer1.documentText" => {
                // PDF text-layer direct read (issue #89 P2): exact text without OCR.
                // `path` may be omitted when `uri` is a document URI the daemon can
                // resolve locally.
                let path = request
                    .params
                    .get("path")
                    .and_then(|v| v.as_str())
                    .map(str::to_string)
                    .or_else(|| {
                        request
                            .params
                            .get("uri")
                            .and_then(|v| v.as_str())
                            .and_then(crate::document_text::local_pdf_path)
                    });
                let pages: Vec<u32> = request
                    .params
                    .get("pages")
                    .and_then(|v| v.as_array())
                    .map(|arr| arr.iter().filter_map(|v| v.as_u64().map(|n| n as u32)).collect())
                    .unwrap_or_default();
                match path {
                    Some(path) => {
                        match crate::document_text::pdf_text_result_cached(&path, &pages) {
                            Ok(result) => RpcResponse::ok(
                                id,
                                serde_json::to_value(result).unwrap_or(Value::Null),
                            ),
                            Err(err) => RpcResponse::err(id, -32050, err),
                        }
                    }
                    None => RpcResponse::err(
                        id,
                        -32602,
                        "layer1.documentText requires a local PDF path or resolvable document uri",
                    ),
                }
            }
            METHOD_PAINT => {
                match serde_json::from_value::<PaintOperation>(request.params.clone()) {
                    Ok(op) => {
                        match decode_paint_image_payload(&request.params, &self.shared_memory)
                            .and_then(|image| self.overlay.apply_with_image(op, image))
                        {
                            Ok(()) => {
                                forward_l1_component(&request.params);
                                RpcResponse::ok(id, serde_json::json!({"ok": true}))
                            }
                            Err(err) => RpcResponse::err(id, -32011, err),
                        }
                    }
                    Err(err) => {
                        RpcResponse::err(id, -32602, format!("invalid layer1.paint params: {err}"))
                    }
                }
            }
            METHOD_WINDOW_INFO => {
                match serde_json::from_value::<WindowInfoRequest>(request.params.clone()) {
                    Ok(params) => match query_window_info(params.hwnd, true) {
                        Ok(info) => {
                            RpcResponse::ok(id, serde_json::to_value(info).unwrap_or(Value::Null))
                        }
                        Err(err) => RpcResponse::err(id, -32015, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.windowInfo params: {err}"),
                    ),
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREPARE => {
                match serde_json::from_value::<ActionOp>(request.params.clone()) {
                    Ok(op) => match self.actions.prepare(&op) {
                        Ok(token) => {
                            if let Ok(mut sequences) = self.prepared_input_sequences.lock() {
                                sequences.insert(token.clone(), self.input_preemption.sequence());
                            }
                            RpcResponse::ok(
                                id,
                                serde_json::to_value(ActPrepareResult { token })
                                    .unwrap_or(Value::Null),
                            )
                        }
                        Err(err) => RpcResponse::err(id, -32012, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.act.prepare params: {err}"),
                    ),
                }
            }
            #[cfg(windows)]
            METHOD_ACT_PREVIEW | METHOD_ACT_COMMIT | METHOD_ACT_ROLLBACK => {
                let token = request
                    .params
                    .get("token")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                if token.is_empty() {
                    return RpcResponse::err(id, -32602, "missing token");
                }
                let preempted = request.method.as_str() == METHOD_ACT_COMMIT
                    && self
                        .prepared_input_sequences
                        .lock()
                        .ok()
                        .and_then(|sequences| sequences.get(&token).copied())
                        .is_some_and(|baseline| baseline != self.input_preemption.sequence());
                if preempted {
                    return RpcResponse {
                        jsonrpc: "2.0".into(),
                        id,
                        result: None,
                        error: Some(crate::protocol::RpcError {
                            code: -32014,
                            message: "input.nack".into(),
                            data: Some(serde_json::json!({
                                "kind": "physical_input",
                                "reason": "physical input preempted prepared action before commit"
                            })),
                        }),
                    };
                }
                let result = match request.method.as_str() {
                    METHOD_ACT_PREVIEW => self.actions.preview(&token),
                    METHOD_ACT_COMMIT => self.actions.commit(&token),
                    _ => self.actions.rollback(&token),
                };
                match result {
                    Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
                    Err(err) if err.contains("input.nack") => RpcResponse {
                        jsonrpc: "2.0".into(),
                        id,
                        result: None,
                        error: Some(crate::protocol::RpcError {
                            code: -32014,
                            message: "input.nack".into(),
                            data: Some(serde_json::json!({
                                "kind": "target_invalid",
                                "reason": err,
                            })),
                        }),
                    },
                    Err(err) => RpcResponse::err(id, -32013, err),
                }
            }
            METHOD_AI_STATUS => RpcResponse::ok(
                id,
                serde_json::to_value(self.ai.status()).unwrap_or(Value::Null),
            ),
            METHOD_AI_DETECT_ELEMENTS => {
                let params = if request.params.is_null() || request.params == serde_json::json!({})
                {
                    Ok(AiDetectElementsRequest::default())
                } else {
                    serde_json::from_value::<AiDetectElementsRequest>(request.params.clone())
                };
                match params {
                    Ok(params) => match self.latest_screen_frame() {
                        Ok(Some(frame)) => match self.ai.detect_elements_roi_bgra(
                            frame.width,
                            frame.height,
                            frame.bgra.as_slice(),
                            params.roi,
                        ) {
                            Ok(elements) => RpcResponse::ok(
                                id,
                                serde_json::to_value(AiDetectElementsResult { elements })
                                    .unwrap_or(Value::Null),
                            ),
                            Err(err) => RpcResponse::err(id, -32021, err),
                        },
                        Ok(None) => {
                            RpcResponse::err(id, -32022, "no WGC screen frame is available yet")
                        }
                        Err(err) => RpcResponse::err(id, -32023, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.detectElements params: {err}"),
                    ),
                }
            }
            "layer1.ai.prewarm" => {
                // Gaze-prewarm (issue #89 P2): encoder pass runs at fixation time so
                // the actual segment request hits cache. Fire-and-forget semantics —
                // prewarm never errors the caller; a failure just means the later
                // segment pays full cost.
                let roi = request
                    .params
                    .get("roi")
                    .cloned()
                    .and_then(|v| serde_json::from_value::<crate::protocol::Rect>(v).ok());
                match self.latest_screen_frame() {
                    Ok(Some(frame)) => {
                        let ai = std::sync::Arc::clone(&self.ai);
                        let width = frame.width;
                        let height = frame.height;
                        let bgra = frame.bgra.clone();
                        std::thread::spawn(move || {
                            let _ = ai.prewarm_roi_bgra(width, height, bgra.as_slice(), roi);
                        });
                        RpcResponse::ok(id, serde_json::json!({"ok": true, "queued": true}))
                    }
                    _ => RpcResponse::ok(id, serde_json::json!({"ok": true, "queued": false})),
                }
            }
            METHOD_AI_SEGMENT => {
                match serde_json::from_value::<AiSegmentRequest>(request.params.clone()) {
                    Ok(params) => match self.latest_screen_frame() {
                        Ok(Some(frame)) => match self.ai.segment_point_roi_bgra(
                            frame.width,
                            frame.height,
                            frame.bgra.as_slice(),
                            params.x,
                            params.y,
                            params.threshold,
                            params.roi,
                        ) {
                            Ok(mask) => {
                                let contours = crate::marching_squares::extract_contours(&mask);
                                RpcResponse::ok(
                                    id,
                                    serde_json::to_value(AiSegmentResult { mask, contours })
                                        .unwrap_or(Value::Null),
                                )
                            }
                            Err(err) => RpcResponse::err(id, -32024, err),
                        },
                        Ok(None) => {
                            RpcResponse::err(id, -32022, "no WGC screen frame is available yet")
                        }
                        Err(err) => RpcResponse::err(id, -32023, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.segment params: {err}"),
                    ),
                }
            }
            METHOD_CAPTURE_ROI => {
                match serde_json::from_value::<CaptureRoiRequest>(request.params.clone()) {
                    // `renderer: "gdi"` forces the BitBlt path even where WGC covers the
                    // region: BitBlt reads the DWM-composited output (what the user actually
                    // sees, including WebView2 composition content that WGC cannot capture),
                    // which makes it the automated visual-verification channel for L1 cards.
                    Ok(params) if params.renderer.as_deref() == Some("gdi") => {
                        match crate::bitblt_capture::bitblt_roi(
                            params.roi.x,
                            params.roi.y,
                            params.roi.width.max(0) as u32,
                            params.roi.height.max(0) as u32,
                        ) {
                            Ok(frame) => {
                                match self.shared_memory.publish(
                                    "capture-roi",
                                    "bgra8",
                                    frame.width,
                                    frame.height,
                                    params.roi.x,
                                    params.roi.y,
                                    0,
                                    frame.bgra.as_slice(),
                                ) {
                                    Ok(shared) => RpcResponse::ok(
                                        id,
                                        serde_json::to_value(CaptureRoiResult { shared })
                                            .unwrap_or(Value::Null),
                                    ),
                                    Err(err) => RpcResponse::err(id, -32030, err),
                                }
                            }
                            Err(err) => RpcResponse::err(id, -32023, err),
                        }
                    }
                    Ok(params) => match self.sense.latest_roi_frame(params.roi) {
                        // Multi-monitor gap (issue #75): the WGC session covers one
                        // monitor — ROIs outside it are a blind spot. BitBlt reads the
                        // composed virtual screen in the same physical-px space.
                        Ok(None) | Err(_) => {
                            match crate::bitblt_capture::bitblt_roi(
                                params.roi.x,
                                params.roi.y,
                                params.roi.width.max(0) as u32,
                                params.roi.height.max(0) as u32,
                            ) {
                                Ok(frame) => {
                                    match self.shared_memory.publish(
                                        "capture-roi",
                                        "bgra8",
                                        frame.width,
                                        frame.height,
                                        params.roi.x,
                                        params.roi.y,
                                        0,
                                        frame.bgra.as_slice(),
                                    ) {
                                        Ok(shared) => RpcResponse::ok(
                                            id,
                                            serde_json::to_value(CaptureRoiResult { shared })
                                                .unwrap_or(Value::Null),
                                        ),
                                        Err(err) => RpcResponse::err(id, -32030, err),
                                    }
                                }
                                Err(err) => RpcResponse::err(id, -32023, err),
                            }
                        }
                        // Cross-monitor ROI spanning (issue #75): virtual_to_frame clips
                        // silently — a size mismatch means part of the request lies
                        // outside the WGC monitor. BitBlt covers the whole virtual
                        // screen uniformly, so prefer it over a partial answer.
                        Ok(Some((frame, _, _)))
                            if frame.width != params.roi.width.max(0) as u32
                                || frame.height != params.roi.height.max(0) as u32 =>
                        {
                            match crate::bitblt_capture::bitblt_roi(
                                params.roi.x,
                                params.roi.y,
                                params.roi.width.max(0) as u32,
                                params.roi.height.max(0) as u32,
                            ) {
                                Ok(frame) => {
                                    match self.shared_memory.publish(
                                        "capture-roi",
                                        "bgra8",
                                        frame.width,
                                        frame.height,
                                        params.roi.x,
                                        params.roi.y,
                                        0,
                                        frame.bgra.as_slice(),
                                    ) {
                                        Ok(shared) => RpcResponse::ok(
                                            id,
                                            serde_json::to_value(CaptureRoiResult { shared })
                                                .unwrap_or(Value::Null),
                                        ),
                                        Err(err) => RpcResponse::err(id, -32030, err),
                                    }
                                }
                                Err(err) => RpcResponse::err(id, -32023, err),
                            }
                        }
                        Ok(Some((frame, origin_x, origin_y))) => {
                            let frame_seq = self
                                .sense
                                .latest_capture_meta()
                                .ok()
                                .flatten()
                                .map(|meta| meta.frame_seq)
                                .unwrap_or(0);
                            match self.shared_memory.publish(
                                "capture-roi",
                                "bgra8",
                                frame.width,
                                frame.height,
                                origin_x,
                                origin_y,
                                frame_seq,
                                frame.bgra.as_slice(),
                            ) {
                                Ok(shared) => RpcResponse::ok(
                                    id,
                                    serde_json::to_value(CaptureRoiResult { shared })
                                        .unwrap_or(Value::Null),
                                ),
                                Err(err) => RpcResponse::err(id, -32030, err),
                            }
                        }
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.capture.roi params: {err}"),
                    ),
                }
            }
            "layer1.monitors" => {
                RpcResponse::ok(
                    id,
                    serde_json::to_value(crate::monitors::enumerate_monitors())
                        .unwrap_or(Value::Null),
                )
            }
            "layer1.childSession.probe" => {
                // Child Session environment self-check (issue #90 PoC DoD-1).
                RpcResponse::ok(
                    id,
                    serde_json::to_value(crate::child_session::probe_child_sessions())
                        .unwrap_or(Value::Null),
                )
            }
            "layer1.capture.window" => {
                // Occlusion-immune per-window capture (issue #90 item 1): frames come
                // from the target window's own DWM surface — visible even when fully
                // covered on the main desktop. Zero focus theft, zero cursor theft.
                let hwnd = request
                    .params
                    .get("hwnd")
                    .and_then(|v| v.as_i64())
                    .map(|v| v as isize);
                match hwnd {
                    Some(hwnd) => {
                        #[cfg(windows)]
                        {
                            match crate::window_capture::latest_window_frame(hwnd) {
                                Ok(Some(frame)) => {
                                    match self.shared_memory.publish(
                                        "window-capture",
                                        "bgra8",
                                        frame.width,
                                        frame.height,
                                        0,
                                        0,
                                        frame.frame_seq,
                                        frame.bgra.as_slice(),
                                    ) {
                                        Ok(shared) => RpcResponse::ok(
                                            id,
                                            serde_json::json!({
                                                "shared": shared,
                                                "capturedAtMs": frame.captured_at_ms,
                                            }),
                                        ),
                                        Err(err) => RpcResponse::err(id, -32031, err),
                                    }
                                }
                                Ok(None) => RpcResponse::err(
                                    id,
                                    -32032,
                                    "window capture started but no frame has arrived yet — retry shortly",
                                ),
                                Err(err) => RpcResponse::err(id, -32033, err),
                            }
                        }
                        #[cfg(not(windows))]
                        {
                            RpcResponse::err(id, -32033, "window capture requires Windows")
                        }
                    }
                    None => RpcResponse::err(id, -32602, "layer1.capture.window requires hwnd"),
                }
            }
            METHOD_AI_SEGMENT_SHARED => {
                match serde_json::from_value::<AiSegmentRequest>(request.params.clone()) {
                    Ok(params) => match self.latest_screen_frame() {
                        Ok(Some(frame)) => match self.ai.segment_point_roi_bgra(
                            frame.width,
                            frame.height,
                            frame.bgra.as_slice(),
                            params.x,
                            params.y,
                            params.threshold,
                            params.roi,
                        ) {
                            Ok(mask) => {
                                let payload = decode_rle_mask8(&mask);
                                match self.shared_memory.publish(
                                    "sam-mask",
                                    "mask8",
                                    mask.width,
                                    mask.height,
                                    mask.origin_x,
                                    mask.origin_y,
                                    0,
                                    &payload,
                                ) {
                                    Ok(shared) => RpcResponse::ok(
                                        id,
                                        serde_json::to_value(AiSegmentSharedResult {
                                            shared,
                                            predicted_iou: mask.predicted_iou,
                                            foreground_pixels: mask.foreground_pixels,
                                            bounds: rle_mask_bounds(&mask),
                                            contours: crate::marching_squares::extract_contours(&mask),
                                        })
                                        .unwrap_or(Value::Null),
                                    ),
                                    Err(err) => RpcResponse::err(id, -32030, err),
                                }
                            }
                            Err(err) => RpcResponse::err(id, -32024, err),
                        },
                        Ok(None) => {
                            RpcResponse::err(id, -32022, "no WGC screen frame is available yet")
                        }
                        Err(err) => RpcResponse::err(id, -32023, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.segmentShared params: {err}"),
                    ),
                }
            }
            METHOD_SHUTDOWN => {
                let _ = shutdown.send(true);
                RpcResponse::ok(id, serde_json::json!({"ok": true}))
            }
            method => RpcResponse::err(id, -32601, format!("method not found: {method}")),
        }
    }

    fn latest_screen_frame(&self) -> Result<Option<crate::sense::FramePixels>, String> {
        self.sense.latest_frame()
    }

    /// Best-effort shared teardown (issue #89 P0): when background threads still
    /// hold daemon references, Arc::try_unwrap fails — this signals every
    /// subsystem through &self so shutdown is never skipped entirely.
    pub fn shutdown_shared(&self) {
        self.input_preemption.shutdown();
        self.ai.shutdown();
        self.sense.shutdown();
        self.overlay.signal_shutdown();
        #[cfg(windows)]
        crate::window_capture::shutdown_window_capture();
    }

    pub fn shutdown(self) {
        self.input_preemption.shutdown();
        self.ai.shutdown();
        self.sense.shutdown();
        #[cfg(windows)]
        crate::window_capture::shutdown_window_capture();
        if let Err(err) = self.overlay.shutdown() {
            tracing::warn!(error = %err, "overlay shutdown failed");
        }
    }
}

pub fn encode_response(response: &RpcResponse) -> Result<String, serde_json::Error> {
    serde_json::to_string(response)
}

pub fn parse_request(line: &str) -> Result<RpcRequest, serde_json::Error> {
    serde_json::from_str(line)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newline_delimited_json_rpc_roundtrip() {
        let request = RpcRequest::new(3, METHOD_PAINT, serde_json::json!({"op":"clear_all"}));
        let line = serde_json::to_string(&request).unwrap();
        let decoded = parse_request(&line).unwrap();
        assert_eq!(decoded.method, METHOD_PAINT);
        let response = RpcResponse::ok(3, serde_json::json!({"ok":true}));
        assert!(encode_response(&response).unwrap().contains("\"ok\":true"));
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::windows::named_pipe::ServerOptions;
    use tokio::sync::watch;

    pub async fn run_ipc_server(
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
        shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        // Instance pool: a single-instance acceptor makes every concurrent client race
        // ERROR_PIPE_BUSY in the window between connect and re-creation (test suites and
        // the MCP long-lived connection hit this constantly). Four independent accept
        // loops mean four simultaneous connects are served without client-side waiting.
        let mut acceptors = Vec::new();
        for _ in 0..4 {
            acceptors.push(tokio::spawn(accept_loop(
                daemon.clone(),
                shutdown_tx.clone(),
                shutdown_rx.clone(),
            )));
        }
        for acceptor in acceptors {
            if let Err(err) = acceptor.await {
            tracing::error!(error = %err, "named pipe acceptor task panicked; pool capacity degraded");
        }
        }
        Ok(())
    }

    async fn accept_loop(
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            // Transient pipe creation/connect failures must never kill the listener:
            // a daemon whose pipe vanishes while the process stays alive is the worst
            // possible failure mode (observed on real hardware — process "Responding"
            // yet clients get ERROR_FILE_NOT_FOUND).
            let server = match ServerOptions::new().create(crate::protocol::PIPE_NAME) {
                Ok(server) => server,
                Err(err) => {
                    tracing::warn!(error = %err, "named pipe creation failed; retrying");
                    tokio::time::sleep(std::time::Duration::from_millis(250)).await;
                    continue;
                }
            };
            tokio::select! {
                connected = server.connect() => {
                    if let Err(err) = connected {
                        tracing::warn!(error = %err, "named pipe connect failed; recreating");
                        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                        continue;
                    }
                    let daemon = daemon.clone();
                    let shutdown_tx = shutdown_tx.clone();
                    tokio::spawn(async move {
                        if let Err(err) = handle_pipe_client(server, daemon, shutdown_tx).await {
                            tracing::warn!(error = %err, "layer1 IPC client ended with error");
                        }
                    });
                }
                changed = shutdown_rx.changed() => {
                    if changed.is_err() || *shutdown_rx.borrow() {
                        return Ok(());
                    }
                }
            }
        }
    }

    async fn handle_pipe_client(
        pipe: tokio::net::windows::named_pipe::NamedPipeServer,
        daemon: Arc<Layer1Daemon>,
        shutdown_tx: watch::Sender<bool>,
    ) -> Result<(), String> {
        // Child-process herding (issue #68): the client may register spawned helper
        // processes (eyetrax sidecar, calibration scripts) via layer1.trackProcess.
        // They join a kill-on-close job owned by this connection; when the client
        // disconnects — crash, restart, or clean exit — the kernel reaps them all
        // in the same instant. No polling, no powershell, no zombies.
        #[cfg(windows)]
        let child_job = crate::host::create_child_job().ok();
        // Graceful disconnect degradation (issue #97): any exit path — client crash,
        // write timeout, read error, panic-unwind through ? — must return the host to
        // 100% native input pass-through. A dead client can never complete its drag or
        // click, so capture state is always safe to reset; prepared act tokens are
        // connection-scoped intent and die with the connection. Hit regions are NOT
        // cleared here: they mirror on-screen components, which are durable spatial
        // artifacts by design — a runtime restart rebinds them rather than ghosting.
        struct DisconnectCleanup {
            daemon: Arc<Layer1Daemon>,
        }
        impl Drop for DisconnectCleanup {
            fn drop(&mut self) {
                crate::input_preemption::reset_interaction_capture_state();
                if let Ok(mut sequences) = self.daemon.prepared_input_sequences.lock() {
                    sequences.clear();
                }
                tracing::info!("IPC client disconnected — input capture state and prepared tokens reset");
            }
        }
        let _disconnect_cleanup = DisconnectCleanup {
            daemon: Arc::clone(&daemon),
        };
        let (read_half, mut write_half) = tokio::io::split(pipe);
        let mut lines = BufReader::new(read_half).lines();
        while let Some(line) = lines
            .next_line()
            .await
            .map_err(|err| format!("IPC read failed: {err}"))?
        {
            if line.trim().is_empty() {
                continue;
            }
            #[cfg(windows)]
            let tracked = if line.contains("\"layer1.trackProcess\"") {
                serde_json::from_str::<serde_json::Value>(&line)
                    .ok()
                    .and_then(|v| v.get("params").and_then(|p| p.get("pid")).and_then(|p| p.as_u64()))
                    // Defense-in-depth (handoff item): reject malformed or suicidal
                    // registrations before the u32 cast — pid 0 is not a process, a cast
                    // truncation would job-assign an unrelated process, and registering
                    // the daemon itself would make any client disconnect kill the daemon.
                    .filter(|pid| {
                        *pid != 0
                            && *pid <= u32::MAX as u64
                            && *pid as u32 != std::process::id()
                    })
                    .map(|pid| {
                        let result = child_job
                            .as_ref()
                            .ok_or_else(|| "child job unavailable".to_string())
                            .and_then(|job| crate::host::assign_pid_to_job(job, pid as u32));
                        match &result {
                            Ok(()) => tracing::info!(pid, "child process joined connection-scoped job"),
                            Err(err) => tracing::warn!(pid, error = %err, "trackProcess failed"),
                        }
                        result.is_ok()
                    })
            } else {
                None
            };
            let daemon = daemon.clone();
            let shutdown_tx = shutdown_tx.clone();
            let response = if let Some(ok) = tracked {
                let id = serde_json::from_str::<serde_json::Value>(&line)
                    .ok()
                    .and_then(|v| v.get("id").and_then(|i| i.as_u64()))
                    .unwrap_or(0);
                RpcResponse::ok(id, serde_json::json!({ "tracked": ok }))
            } else {
            tokio::task::spawn_blocking(move || match parse_request(&line) {
                Ok(request) => daemon.handle_rpc(&request, &shutdown_tx),
                Err(err) => RpcResponse::err(0, -32700, format!("parse error: {err}")),
            })
            .await
            .map_err(|err| format!("IPC worker join failed: {err}"))?
            };
            let mut encoded =
                encode_response(&response).map_err(|err| format!("IPC encode failed: {err}"))?;
            encoded.push('\n');
            // A write that cannot complete within a few seconds means the client is
            // frozen or dead-but-not-closed (suspended process, jammed event loop).
            // Dropping the connection then is a feature, not a failure: it releases the
            // connection-scoped Job Object so the kernel reaps that client's helpers.
            tokio::time::timeout(
                std::time::Duration::from_secs(5),
                write_half.write_all(encoded.as_bytes()),
            )
            .await
            .map_err(|_| "IPC write timed out; dropping frozen client".to_string())?
            .map_err(|err| format!("IPC write failed: {err}"))?;
        }
        Ok(())
    }
}

#[cfg(windows)]
pub use platform::run_ipc_server;

#[cfg(not(windows))]
pub async fn run_ipc_server(
    _daemon: Arc<Layer1Daemon>,
    _shutdown_tx: tokio::sync::watch::Sender<bool>,
    _shutdown_rx: tokio::sync::watch::Receiver<bool>,
) -> Result<(), String> {
    Err("win-layer1 IPC is only available on Windows named pipes".into())
}
