use crate::ai_service::AiService;
#[cfg(windows)]
use crate::protocol::{
    ActPrepareResult, ActionOp, METHOD_ACT_COMMIT, METHOD_ACT_PREPARE, METHOD_ACT_PREVIEW,
    METHOD_ACT_ROLLBACK,
};
use crate::protocol::{
    AiDetectElementsRequest, AiDetectElementsResult, AiSegmentRequest, AiSegmentResult,
    AiSegmentSharedResult, CalibrateGazeRequest, CalibrateGazeResult,
    CaptureGazeCalibrationPointRequest, CaptureGazeCalibrationPointResult, CaptureRoiRequest,
    CaptureRoiResult, ImagePayload, ObserveRequest, PaintOperation, PointerSample, RpcRequest,
    RpcResponse, WindowInfo, WindowInfoRequest, METHOD_AI_CALIBRATE_GAZE,
    METHOD_AI_CAPTURE_GAZE_CALIBRATION_POINT, METHOD_AI_DETECT_ELEMENTS,
    METHOD_AI_GET_GAZE_CALIBRATION, METHOD_AI_SEGMENT, METHOD_AI_SEGMENT_SHARED, METHOD_AI_STATUS,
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
    pub ai: AiService,
    pub shared_memory: crate::shared_memory::SharedMemoryBroker,
    pub input_preemption: crate::input_preemption::InputPreemptionMonitor,
    #[cfg(windows)]
    pub actions: crate::act::ActionExecutor,
    #[cfg(windows)]
    prepared_input_sequences: Mutex<HashMap<String, u64>>,
    last_emitted_pointer: Mutex<Option<(i32, i32, u64)>>,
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
    let foreground = unsafe { windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow() };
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
            ai: AiService::start_from_env(),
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
                                result.gaze_samples = self.ai.drain_gaze_samples();
                                result.asr_word_events = self.ai.drain_asr_events();
                                result.input_nacks = self.input_preemption.drain();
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
            METHOD_PAINT => {
                match serde_json::from_value::<PaintOperation>(request.params.clone()) {
                    Ok(op) => {
                        match decode_paint_image_payload(&request.params, &self.shared_memory)
                            .and_then(|image| self.overlay.apply_with_image(op, image))
                        {
                            Ok(()) => RpcResponse::ok(id, serde_json::json!({"ok": true})),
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
            METHOD_AI_GET_GAZE_CALIBRATION => RpcResponse::ok(
                id,
                serde_json::to_value(CalibrateGazeResult {
                    calibration: self.ai.gaze_calibration(),
                })
                .unwrap_or(Value::Null),
            ),
            METHOD_AI_CAPTURE_GAZE_CALIBRATION_POINT => {
                match serde_json::from_value::<CaptureGazeCalibrationPointRequest>(
                    request.params.clone(),
                ) {
                    Ok(params) => match self.ai.capture_gaze_calibration_point(
                        params.screen_x_norm,
                        params.screen_y_norm,
                        params.max_age_ms,
                    ) {
                        Ok((point, sample)) => RpcResponse::ok(
                            id,
                            serde_json::to_value(CaptureGazeCalibrationPointResult {
                                point,
                                sample_ts_ms: sample.ts_ms,
                                confidence: sample.confidence,
                            })
                            .unwrap_or(Value::Null),
                        ),
                        Err(err) => RpcResponse::err(id, -32021, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid gaze calibration capture params: {err}"),
                    ),
                }
            }
            METHOD_AI_CALIBRATE_GAZE => {
                match serde_json::from_value::<CalibrateGazeRequest>(request.params.clone()) {
                    Ok(params) => {
                        let result = if let Some(calibration) = params.calibration {
                            if [
                                calibration.a,
                                calibration.b,
                                calibration.tx,
                                calibration.c,
                                calibration.d,
                                calibration.ty,
                            ]
                            .into_iter()
                            .all(f32::is_finite)
                            {
                                self.ai
                                    .set_gaze_calibration(calibration)
                                    .map(|()| calibration)
                            } else {
                                Err("gaze calibration coefficients must be finite".into())
                            }
                        } else {
                            self.ai.fit_gaze_calibration(&params.points)
                        };
                        match result {
                            Ok(calibration) => RpcResponse::ok(
                                id,
                                serde_json::to_value(CalibrateGazeResult { calibration })
                                    .unwrap_or(Value::Null),
                            ),
                            Err(err) => RpcResponse::err(id, -32020, err),
                        }
                    }
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.ai.calibrateGaze params: {err}"),
                    ),
                }
            }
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
                            Ok(mask) => RpcResponse::ok(
                                id,
                                serde_json::to_value(AiSegmentResult { mask })
                                    .unwrap_or(Value::Null),
                            ),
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
                    Ok(params) => match self.sense.latest_roi_frame(params.roi) {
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
                        Ok(None) => {
                            RpcResponse::err(id, -32022, "no WGC screen frame is available yet")
                        }
                        Err(err) => RpcResponse::err(id, -32023, err),
                    },
                    Err(err) => RpcResponse::err(
                        id,
                        -32602,
                        format!("invalid layer1.capture.roi params: {err}"),
                    ),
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

    pub fn shutdown(self) {
        self.input_preemption.shutdown();
        self.ai.shutdown();
        self.sense.shutdown();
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
        mut shutdown_rx: watch::Receiver<bool>,
    ) -> Result<(), String> {
        loop {
            if *shutdown_rx.borrow() {
                return Ok(());
            }
            let server = ServerOptions::new()
                .create(crate::protocol::PIPE_NAME)
                .map_err(|err| format!("named pipe creation failed: {err}"))?;
            tokio::select! {
                connected = server.connect() => {
                    connected.map_err(|err| format!("named pipe connect failed: {err}"))?;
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
            let daemon = daemon.clone();
            let shutdown_tx = shutdown_tx.clone();
            let response = tokio::task::spawn_blocking(move || match parse_request(&line) {
                Ok(request) => daemon.handle_rpc(&request, &shutdown_tx),
                Err(err) => RpcResponse::err(0, -32700, format!("parse error: {err}")),
            })
            .await
            .map_err(|err| format!("IPC worker join failed: {err}"))?;
            let mut encoded =
                encode_response(&response).map_err(|err| format!("IPC encode failed: {err}"))?;
            encoded.push('\n');
            write_half
                .write_all(encoded.as_bytes())
                .await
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
