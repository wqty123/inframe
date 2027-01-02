#[cfg(not(windows))]
use crate::protocol::CaptureFrameMeta;
use crate::protocol::{
    ObserveRequest, ObserveResult, UiaChangeKind, UiaDiff, UiaFieldChange, UiaNodeChange,
};
use serde_json::Value;

pub fn empty_observe(ts_ms: u64) -> ObserveResult {
    ObserveResult {
        ts_ms,
        capture: None,
        ocr_words: Vec::new(),
        uia: Vec::new(),
        hotkey_events: Vec::new(),
        visual_samples: Vec::new(),
        asr_word_events: Vec::new(),
        input_nacks: Vec::new(),
        ui_events: Vec::new(),
        ai_status: None,
        foreground_window: None,
        pointer: None,
        text_selection: None,
        uia_diff: None,
        diff_supported: None,
        diff_fallback: None,
        diff_occupation: None,
        external_window_activity: Vec::new(),
        stream_events: Vec::new(),
        qpc_ticks: None,
        qpc_freq_hz: None,
        input_health: None,
        pdf_backend: None,
        tsf_host: None,
    }
}

/// Issue #114 Phase 2: flatten a UIA forest into index paths (`0.2.1`) and compact
/// node records (children cleared so an `added` subtree is covered by one entry per
/// node rather than duplicated nested copies).
fn flatten_uia_records(
    nodes: &[crate::protocol::UiaNode],
    prefix: &str,
    out: &mut std::collections::BTreeMap<String, Value>,
) {
    for (index, node) in nodes.iter().enumerate() {
        let path = if prefix.is_empty() {
            index.to_string()
        } else {
            format!("{prefix}.{index}")
        };
        let mut record = serde_json::to_value(node).unwrap_or(Value::Null);
        if let Some(object) = record.as_object_mut() {
            if let Some(children) = object.get_mut("children").and_then(Value::as_array_mut) {
                children.clear();
            }
        }
        out.insert(path.clone(), record);
        flatten_uia_records(&node.children, &path, out);
    }
}

/// Pure full-vs-next UIA snapshot differ used by `showDiff` (issue #114 Phase 2).
/// Returns only node-level changes, sorted by path, plus the serialized sizes used
/// for the caller's fallback decision (`change_count > maxDiffNotifications` or
/// `diff_bytes >= full_bytes`). It never touches UIA/COM and is fully deterministic.
pub fn diff_uia_snapshots(
    previous: &[crate::protocol::UiaNode],
    current: &[crate::protocol::UiaNode],
    _max_diff_notifications: usize,
) -> UiaDiff {
    let mut before = std::collections::BTreeMap::new();
    let mut after = std::collections::BTreeMap::new();
    flatten_uia_records(previous, "", &mut before);
    flatten_uia_records(current, "", &mut after);
    let mut paths: Vec<String> = before.keys().chain(after.keys()).cloned().collect();
    paths.sort();
    paths.dedup();
    let mut changes = Vec::new();
    for path in paths {
        match (before.get(&path), after.get(&path)) {
            (Some(old), Some(new)) if old != new => {
                let mut keys: Vec<&String> = old
                    .as_object()
                    .into_iter()
                    .flat_map(|o| o.keys())
                    .chain(new.as_object().into_iter().flat_map(|o| o.keys()))
                    .collect();
                keys.sort();
                keys.dedup();
                let fields = keys
                    .into_iter()
                    .filter_map(|key| {
                        let before = old.get(key.as_str()).cloned().unwrap_or(Value::Null);
                        let after = new.get(key.as_str()).cloned().unwrap_or(Value::Null);
                        (before != after).then(|| UiaFieldChange {
                            field: key.clone(),
                            before,
                            after,
                        })
                    })
                    .collect::<Vec<_>>();
                if !fields.is_empty() {
                    changes.push(UiaNodeChange {
                        path,
                        kind: UiaChangeKind::Changed,
                        fields,
                        node: None,
                    });
                }
            }
            (None, Some(new)) => changes.push(UiaNodeChange {
                path,
                kind: UiaChangeKind::Added,
                fields: Vec::new(),
                node: Some(new.clone()),
            }),
            (Some(old), None) => changes.push(UiaNodeChange {
                path,
                kind: UiaChangeKind::Removed,
                fields: Vec::new(),
                node: Some(old.clone()),
            }),
            _ => {}
        }
    }
    let full_bytes = serde_json::to_vec(current).map(|bytes| bytes.len()).unwrap_or(0);
    let change_count = changes.len();
    let mut diff = UiaDiff {
        changes,
        change_count,
        full_bytes,
        diff_bytes: 0,
    };
    // diff_bytes includes the UiaDiff envelope, so iterate until the decimal
    // width of the number itself is stable.
    let mut diff_bytes = 0usize;
    for _ in 0..8 {
        diff.diff_bytes = diff_bytes;
        let next = serde_json::to_vec(&diff).map(|bytes| bytes.len()).unwrap_or(0);
        if next == diff_bytes {
            break;
        }
        diff_bytes = next;
    }
    diff.diff_bytes = diff_bytes;
    diff
}

pub fn uia_diff_should_fallback(diff: &UiaDiff, max_diff_notifications: usize) -> bool {
    diff.change_count > max_diff_notifications || diff.diff_bytes >= diff.full_bytes
}

/// Apply the `showDiff` decision to an observe result. `previous == None` is the
/// first (or shape-changed) read and returns the full tree. Returns true only when
/// the result carries a delta in `uiaDiff` (the full `uia` is then empty).
pub fn apply_show_diff(
    result: &mut ObserveResult,
    previous: Option<&[crate::protocol::UiaNode]>,
    current: &[crate::protocol::UiaNode],
    max_diff_notifications: usize,
) -> bool {
    result.diff_supported = Some(true);
    let Some(previous) = previous else {
        result.uia = current.to_vec();
        result.uia_diff = None;
        result.diff_fallback = None;
        result.diff_occupation = Some(1.0);
        return false;
    };
    let diff = diff_uia_snapshots(previous, current, max_diff_notifications);
    let occupation = if diff.full_bytes == 0 {
        if diff.diff_bytes == 0 { 0.0 } else { 1.0 }
    } else {
        diff.diff_bytes as f32 / diff.full_bytes as f32
    };
    result.diff_occupation = Some(occupation);
    if uia_diff_should_fallback(&diff, max_diff_notifications) {
        result.uia = current.to_vec();
        result.uia_diff = None;
        result.diff_fallback = Some(true);
        false
    } else {
        result.uia.clear();
        result.uia_diff = Some(diff);
        result.diff_fallback = Some(false);
        true
    }
}

pub fn sample_visual_region_bgra(
    frame_width: u32,
    frame_height: u32,
    bgra: &[u8],
    request: crate::protocol::VisualSampleRequest,
) -> Option<crate::protocol::VisualSample> {
    use crate::protocol::VisualSample;
    if frame_width == 0
        || frame_height == 0
        || bgra.len() < frame_width as usize * frame_height as usize * 4
    {
        return None;
    }
    let x0 = request.rect.x.max(0) as u32;
    let y0 = request.rect.y.max(0) as u32;
    let x1 = (request.rect.x + request.rect.width).max(0) as u32;
    let y1 = (request.rect.y + request.rect.height).max(0) as u32;
    let x1 = x1.min(frame_width);
    let y1 = y1.min(frame_height);
    if x1 <= x0 || y1 <= y0 {
        return None;
    }
    let margin = request.margin_px.max(0) as u32;
    let outer_x0 = x0.saturating_sub(margin);
    let outer_y0 = y0.saturating_sub(margin);
    let outer_x1 = (x1 + margin).min(frame_width);
    let outer_y1 = (y1 + margin).min(frame_height);

    let mut inner_count = 0u64;
    let mut inner_sum = [0u64; 3];
    let mut inner_lum_sum = 0f32;
    let mut margin_count = 0u64;
    let mut margin_sum = [0u64; 3];
    for y in outer_y0..outer_y1 {
        for x in outer_x0..outer_x1 {
            let index = ((y * frame_width + x) * 4) as usize;
            if index + 2 >= bgra.len() {
                continue;
            }
            let rgb = [bgra[index + 2], bgra[index + 1], bgra[index]];
            let in_inner = x >= x0 && x < x1 && y >= y0 && y < y1;
            if in_inner {
                inner_count += 1;
                for channel in 0..3 {
                    inner_sum[channel] += u64::from(rgb[channel]);
                }
                let lum = 0.2126 * f32::from(rgb[0])
                    + 0.7152 * f32::from(rgb[1])
                    + 0.0722 * f32::from(rgb[2]);
                inner_lum_sum += lum;
            } else {
                margin_count += 1;
                for channel in 0..3 {
                    margin_sum[channel] += u64::from(rgb[channel]);
                }
            }
        }
    }
    if inner_count == 0 {
        return None;
    }
    let avg = |sum: [u64; 3], count: u64| {
        [
            sum[0].checked_div(count).unwrap_or(0) as u8,
            sum[1].checked_div(count).unwrap_or(0) as u8,
            sum[2].checked_div(count).unwrap_or(0) as u8,
        ]
    };
    let background_rgb = avg(inner_sum, inner_count);
    let margin_rgb = avg(margin_sum, margin_count);
    let mean_lum = inner_lum_sum / inner_count as f32;
    // Second pass for mean absolute luminance deviation. Kept simple and bounded by caller rect size.
    let mut deviation_sum = 0f32;
    for y in y0..y1 {
        for x in x0..x1 {
            let index = ((y * frame_width + x) * 4) as usize;
            if index + 2 >= bgra.len() {
                continue;
            }
            let lum = 0.2126 * f32::from(bgra[index + 2])
                + 0.7152 * f32::from(bgra[index + 1])
                + 0.0722 * f32::from(bgra[index]);
            deviation_sum += (lum - mean_lum).abs();
        }
    }
    let contrast = deviation_sum / inner_count as f32;
    let mut whitespace = 0u64;
    if margin_count > 0 {
        for y in outer_y0..outer_y1 {
            for x in outer_x0..outer_x1 {
                let in_inner = x >= x0 && x < x1 && y >= y0 && y < y1;
                if in_inner {
                    continue;
                }
                let index = ((y * frame_width + x) * 4) as usize;
                if index + 2 >= bgra.len() {
                    continue;
                }
                let dr = i32::from(bgra[index + 2]) - i32::from(margin_rgb[0]);
                let dg = i32::from(bgra[index + 1]) - i32::from(margin_rgb[1]);
                let db = i32::from(bgra[index]) - i32::from(margin_rgb[2]);
                if dr.abs() + dg.abs() + db.abs() <= 36 {
                    whitespace += 1;
                }
            }
        }
    }
    Some(VisualSample {
        rect: request.rect,
        margin_px: request.margin_px,
        background_rgb,
        margin_rgb,
        contrast,
        margin_whitespace_ratio: if margin_count == 0 {
            0.0
        } else {
            whitespace as f32 / margin_count as f32
        },
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ObserveRequest;

    #[test]
    fn observe_request_defaults_are_bounded() {
        let request = ObserveRequest::default();
        assert!(request.include_uia);
        assert!(request.uia_depth <= 8);
        assert!(request.max_uia_nodes <= 1024);
        assert!(empty_observe(1).hotkey_events.is_empty());
    }

    #[test]
    fn visual_sampler_reports_background_and_margin_uniformity() {
        let mut pixels = vec![255u8; 20 * 20 * 4];
        for y in 5..10 {
            for x in 5..10 {
                let index = (y * 20 + x) * 4;
                pixels[index] = 0;
                pixels[index + 1] = 0;
                pixels[index + 2] = 0;
                pixels[index + 3] = 255;
            }
        }
        let sample = sample_visual_region_bgra(
            20,
            20,
            &pixels,
            crate::protocol::VisualSampleRequest {
                rect: crate::protocol::Rect {
                    x: 5,
                    y: 5,
                    width: 5,
                    height: 5,
                },
                margin_px: 2,
            },
        )
        .unwrap();
        assert_eq!(sample.background_rgb, [0, 0, 0]);
        assert_eq!(sample.margin_rgb, [255, 255, 255]);
        assert!(sample.margin_whitespace_ratio > 0.99);
    }

    fn diff_test_node(name: &str, children: Vec<crate::protocol::UiaNode>) -> crate::protocol::UiaNode {
        crate::protocol::UiaNode {
            name: name.to_string(),
            automation_id: format!("id-{name}"),
            class_name: "Button".to_string(),
            control_type: "Button".to_string(),
            process_id: 7,
            native_window_handle: 42,
            runtime_id: vec![1, 2],
            rect: crate::protocol::Rect { x: 1, y: 2, width: 30, height: 20 },
            enabled: true,
            offscreen: false,
            hard_protected: false,
            children,
        }
    }

    #[test]
    fn show_diff_request_wire_defaults_and_overrides() {
        let default = serde_json::from_value::<ObserveRequest>(serde_json::json!({})).unwrap();
        assert!(!default.show_diff);
        assert_eq!(default.max_diff_notifications, 50);
        let explicit = serde_json::from_value::<ObserveRequest>(serde_json::json!({
            "showDiff": true, "maxDiffNotifications": 9
        }))
        .unwrap();
        assert!(explicit.show_diff);
        assert_eq!(explicit.max_diff_notifications, 9);
    }

    #[test]
    fn show_diff_first_read_is_full_then_small_change_is_a_delta() {
        let first = diff_test_node("Save", vec![diff_test_node("Label", Vec::new())]);
        let mut result = empty_observe(1);
        assert!(!apply_show_diff(&mut result, None, std::slice::from_ref(&first), 50));
        assert_eq!(result.uia, vec![first.clone()]);
        assert_eq!(result.diff_supported, Some(true));
        assert_eq!(result.diff_occupation, Some(1.0));
        assert!(result.uia_diff.is_none());
        assert!(result.diff_fallback.is_none());

        let mut second = first.clone();
        second.children[0].name = "Saving".to_string();
        let mut delta = empty_observe(2);
        assert!(apply_show_diff(&mut delta, Some(std::slice::from_ref(&first)), std::slice::from_ref(&second), 50));
        assert!(delta.uia.is_empty());
        assert_eq!(delta.diff_fallback, Some(false));
        let diff = delta.uia_diff.clone().unwrap();
        assert_eq!(diff.change_count, 1);
        assert!(diff.diff_bytes < diff.full_bytes);
        assert_eq!(diff.changes[0].path, "0.0");
        assert_eq!(diff.changes[0].kind, UiaChangeKind::Changed);
        assert_eq!(diff.changes[0].fields[0].field, "name");
        assert_eq!(diff.changes[0].fields[0].before, serde_json::json!("Label"));
        assert_eq!(diff.changes[0].fields[0].after, serde_json::json!("Saving"));
        let wire = serde_json::to_value(&delta).unwrap();
        assert!(wire.get("uiaDiff").is_some());
        assert_eq!(wire["diffFallback"], serde_json::json!(false));
        assert_eq!(wire["diffSupported"], serde_json::json!(true));
        assert!(wire.get("diffOccupation").is_some());
        assert!(wire.get("uiaDiff").unwrap()["changes"][0]["fields"][0].get("before").is_some());
    }

    #[test]
    fn show_diff_unchanged_snapshot_is_an_empty_delta() {
        let tree = vec![diff_test_node("Root", vec![diff_test_node("Child", Vec::new())])];
        let mut result = empty_observe(1);
        assert!(apply_show_diff(&mut result, Some(&tree), &tree, 50));
        assert!(result.uia.is_empty());
        let diff = result.uia_diff.unwrap();
        assert_eq!(diff.change_count, 0);
        assert!(diff.changes.is_empty());
        assert_eq!(result.diff_fallback, Some(false));
    }

    #[test]
    fn show_diff_added_and_removed_nodes_use_compact_records() {
        let child = diff_test_node("Child", Vec::new());
        let with_child = vec![diff_test_node("Root", vec![child])];
        let without_child = vec![diff_test_node("Root", Vec::new())];
        let removed = diff_uia_snapshots(&with_child, &without_child, 50);
        assert_eq!(removed.changes.len(), 1);
        assert_eq!(removed.changes[0].kind, UiaChangeKind::Removed);
        assert_eq!(removed.changes[0].path, "0.0");
        assert_eq!(
            removed.changes[0].node.as_ref().unwrap()["children"],
            serde_json::json!([])
        );
        let added = diff_uia_snapshots(&without_child, &with_child, 50);
        assert_eq!(added.changes.len(), 1);
        assert_eq!(added.changes[0].kind, UiaChangeKind::Added);
        assert_eq!(added.changes[0].path, "0.0");
        assert_eq!(
            added.changes[0].node.as_ref().unwrap()["children"],
            serde_json::json!([])
        );
    }

    #[test]
    fn show_diff_falls_back_when_change_count_exceeds_maximum() {
        let before = (0..51).map(|i| diff_test_node(&format!("old-{i}"), Vec::new())).collect::<Vec<_>>();
        let after = (0..51).map(|i| diff_test_node(&format!("new-{i}"), Vec::new())).collect::<Vec<_>>();
        let diff = diff_uia_snapshots(&before, &after, 50);
        assert_eq!(diff.change_count, 51);
        assert!(uia_diff_should_fallback(&diff, 50));
        let mut result = empty_observe(1);
        assert!(!apply_show_diff(&mut result, Some(&before), &after, 50));
        assert_eq!(result.uia, after);
        assert!(result.uia_diff.is_none());
        assert_eq!(result.diff_fallback, Some(true));
    }

    #[test]
    fn show_diff_falls_back_when_delta_bytes_are_not_smaller_than_full_tree() {
        let previous: Vec<crate::protocol::UiaNode> = Vec::new();
        let current = vec![diff_test_node("OnlyNode", Vec::new())];
        let diff = diff_uia_snapshots(&previous, &current, 50);
        assert_eq!(diff.change_count, 1);
        assert!(diff.diff_bytes >= diff.full_bytes);
        assert!(uia_diff_should_fallback(&diff, 50));
        let mut result = empty_observe(1);
        assert!(!apply_show_diff(&mut result, Some(&previous), &current, 50));
        assert_eq!(result.uia, current);
        assert!(result.uia_diff.is_none());
        assert_eq!(result.diff_fallback, Some(true));
    }

    #[test]
    fn show_diff_limit_zero_forces_full_for_any_change() {
        let before = vec![diff_test_node("A", Vec::new())];
        let mut after = before.clone();
        after[0].enabled = false;
        let mut result = empty_observe(1);
        assert!(!apply_show_diff(&mut result, Some(&before), &after, 0));
        assert_eq!(result.diff_fallback, Some(true));
        assert_eq!(result.uia, after);
    }
}

#[cfg(windows)]
mod platform {
    use super::*;
    use arc_swap::{ArcSwap, ArcSwapOption};
    use crate::overlay::now_ms;
    use crate::protocol::{CaptureFrameMeta, DirtyRect, HotkeyEvent, OcrWord, Rect, UiaNode};
    use global_hotkey::hotkey::{Code, HotKey, Modifiers};
    use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
    use std::cell::RefCell;
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread::JoinHandle;
    use std::time::Duration;
    use uiautomation::{
        types::ElementMode, types::Handle as UiaHandle, types::Point as UiaPoint, types::TreeScope,
        types::UIProperty, variants::Value as UiaVariantValue, UIAutomation,
    };
    use windows::Graphics::Imaging::{BitmapAlphaMode, BitmapPixelFormat, SoftwareBitmap};
    use windows::Media::Ocr::OcrEngine;
    use windows::Win32::Foundation::POINT;
    use windows::Win32::System::WinRT::{RoInitialize, RO_INIT_MULTITHREADED};
    use windows::Win32::UI::WindowsAndMessaging::{
        DispatchMessageW, PostThreadMessageW, TranslateMessage, WindowFromPoint, MSG, WM_QUIT,
    };
    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::monitor::Monitor;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };

    type BoxError = Box<dyn std::error::Error + Send + Sync>;

    #[derive(Clone)]
    pub struct FramePixels {
        pub width: u32,
        pub height: u32,
        pub bgra: Arc<Vec<u8>>,
    }

    /// Latest background-OCR result published as a lock-free hot snapshot (issue #93).
    #[derive(Clone, Default)]
    pub struct OcrHot {
        pub frame_seq: u64,
        pub computed_at_ms: u64,
        pub words: Vec<OcrWord>,
        /// Requested virtual-desktop ROI this snapshot was cropped to (issue #127);
        /// `None` means the full captured frame. Readers must not treat a cropped
        /// snapshot as a full-frame answer.
        pub roi: Option<crate::protocol::Rect>,
    }

    impl CaptureShared {
        /// Signal the OCR worker immediately while preserving the fallback timeout.
        /// `roi` is the latest virtual-desktop region requested by observe; the worker
        /// crops recognition to it when worthwhile (issue #127 ROI priority).
        pub fn request_ocr(&self, roi: Option<crate::protocol::Rect>) {
            let _guard = match self.ocr_wake_lock.lock() {
                Ok(guard) => guard,
                Err(poisoned) => poisoned.into_inner(),
            };
            if let Ok(mut requested) = self.ocr_requested_roi.lock() {
                *requested = roi;
            }
            self.ocr_wanted.store(true, Ordering::Release);
            self.ocr_wake.notify_one();
        }
    }

    pub struct CaptureShared {
        pub meta: Mutex<Option<CaptureFrameMeta>>,
        /// Lock-free latest-frame snapshot (issue #108): readers (theme sampling, visual
        /// sampling, OCR worker) load an Arc without taking a mutex; the capture callback
        /// patches dirty rows via Arc::make_mut.
        pub pixels: ArcSwapOption<FramePixels>,
        /// OCR result hot snapshot, refreshed off the observe hot path (issue #93).
        pub ocr_hot: ArcSwap<OcrHot>,
        /// Set by observe when OCR words are requested; consumed by the OCR worker.
        pub ocr_wanted: AtomicBool,
        /// Latest virtual-desktop OCR ROI requested by observe (issue #127).
        pub ocr_requested_roi: Mutex<Option<crate::protocol::Rect>>,
        /// Event-driven OCR wake (issue #127): observe notifies immediately instead of
        /// leaving the worker to sleep through its fallback poll interval.
        pub ocr_wake: std::sync::Condvar,
        pub ocr_wake_lock: Mutex<()>,
        pub frame_seq: AtomicU64,
        /// Round86: wall-clock timestamp of the latest observe demand. The WGC
        /// callback uses a short idle lease to coalesce all animated-desktop
        /// frames when no caller is observing, while keeping interactive small
        /// dirty updates frame-synchronous and heavy frames capped at 10Hz.
        pub last_observe_ms: AtomicU64,
        /// Virtual-desktop rect of the monitor this WGC session is capturing
        /// (issue #75): sampling APIs must subtract this origin before indexing
        /// frame pixels — frame space is monitor-local, requests are virtual.
        pub monitor_rect: Mutex<Option<crate::protocol::Rect>>,
        /// Raw HMONITOR of the captured monitor for the follow thread.
        pub monitor_handle: std::sync::atomic::AtomicIsize,
    }

    /// Minimum spacing between expensive full/mostly-full monitor WGC copies
    /// (Round81 idle-CPU root cause). The monitor session runs for the whole
    /// daemon lifetime; small dirty rectangles still copy immediately, while
    /// full-area updates (empty dirty list = full frame per WGC) are coalesced.
    const MONITOR_HEAVY_FRAME_MIN_INTERVAL_MS: u64 = 100;
    /// Round86: when no observe request has arrived within this lease, coalesce
    /// every WGC frame (including small animated-desktop dirty rects) to one per
    /// 1000ms. Active observation keeps the Round81 split (small synchronous,
    /// heavy 100ms). Cuts idle CPU from ~23% to <5% on an animated wallpaper.
    const MONITOR_IDLE_FRAME_MIN_INTERVAL_MS: u64 = 1000;
    const MONITOR_OBSERVE_ACTIVE_LEASE_MS: u64 = 300;

    fn monitor_observe_is_active(now_ms: u64, last_observe_ms: u64) -> bool {
        last_observe_ms != 0
            && now_ms.saturating_sub(last_observe_ms) <= MONITOR_OBSERVE_ACTIVE_LEASE_MS
    }

    /// True when an observe request is asking for scene-level content (UIA/OCR).
    /// Metadata-only event long-polls still get the latest capture metadata from the
    /// idle 1Hz path and must not renew the WGC active-frame demand lease.
    fn observe_demands_scene(request: &ObserveRequest) -> bool {
        request.include_uia || request.include_ocr
    }

    /// All-frame idle gate: time supplied for deterministic unit tests.
    fn monitor_idle_frame_due(now_ms: u64, last_any_ms: Option<u64>) -> bool {
        match last_any_ms {
            None => true,
            Some(last) => now_ms.saturating_sub(last) >= MONITOR_IDLE_FRAME_MIN_INTERVAL_MS,
        }
    }

    /// Sum of dirty-rect areas clipped to the frame. Pure helper for the idle
    /// frame gate so tests never touch WGC or a real desktop.
    fn monitor_dirty_area(width: u32, height: u32, dirty: &[DirtyRect]) -> u128 {
        let frame_w = width as i64;
        let frame_h = height as i64;
        let mut area = 0u128;
        for rect in dirty {
            let x0 = i64::from(rect.x).max(0);
            let y0 = i64::from(rect.y).max(0);
            let x1 = (i64::from(rect.x) + i64::from(rect.width)).clamp(0, frame_w);
            let y1 = (i64::from(rect.y) + i64::from(rect.height)).clamp(0, frame_h);
            if x1 > x0 && y1 > y0 {
                area = area.saturating_add((x1 - x0) as u128 * (y1 - y0) as u128);
            }
        }
        area
    }

    /// Clipped bounding box of all dirty rects, in monitor-local pixels.
    /// Used to map only the changed sub-rectangle from the WGC frame texture
    /// instead of allocating a full-monitor staging texture per small update.
    fn monitor_dirty_bounds(
        width: u32,
        height: u32,
        dirty: &[DirtyRect],
    ) -> Option<(u32, u32, u32, u32)> {
        let frame_w = i64::from(width);
        let frame_h = i64::from(height);
        let mut min_x = frame_w;
        let mut min_y = frame_h;
        let mut max_x = 0i64;
        let mut max_y = 0i64;
        let mut found = false;
        for rect in dirty {
            let x0 = i64::from(rect.x).max(0);
            let y0 = i64::from(rect.y).max(0);
            let x1 = (i64::from(rect.x) + i64::from(rect.width)).clamp(0, frame_w);
            let y1 = (i64::from(rect.y) + i64::from(rect.height)).clamp(0, frame_h);
            if x1 > x0 && y1 > y0 {
                min_x = min_x.min(x0);
                min_y = min_y.min(y0);
                max_x = max_x.max(x1);
                max_y = max_y.max(y1);
                found = true;
            }
        }
        found.then_some((min_x as u32, min_y as u32, max_x as u32, max_y as u32))
    }

    /// Small dirty updates with a compact bounding box are mapped via
    /// `Frame::buffer_crop` (Round86 idle-CPU root cause: `Frame::buffer()`
    /// allocates a full-monitor staging texture and copies the entire GPU
    /// texture even when a small animation changes <5% of the desktop).
    fn monitor_dirty_crop_bounds(
        width: u32,
        height: u32,
        dirty: &[DirtyRect],
        heavy_update: bool,
    ) -> Option<(u32, u32, u32, u32)> {
        if heavy_update || dirty.is_empty() { return None; }
        let bounds = monitor_dirty_bounds(width, height, dirty)?;
        let total = u128::from(width) * u128::from(height);
        let area = u128::from(bounds.2 - bounds.0) * u128::from(bounds.3 - bounds.1);
        (total > 0 && area.saturating_mul(2) <= total).then_some(bounds)
    }

    /// True when applying this frame would copy at least half of the surface
    /// (WGC's empty dirty-list contract means the whole frame is new).
    fn monitor_frame_is_heavy_update(width: u32, height: u32, dirty: &[DirtyRect]) -> bool {
        let total = width as u128 * height as u128;
        if total == 0 {
            return false;
        }
        if dirty.is_empty() {
            return true;
        }
        monitor_dirty_area(width, height, dirty).saturating_mul(2) >= total
    }

    /// Bounded idle coalescing gate for heavy monitor frames. Time is supplied
    /// explicitly so the 60/120Hz → ≤10Hz behavior is unit-testable offline.
    fn monitor_heavy_frame_due(now_ms: u64, last_ms: Option<u64>) -> bool {
        match last_ms {
            None => true,
            Some(last) => {
                now_ms.saturating_sub(last) >= MONITOR_HEAVY_FRAME_MIN_INTERVAL_MS
            }
        }
    }

    struct CaptureHandler {
        shared: Arc<CaptureShared>,
        last_heavy_frame_ms: Option<u64>,
        last_any_frame_ms: Option<u64>,
        // Round86 opt-in idle-CPU diagnostics (enabled with NEWTYPE_WGC_DIAG=1).
        diag_enabled: bool,
        diag_since_ms: u64,
        diag_total: u64,
        diag_heavy: u64,
        diag_small: u64,
        diag_skipped: u64,
        diag_area_sum: u128,
        diag_area_max: u128,
        diag_dirty_count_max: usize,
    }

    impl CaptureHandler {
        fn diag_frame(
            &mut self,
            width: u32,
            height: u32,
            dirty: &[DirtyRect],
            area: u128,
            heavy: bool,
            accepted: bool,
        ) {
            if !self.diag_enabled { return; }
            self.diag_total += 1;
            if heavy { self.diag_heavy += 1; } else { self.diag_small += 1; }
            if !accepted { self.diag_skipped += 1; }
            self.diag_area_sum = self.diag_area_sum.saturating_add(area);
            self.diag_area_max = self.diag_area_max.max(area);
            self.diag_dirty_count_max = self.diag_dirty_count_max.max(dirty.len());
            let now = now_ms();
            if now.saturating_sub(self.diag_since_ms) >= 2000 {
                let total_area = (width as u128) * (height as u128);
                let pct = if total_area > 0 { area as f64 * 100.0 / total_area as f64 } else { 0.0 };
                tracing::info!(
                    frames = self.diag_total,
                    heavy = self.diag_heavy,
                    small = self.diag_small,
                    skipped = self.diag_skipped,
                    dirty_count_max = self.diag_dirty_count_max,
                    area_sum = self.diag_area_sum as f64,
                    area_max = self.diag_area_max as f64,
                    area_max_pct = format!("{pct:.3}"),
                    width, height,
                    "wgc idle diagnostics"
                );
                self.diag_since_ms = now;
                self.diag_total = 0; self.diag_heavy = 0; self.diag_small = 0; self.diag_skipped = 0;
                self.diag_area_sum = 0; self.diag_area_max = 0; self.diag_dirty_count_max = 0;
            }
        }
    }

    impl GraphicsCaptureApiHandler for CaptureHandler {
        type Flags = Arc<CaptureShared>;
        type Error = BoxError;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self {
                shared: ctx.flags,
                last_heavy_frame_ms: None,
                last_any_frame_ms: None,
                diag_enabled: std::env::var_os("NEWTYPE_WGC_DIAG").is_some(),
                diag_since_ms: now_ms(),
                diag_total: 0, diag_heavy: 0, diag_small: 0, diag_skipped: 0,
                diag_area_sum: 0, diag_area_max: 0, diag_dirty_count_max: 0,
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            _capture_control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            let dirty_rects = frame
                .dirty_regions()
                .unwrap_or_default()
                .into_iter()
                .map(|rect| DirtyRect {
                    x: rect.x,
                    y: rect.y,
                    width: rect.width,
                    height: rect.height,
                })
                .collect::<Vec<_>>();
            let width = frame.width();
            let height = frame.height();
            // Round81 idle-CPU root cause: the monitor session is always live and
            // WGC's empty dirty-list means "whole frame new", so a 60/120Hz stream
            // used to map + copy a full 4K surface on every callback and bump
            // frame_seq, re-triggering OCR on unchanged/idle frames. Coalesce only
            // heavy (>=50% area) updates to ≤10Hz; small dirty rectangles stay
            // frame-synchronous and avoid any additional active-interaction latency.
            // Gate BEFORE frame.buffer() so skipped frames never map/copy GPU memory.
            let now_ms = now_ms();
            let observe_active = monitor_observe_is_active(
                now_ms,
                self.shared.last_observe_ms.load(Ordering::Relaxed),
            );
            let heavy_update = monitor_frame_is_heavy_update(width, height, &dirty_rects);
            // Active observation: Round81 split (small dirty rects synchronous,
            // heavy <=10Hz). Idle (no observe within lease): coalesce every frame
            // including wallpaper/UI small animations to <=1Hz so a live desktop
            // does not pin one core in SetWindowRgn/dirty-copy paths.
            let due = if observe_active {
                !heavy_update || monitor_heavy_frame_due(now_ms, self.last_heavy_frame_ms)
            } else {
                monitor_idle_frame_due(now_ms, self.last_any_frame_ms)
            };
            self.diag_frame(
                width,
                height,
                &dirty_rects,
                monitor_dirty_area(width, height, &dirty_rects),
                heavy_update,
                due,
            );
            if !due {
                return Ok(());
            }
            let timestamp_qpc_us = frame
                .timestamp()
                .map(|ts| (ts.Duration / 10).max(0) as u64)
                .unwrap_or_default();
            let frame_seq = self.shared.frame_seq.fetch_add(1, Ordering::Relaxed) + 1;

            // Round86 idle-CPU root cause: `Frame::buffer()` allocates a full-monitor
            // staging texture and CopyResource's the entire GPU frame for every callback.
            // A small idle animation (a few % of pixels at ~20Hz) therefore burned
            // ~1 core even though PR #231's heavy-frame gate correctly skipped heavy
            // frames. For non-heavy, compact dirty bounds, map only the changed
            // sub-rectangle with `buffer_crop()` and patch the existing snapshot.
            let crop_bounds = monitor_dirty_crop_bounds(
                width,
                height,
                &dirty_rects,
                heavy_update,
            );
            let (origin_x, origin_y, buffer_width, buffer_height) = match crop_bounds {
                Some((x0, y0, x1, y1)) => (x0, y0, x1 - x0, y1 - y0),
                None => (0, 0, width, height),
            };
            let mut buffer = match crop_bounds {
                Some(_) => frame.buffer_crop(
                    origin_x,
                    origin_y,
                    origin_x + buffer_width,
                    origin_y + buffer_height,
                )?,
                None => frame.buffer()?,
            };
            let row_pitch = buffer.row_pitch() as usize;
            let raw = buffer.as_raw_buffer();
            let bytes_per_row = buffer_width as usize * 4;
            let required_raw = row_pitch
                .saturating_mul(buffer_height.saturating_sub(1) as usize)
                .saturating_add(bytes_per_row);

            // Copy dirty rows straight out of the mapped staging texture using the real
            // D3D row pitch (issue #93). The old `as_nopadding_buffer` path first compacted
            // the entire padded frame into a temporary Vec (a full 1–2GB/s copy at refresh
            // rate) only for this function to copy the rows again. Now untouched rows are
            // never read and the alpha-free contiguous backing store stays coherent.
            if width > 0
                && height > 0
                && buffer_width > 0
                && buffer_height > 0
                && raw.len() >= required_raw
            {
                let required_len = width as usize * height as usize * 4;
                let current = self.shared.pixels.load_full();
                let mut frame_pixels = match current {
                    Some(existing) => match Arc::try_unwrap(existing) {
                        Ok(owned)
                            if owned.width == width
                                && owned.height == height
                                && owned.bgra.len() == required_len =>
                        {
                            owned
                        }
                        Ok(_) => FramePixels {
                            width,
                            height,
                            bgra: Arc::new(vec![0u8; required_len]),
                        },
                        Err(shared) => {
                            // A reader holds the snapshot: copy-on-write the backing store.
                            let mut copy = (*shared).clone();
                            if copy.width != width
                                || copy.height != height
                                || copy.bgra.len() != required_len
                            {
                                copy = FramePixels {
                                    width,
                                    height,
                                    bgra: Arc::new(vec![0u8; required_len]),
                                };
                            }
                            copy
                        }
                    },
                    None => FramePixels {
                        width,
                        height,
                        bgra: Arc::new(vec![0u8; required_len]),
                    },
                };
                let target = Arc::make_mut(&mut frame_pixels.bgra);
                if dirty_rects.is_empty() {
                    // WGC contract: an EMPTY dirty-region list means the whole frame is
                    // new (not "nothing changed") — skipping the copy here silently freezes
                    // the snapshot during full-frame updates like video playback (issue #65 P1).
                    // crop_bounds is None here, so the buffer is the full monitor frame.
                    if row_pitch == bytes_per_row {
                        let copy_len = target.len().min(raw.len());
                        target[..copy_len].copy_from_slice(&raw[..copy_len]);
                    } else {
                        for y in 0..height as usize {
                            let src = y * row_pitch;
                            let dst = y * bytes_per_row;
                            target[dst..dst + bytes_per_row]
                                .copy_from_slice(&raw[src..src + bytes_per_row]);
                        }
                    }
                } else {
                    for rect in &dirty_rects {
                        let x0 = rect.x.max(0) as u32;
                        let y0 = rect.y.max(0) as u32;
                        let x1 = ((rect.x + rect.width).max(0) as u32).min(width);
                        let y1 = ((rect.y + rect.height).max(0) as u32).min(height);
                        if x1 <= x0 || y1 <= y0 {
                            continue;
                        }
                        let row_bytes = (x1 - x0) as usize * 4;
                        for y in y0..y1 {
                            let src_y = (y - origin_y) as usize;
                            let src_x = (x0 - origin_x) as usize;
                            let src = src_y * row_pitch + src_x * 4;
                            let dst = (y as usize * width as usize + x0 as usize) * 4;
                            target[dst..dst + row_bytes]
                                .copy_from_slice(&raw[src..src + row_bytes]);
                        }
                    }
                }
                self.shared.pixels.store(Some(Arc::new(frame_pixels)));
            }

            self.last_any_frame_ms = Some(now_ms);
            if heavy_update {
                self.last_heavy_frame_ms = Some(now_ms);
            }
            if let Ok(mut meta) = self.shared.meta.lock() {
                *meta = Some(CaptureFrameMeta {
                    frame_seq,
                    timestamp_qpc_us,
                    width,
                    height,
                    dirty_rects,
                    qpc_ticks: None,
                    qpc_freq_hz: None,
                });
            }
            Ok(())
        }
    }

    /// Round107: checked compact BGRA byte length for OCR input/crops.
    /// Rejects zero dimensions, WinRT i32 overflow and usize/u64 multiply
    /// overflow before any buffer check, allocation or WinRT call.
    fn checked_ocr_bgra_bytes(width: u32, height: u32) -> Option<usize> {
        if width == 0 || height == 0 || width > i32::MAX as u32 || height > i32::MAX as u32 {
            return None;
        }
        let bytes = u64::from(width)
            .checked_mul(u64::from(height))?
            .checked_mul(4)?;
        usize::try_from(bytes).ok()
    }

    /// Validate OCR result floats before any `as i32` cast. NaN/Infinity,
    /// zero/negative dimensions, i32 overflow and rectangles outside the OCR
    /// input frame are rejected (the individual word is skipped).
    fn checked_ocr_bounds(
        x: f32,
        y: f32,
        width: f32,
        height: f32,
        frame_width: u32,
        frame_height: u32,
    ) -> Option<crate::protocol::Rect> {
        if !x.is_finite() || !y.is_finite() || !width.is_finite() || !height.is_finite() {
            return None;
        }
        // Check the original sign as well: a small negative coordinate could
        // round to -0.0 and otherwise slip through `x < 0.0`.
        if x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0 {
            return None;
        }
        let (x, y, width, height) = (
            f64::from(x.round()),
            f64::from(y.round()),
            f64::from(width.round()),
            f64::from(height.round()),
        );
        if x < 0.0 || y < 0.0 || width <= 0.0 || height <= 0.0 {
            return None;
        }
        if x > f64::from(i32::MAX)
            || y > f64::from(i32::MAX)
            || width > f64::from(i32::MAX)
            || height > f64::from(i32::MAX)
        {
            return None;
        }
        let (x, y, width, height) = (x as i32, y as i32, width as i32, height as i32);
        let right = i64::from(x) + i64::from(width);
        let bottom = i64::from(y) + i64::from(height);
        if right > i64::from(frame_width) || bottom > i64::from(frame_height) {
            return None;
        }
        Some(crate::protocol::Rect { x, y, width, height })
    }

    /// Trim only for the emptiness check; legal non-empty text is returned
    /// byte-for-byte unchanged. Controls and lossy U+FFFD are rejected.
    fn normalized_ocr_text(text: &str) -> Option<String> {
        if text.trim().is_empty() {
            return None;
        }
        if text
            .chars()
            .any(|ch| ch.is_control() || ch == '\u{FFFD}')
        {
            return None;
        }
        Some(text.to_string())
    }

    /// Apply origin shifts with checked i64 arithmetic; a malformed word whose
    /// shifted rect leaves i32 is dropped rather than overflowing in place.
    fn shift_ocr_word_rects(words: &mut Vec<OcrWord>, shift_x: i64, shift_y: i64) {
        words.retain_mut(|word| {
            let Some(x) = i64::from(word.rect.x).checked_add(shift_x).and_then(|v| i32::try_from(v).ok()) else {
                return false;
            };
            let Some(y) = i64::from(word.rect.y).checked_add(shift_y).and_then(|v| i32::try_from(v).ok()) else {
                return false;
            };
            if x.checked_add(word.rect.width).is_none() || y.checked_add(word.rect.height).is_none() {
                return false;
            }
            word.rect.x = x;
            word.rect.y = y;
            true
        });
    }

    fn crop_frame_pixels(frame: &FramePixels, roi: crate::protocol::Rect) -> Option<FramePixels> {
        let Some(frame_bytes) = checked_ocr_bgra_bytes(frame.width, frame.height) else {
            return None;
        };
        if frame.bgra.len() < frame_bytes {
            return None;
        }
        // i64: the union of an arbitrary ROI and the frame must never overflow
        // in i32. Negative origins clip to zero exactly as before.
        let left = i64::from(roi.x).max(0);
        let top = i64::from(roi.y).max(0);
        let right = (i64::from(roi.x) + i64::from(roi.width)).clamp(0, i64::from(frame.width));
        let bottom = (i64::from(roi.y) + i64::from(roi.height)).clamp(0, i64::from(frame.height));
        if right <= left || bottom <= top {
            return None;
        }
        let width = (right - left) as u32;
        let height = (bottom - top) as u32;
        let Some(out_bytes) = checked_ocr_bgra_bytes(width, height) else {
            return None;
        };
        let x0 = left as usize;
        let y0 = top as usize;
        let stride = width as usize * 4;
        let mut pixels = vec![0u8; out_bytes];
        for row in 0..height as usize {
            let src = ((y0 + row) * frame.width as usize + x0) * 4;
            let dst = row * stride;
            pixels[dst..dst + stride].copy_from_slice(&frame.bgra[src..src + stride]);
        }
        Some(FramePixels {
            width,
            height,
            bgra: Arc::new(pixels),
        })
    }

    fn rect_intersects(a: crate::protocol::Rect, b: crate::protocol::Rect) -> bool {
        a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
    }

    fn filter_uia_node_roi(node: &UiaNode, roi: crate::protocol::Rect) -> Option<UiaNode> {
        let children = node
            .children
            .iter()
            .filter_map(|child| filter_uia_node_roi(child, roi))
            .collect::<Vec<_>>();
        if !rect_intersects(node.rect, roi) && children.is_empty() {
            return None;
        }
        Some(UiaNode {
            children,
            ..node.clone()
        })
    }

    fn filter_uia_roi(nodes: &[UiaNode], roi: crate::protocol::Rect) -> Vec<UiaNode> {
        nodes
            .iter()
            .filter_map(|node| filter_uia_node_roi(node, roi))
            .collect()
    }

    type UiaRoiCacheKey = (i32, i32, i32, i32, isize, usize, usize);
    type UiaRoiCache = Mutex<HashMap<UiaRoiCacheKey, (std::time::Instant, Vec<UiaNode>)>>;

    #[derive(Clone, PartialEq, Eq)]
    struct UiaDiffKey {
        roi: Option<(i32, i32, i32, i32)>,
        depth: usize,
        max_nodes: usize,
    }

    pub struct SenseHandle {
        shared: Arc<CaptureShared>,
        uia_roi_cache: Arc<UiaRoiCache>,
        uia_diff_state: Mutex<Option<(UiaDiffKey, Vec<UiaNode>)>>,
        window_monitor: crate::window_monitor::WindowInputMonitor,
        hotkey_events: Arc<Mutex<Vec<HotkeyEvent>>>,
        hotkey_stop: Arc<AtomicBool>,
        hotkey_thread_id: Arc<AtomicU32>,
        hotkey_join: Mutex<Option<JoinHandle<()>>>,
        follow_stop: Arc<AtomicBool>,
        follow_join: Mutex<Option<JoinHandle<()>>>,
        ocr_stop: Arc<AtomicBool>,
        ocr_join: Mutex<Option<JoinHandle<()>>>,
    }

    /// Global handle to the live capture shared state (issue #83 theme push):
    /// lets the overlay thread sample ambient pixels under L1 components without
    /// routing through the IPC-owned SenseHandle.
    static CAPTURE_SHARED_GLOBAL: std::sync::OnceLock<Arc<CaptureShared>> =
        std::sync::OnceLock::new();

    pub fn global_capture_shared() -> Option<Arc<CaptureShared>> {
        CAPTURE_SHARED_GLOBAL.get().cloned()
    }

    impl SenseHandle {
        pub fn start() -> Result<Self, String> {
            let shared = Arc::new(CaptureShared {
                meta: Mutex::new(None),
                pixels: ArcSwapOption::from(None),
                ocr_hot: ArcSwap::from_pointee(OcrHot::default()),
                ocr_wanted: AtomicBool::new(false),
                ocr_requested_roi: Mutex::new(None),
                ocr_wake: std::sync::Condvar::new(),
                ocr_wake_lock: Mutex::new(()),
                frame_seq: AtomicU64::new(0),
                last_observe_ms: AtomicU64::new(0),
                monitor_rect: Mutex::new(None),
                monitor_handle: std::sync::atomic::AtomicIsize::new(0),
            });
            let _ = CAPTURE_SHARED_GLOBAL.set(shared.clone());
            start_capture(shared.clone())?;
            // Follow the foreground window across monitors (issue #75): when the
            // observed app moves to a different display, restart the WGC session
            // there so sense/伴读 keeps working on secondary screens.
            let follow_shared = shared.clone();
            let follow_stop = Arc::new(AtomicBool::new(false));
            let follow_stop_thread = follow_stop.clone();
            let follow_join = std::thread::Builder::new()
                .name("sense-monitor-follow".into())
                .spawn(move || monitor_follow_loop(follow_shared, follow_stop_thread))
                .map_err(|err| format!("monitor follow thread spawn failed: {err}"))?;
            // Background OCR worker (issue #93): recognize on the latest hot snapshot and
            // publish words into an ArcSwap so observe never blocks on WinRT OCR.
            let ocr_stop = Arc::new(AtomicBool::new(false));
            let ocr_stop_thread = ocr_stop.clone();
            let ocr_shared = shared.clone();
            let ocr_join = std::thread::Builder::new()
                .name("sense-ocr".into())
                .spawn(move || ocr_worker_loop(ocr_shared, ocr_stop_thread))
                .map_err(|err| format!("OCR worker thread spawn failed: {err}"))?;
            let hotkey_events = Arc::new(Mutex::new(Vec::new()));
            let hotkey_stop = Arc::new(AtomicBool::new(false));
            let hotkey_thread_id = Arc::new(AtomicU32::new(0));
            let hotkey_join = match start_hotkeys(
                hotkey_events.clone(),
                hotkey_stop.clone(),
                hotkey_thread_id.clone(),
            ) {
                Ok(join) => join,
                Err(err) => {
                    follow_stop.store(true, Ordering::SeqCst);
                    ocr_stop.store(true, Ordering::SeqCst);
                    return Err(err);
                }
            };
            Ok(Self {
                shared,
                uia_roi_cache: Arc::new(Mutex::new(HashMap::new())),
                uia_diff_state: Mutex::new(None),
                window_monitor: crate::window_monitor::WindowInputMonitor::start(),
                hotkey_events,
                hotkey_stop,
                hotkey_thread_id,
                hotkey_join: Mutex::new(Some(hotkey_join)),
                follow_stop,
                follow_join: Mutex::new(Some(follow_join)),
                ocr_stop,
                ocr_join: Mutex::new(Some(ocr_join)),
            })
        }

        pub fn observe(&self, request: &ObserveRequest) -> Result<ObserveResult, String> {
            // Round86 demand lease: only scene-level observe demand (UIA/OCR) arms
            // the 300ms active lease. Metadata-only reflex long-polls (the runtime's
            // default 40ms loop) must not pin the WGC 10Hz path forever while idle
            // (Refs #374: ~0.30 CPU-s/s steady-state idle instead of ~1Hz coalescing).
            // Visual-sample requests stay excluded: the 200ms pointer heartbeat can
            // keep them non-empty even while the pointer is motionless.
            if observe_demands_scene(request) {
                self.shared.last_observe_ms.store(now_ms(), Ordering::Relaxed);
            }
            let mut result = empty_observe(now_ms());
            // Drain only what the background monitor observed since the previous
            // observe; the target is re-armed against the current foreground below.
            result.external_window_activity = self.window_monitor.drain();
            if request.include_capture_meta {
                result.capture = self
                    .shared
                    .meta
                    .lock()
                    .map_err(|_| "capture metadata mutex poisoned".to_string())?
                    .clone();
            }
            if request.include_ocr {
                // OCR lives off the observe hot path (issue #93): kick the background
                // worker immediately (event-driven wake, issue #127) and read the ArcSwap
                // hot snapshot without blocking on WinRT.
                self.shared.request_ocr(request.roi);
                let hot = self.shared.ocr_hot.load();
                // A cropped snapshot only answers requests whose ROI it covers; a
                // full-frame snapshot answers every ROI (issue #127).
                let mut words = if ocr_hot_covers_request(&hot, request.roi) {
                    hot.words.clone()
                } else {
                    Vec::new()
                };
                if let Some(roi) = request.roi {
                    words.retain(|word| rect_intersects(word.rect, roi));
                }
                result.ocr_words = words;
            }
            if request.include_uia {
                result.uia = if let Some(roi) = request.roi {
                    if request.uia_depth == 0 {
                        // Depth-zero ROI probes are the reflex path. Cache them for a very
                        // short freshness window keyed by the hit window and coarse ROI position;
                        // the first gaze-dwell warm pays the cross-process COM cost off the
                        // trigger path, while trigger-time repeats are memory-only. Entries
                        // stay fresh across the connector's roughly 400ms warm refresh cadence.
                        let center_x = roi.x + roi.width / 2;
                        let center_y = roi.y + roi.height / 2;
                        let hwnd = unsafe {
                            WindowFromPoint(POINT {
                                x: center_x,
                                y: center_y,
                            })
                        };
                        let key = (
                            roi.x.div_euclid(64),
                            roi.y.div_euclid(64),
                            roi.width.div_euclid(64),
                            roi.height.div_euclid(64),
                            if hwnd.0.is_null() { 0 } else { hwnd.0 as isize },
                            request.uia_depth,
                            request.max_uia_nodes,
                        );
                        let cached = self.uia_roi_cache.lock().ok().and_then(|cache| {
                            cache.get(&key).and_then(|(ts, nodes)| {
                                (ts.elapsed() < Duration::from_millis(750)).then(|| nodes.clone())
                            })
                        });
                        if let Some(nodes) = cached {
                            nodes
                        } else {
                            let nodes =
                                collect_uia_roi(request.uia_depth, request.max_uia_nodes, roi)
                                    .unwrap_or_default();
                            if let Ok(mut cache) = self.uia_roi_cache.lock() {
                                cache.retain(|_, (ts, _)| ts.elapsed() < Duration::from_secs(2));
                                cache.insert(key, (std::time::Instant::now(), nodes.clone()));
                            }
                            nodes
                        }
                    } else {
                        collect_uia_roi(request.uia_depth, request.max_uia_nodes, roi)
                            .unwrap_or_else(|_| {
                                filter_uia_roi(
                                    &collect_uia(request.uia_depth, request.max_uia_nodes)
                                        .unwrap_or_default(),
                                    roi,
                                )
                            })
                    }
                } else {
                    collect_uia(request.uia_depth, request.max_uia_nodes)?
                };
            }
            if request.show_diff && request.include_uia {
                let key = UiaDiffKey {
                    roi: request.roi.map(|r| (r.x, r.y, r.width, r.height)),
                    depth: request.uia_depth,
                    max_nodes: request.max_uia_nodes,
                };
                let current = result.uia.clone();
                let previous = self.uia_diff_state.lock().ok().and_then(|state| {
                    state.as_ref().and_then(|(prev_key, nodes)| {
                        (*prev_key == key).then(|| nodes.clone())
                    })
                });
                apply_show_diff(
                    &mut result,
                    previous.as_deref(),
                    &current,
                    request.max_diff_notifications,
                );
                if let Ok(mut state) = self.uia_diff_state.lock() {
                    *state = Some((key, current));
                }
            }
            if !request.visual_samples.is_empty() {
                if let Some(samples) = self.with_latest_frame(|frame| {
                    request
                        .visual_samples
                        .iter()
                        .filter_map(|sample| {
                            let frame_rect = virtual_to_frame(&self.shared, sample.rect)?;
                            sample_visual_region_bgra(
                                frame.width,
                                frame.height,
                                frame.bgra.as_slice(),
                                crate::protocol::VisualSampleRequest {
                                    rect: frame_rect,
                                    margin_px: sample.margin_px,
                                },
                            )
                        })
                        .collect::<Vec<_>>()
                })? {
                    result.visual_samples = samples;
                }
            }
            result.hotkey_events = self
                .hotkey_events
                .lock()
                .map_err(|_| "hotkey event mutex poisoned".to_string())?
                .drain(..)
                .collect();
            // Text selection probe (issue #75): cached snapshot only — the
            // cross-process UIA query runs on the dedicated worker thread, so this
            // read is mutex-cheap and never blocks the realtime observe path.
            let selection = crate::selection::text_selection_async();
            if let Some(text) = selection.text {
                result.text_selection = Some(crate::protocol::TextSelectionInfo {
                    text,
                    rects: selection.rects,
                    ts_ms: selection.ts_ms,
                });
            }
            // Issue #114 Phase 2: start a fresh 30s WindowInputMonitor window for
            // the current foreground target after this observe was served.
            self.window_monitor.arm_foreground();
            Ok(result)
        }

        pub fn latest_frame(&self) -> Result<Option<FramePixels>, String> {
            Ok(self.shared.pixels.load_full().map(|frame| (*frame).clone()))
        }

        /// Read access to the latest frame (issue #108): loads the ArcSwap hot snapshot
        /// without taking a mutex. Readers copy out only the pixels they need so the
        /// capture callback's dirty-row `Arc::make_mut` stays in place.
        pub fn with_latest_frame<R>(
            &self,
            f: impl FnOnce(&FramePixels) -> R,
        ) -> Result<Option<R>, String> {
            let guard = self.shared.pixels.load();
            Ok(guard.as_ref().map(|frame| f(frame.as_ref())))
        }

        pub fn latest_capture_meta(&self) -> Result<Option<CaptureFrameMeta>, String> {
            self.shared
                .meta
                .lock()
                .map_err(|_| "capture metadata mutex poisoned".to_string())
                .map(|meta| meta.clone())
        }

        pub fn has_pending_hotkeys(&self) -> bool {
            self.hotkey_events
                .lock()
                .map(|events| !events.is_empty())
                .unwrap_or(false)
        }

        pub fn latest_roi_frame(
            &self,
            roi: crate::protocol::Rect,
        ) -> Result<Option<(FramePixels, i32, i32)>, String> {
            // Virtual-desktop ROI -> captured monitor frame space (issue #75).
            let Some(frame_roi) = virtual_to_frame(&self.shared, roi) else {
                return Ok(None);
            };
            let Some(cropped) =
                self.with_latest_frame(|frame| crop_frame_pixels(frame, frame_roi))?
            else {
                return Ok(None);
            };
            Ok(cropped.map(|cropped| (cropped, roi.x, roi.y)))
        }

        /// Let the IPC act path arm the monitor for a non-foreground action target
        /// without editing the sense module's observe loop. p2-native-act may call
        /// `self.sense.note_target_hwnd(hwnd)` after a commit if desired.
        pub fn note_target_hwnd(&self, hwnd: isize) {
            self.window_monitor.arm_hwnd(hwnd);
        }

        pub fn shutdown(&self) {
            self.window_monitor.shutdown();
            // Stop the monitor-follow and OCR workers first (issue #93): they must not
            // restart or re-target the WGC capture after shutdown stopped it.
            self.follow_stop.store(true, Ordering::SeqCst);
            if let Ok(mut join) = self.follow_join.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
            self.ocr_stop.store(true, Ordering::SeqCst);
            if let Ok(mut join) = self.ocr_join.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
            if let Ok(mut slot) = capture_control_slot().lock() {
                if let Some(guard) = slot.take() {
                    if let Ok(guard) = guard.downcast::<CaptureControlGuard>() {
                        (guard.stop)();
                    }
                }
            }
            self.hotkey_stop.store(true, Ordering::SeqCst);
            let tid = self.hotkey_thread_id.load(Ordering::SeqCst);
            if tid != 0 {
                unsafe {
                    let _ =
                        PostThreadMessageW(tid, WM_QUIT, Default::default(), Default::default());
                }
            }
            if let Ok(mut join) = self.hotkey_join.lock() {
                if let Some(join) = join.take() {
                    let _ = join.join();
                }
            }
        }
    }

    impl Drop for SenseHandle {
        fn drop(&mut self) {
            self.hotkey_stop.store(true, Ordering::SeqCst);
            self.follow_stop.store(true, Ordering::SeqCst);
            self.ocr_stop.store(true, Ordering::SeqCst);
        }
    }

    /// Type-erased capture control holder: keeps the WGC capture thread stoppable and the
    /// handle accounted for without leaking it. Type erasure avoids coupling this slot to
    /// windows-capture's exact generic control signature.
    struct CaptureControlGuard {
        stop: Box<dyn FnOnce() + Send>,
    }

    fn capture_control_slot() -> &'static Mutex<Option<Box<dyn std::any::Any + Send>>> {
        static SLOT: std::sync::OnceLock<Mutex<Option<Box<dyn std::any::Any + Send>>>> =
            std::sync::OnceLock::new();
        SLOT.get_or_init(|| Mutex::new(None))
    }

    /// Pick the WGC target monitor: the display holding the foreground window
    /// (the observed app), falling back to the primary monitor (issue #75).
    fn pick_capture_monitor() -> Result<Monitor, String> {
        use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        let hwnd = unsafe { GetForegroundWindow() };
        if !hwnd.0.is_null() {
            let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
            if !hmon.0.is_null() {
                return Ok(Monitor::from_raw_hmonitor(hmon.0 as *mut core::ffi::c_void));
            }
        }
        Monitor::primary().map_err(|err| format!("primary monitor unavailable: {err}"))
    }

    fn monitor_virtual_rect(monitor: &Monitor) -> Option<crate::protocol::Rect> {
        use windows::Win32::Graphics::Gdi::{GetMonitorInfoW, HMONITOR, MONITORINFO};
        let mut info: MONITORINFO = unsafe { std::mem::zeroed() };
        info.cbSize = std::mem::size_of::<MONITORINFO>() as u32;
        let ok = unsafe {
            GetMonitorInfoW(HMONITOR(monitor.as_raw_hmonitor() as *mut core::ffi::c_void), &mut info)
        };
        if !ok.as_bool() {
            return None;
        }
        Some(crate::protocol::Rect {
            x: info.rcMonitor.left,
            y: info.rcMonitor.top,
            width: info.rcMonitor.right - info.rcMonitor.left,
            height: info.rcMonitor.bottom - info.rcMonitor.top,
        })
    }

    /// Re-evaluate the foreground window's monitor once a second; on change,
    /// restart capture on the new monitor (issue #75 multi-monitor follow).
    fn monitor_follow_loop(shared: Arc<CaptureShared>, stop: Arc<AtomicBool>) {
        use windows::Win32::Graphics::Gdi::{MonitorFromWindow, MONITOR_DEFAULTTONEAREST};
        use windows::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
        while !stop.load(Ordering::Acquire) {
            // Sleep in short slices so shutdown joins promptly (issue #93).
            for _ in 0..10 {
                if stop.load(Ordering::Acquire) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(100));
            }
            if stop.load(Ordering::Acquire) {
                return;
            }
            let hwnd = unsafe { GetForegroundWindow() };
            if hwnd.0.is_null() {
                continue;
            }
            let hmon = unsafe { MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST) };
            if hmon.0.is_null() {
                continue;
            }
            let current = shared.monitor_handle.load(Ordering::Relaxed);
            if current == hmon.0 as isize {
                continue;
            }
            tracing::info!("foreground moved to another monitor — restarting WGC capture");
            if stop.load(Ordering::Acquire) {
                return;
            }
            // Stop the old session before starting the new one.
            if let Ok(mut slot) = capture_control_slot().lock() {
                if let Some(guard) = slot
                    .take()
                    .and_then(|boxed| boxed.downcast::<CaptureControlGuard>().ok())
                {
                    (guard.stop)();
                }
            }
            if stop.load(Ordering::Acquire) {
                return;
            }
            if let Err(err) = start_capture(shared.clone()) {
                tracing::warn!("multi-monitor capture restart failed: {err}");
            }
        }
    }

    /// Which OCR requests a hot snapshot may answer (issue #127). Full-frame results
    /// answer everything; ROI-cropped results answer only requests fully inside the crop.
    fn ocr_hot_covers_request(
        hot: &OcrHot,
        requested: Option<crate::protocol::Rect>,
    ) -> bool {
        match (hot.roi, requested) {
            (None, _) => true,
            (Some(_), None) => false,
            (Some(crop), Some(req)) => {
                let req_right = req.x as i64 + req.width as i64;
                let req_bottom = req.y as i64 + req.height as i64;
                let crop_right = crop.x as i64 + crop.width as i64;
                let crop_bottom = crop.y as i64 + crop.height as i64;
                req.x as i64 >= crop.x as i64
                    && req.y as i64 >= crop.y as i64
                    && req_right <= crop_right
                    && req_bottom <= crop_bottom
            }
        }
    }

    fn full_frame_pixels(frame: &FramePixels) -> FramePixels {
        FramePixels {
            width: frame.width,
            height: frame.height,
            bgra: Arc::new(frame.bgra.as_slice().to_vec()),
        }
    }

    /// Background OCR worker (issue #93): recognizes the latest captured frame and
    /// publishes words into an ArcSwap hot snapshot. observe() only kicks the worker and
    /// reads the snapshot, so the realtime pipe never blocks on WinRT OCR. The worker
    /// wakes on a Condvar instead of polling (issue #127), keeping first-request OCR
    /// latency to the OCR compute time plus the fallback timeout.
    fn ocr_worker_loop(shared: Arc<CaptureShared>, stop: Arc<AtomicBool>) {
        let mut recognized_seq = 0u64;
        let mut recognized_roi: Option<crate::protocol::Rect> = None;
        while !stop.load(Ordering::Acquire) {
            if !shared.ocr_wanted.swap(false, Ordering::AcqRel) {
                let guard = match shared.ocr_wake_lock.lock() {
                    Ok(guard) => guard,
                    Err(poisoned) => poisoned.into_inner(),
                };
                if !shared.ocr_wanted.load(Ordering::Acquire) && !stop.load(Ordering::Acquire) {
                    let _ = shared
                        .ocr_wake
                        .wait_timeout(guard, Duration::from_millis(250));
                }
                if stop.load(Ordering::Acquire) {
                    return;
                }
                if !shared.ocr_wanted.swap(false, Ordering::AcqRel) {
                    continue;
                }
            }
            let requested_roi = shared
                .ocr_requested_roi
                .lock()
                .ok()
                .and_then(|roi| *roi);
            let seq = shared.frame_seq.load(Ordering::Relaxed);
            if seq == 0 || (seq == recognized_seq && requested_roi == recognized_roi) {
                continue;
            }
            let Some(frame) = shared.pixels.load_full() else {
                continue;
            };
            let origin = shared
                .monitor_rect
                .lock()
                .ok()
                .and_then(|rect| *rect)
                .map(|rect| (rect.x, rect.y))
                .unwrap_or((0, 0));
            // ROI priority (issue #127): when the requested region is a meaningful
            // fraction of the captured frame, OCR just the crop (far cheaper and more
            // relevant than a full-frame pass); otherwise stay full-frame.
            let crop = requested_roi
                .and_then(|roi| {
                    let frame_roi = virtual_to_frame(&shared, roi)?;
                    let area = frame_roi.width as i64 * frame_roi.height as i64;
                    let frame_area = frame.width as i64 * frame.height as i64;
                    (area >= 64 * 64 && area * 10 <= frame_area * 9).then_some((roi, frame_roi))
                });
            let (pixels, crop_origin, hot_roi) = match crop {
                Some((roi, frame_roi)) => match crop_frame_pixels(&frame, frame_roi) {
                    Some(cropped) => (cropped, (frame_roi.x, frame_roi.y), Some(roi)),
                    None => (full_frame_pixels(&frame), (0, 0), None),
                },
                None => (full_frame_pixels(&frame), (0, 0), None),
            };
            // Copy once and release the hot snapshot before the (100–300ms) OCR call so
            // the capture callback's dirty-row patching is not forced into per-frame COW.
            drop(frame);
            let mut words = match recognize_ocr(&pixels) {
                Ok(words) => words,
                Err(err) => {
                    tracing::warn!(error = %err, "background OCR degraded — publishing empty words");
                    Vec::new()
                }
            };
            let shift_x = i64::from(origin.0) + i64::from(crop_origin.0);
            let shift_y = i64::from(origin.1) + i64::from(crop_origin.1);
            shift_ocr_word_rects(&mut words, shift_x, shift_y);
            recognized_seq = seq;
            recognized_roi = hot_roi;
            shared.ocr_hot.store(Arc::new(OcrHot {
                frame_seq: seq,
                computed_at_ms: now_ms(),
                words,
                roi: hot_roi,
            }));
            // Wake any observe long-poll waiting on events so fresh OCR words are picked
            // up without waiting for the next fixed poll boundary (issue #127).
            crate::ipc::notify_observe_event();
        }
    }

    /// Map a virtual-desktop rect into the captured monitor's frame space.
    /// Out-of-bounds returns None — explicit MonitorMismatch, never a silent
    /// wrong-monitor sample (issue #75).
    fn virtual_to_frame(
        shared: &CaptureShared,
        roi: crate::protocol::Rect,
    ) -> Option<crate::protocol::Rect> {
        let mrect = shared.monitor_rect.lock().ok().and_then(|g| *g)?;
        // i64 arithmetic: a malformed/extreme ROI must not overflow while it is
        // clipped to the captured monitor (the old i32 math could panic).
        let x1 = (i64::from(roi.x) - i64::from(mrect.x)).max(0);
        let y1 = (i64::from(roi.y) - i64::from(mrect.y)).max(0);
        let x2 = (i64::from(roi.x) + i64::from(roi.width) - i64::from(mrect.x))
            .min(i64::from(mrect.width));
        let y2 = (i64::from(roi.y) + i64::from(roi.height) - i64::from(mrect.y))
            .min(i64::from(mrect.height));
        if x2 <= x1 || y2 <= y1 {
            return None;
        }
        Some(crate::protocol::Rect {
            x: x1 as i32,
            y: y1 as i32,
            width: (x2 - x1) as i32,
            height: (y2 - y1) as i32,
        })
    }

    fn start_capture(shared: Arc<CaptureShared>) -> Result<(), String> {
        let monitor = pick_capture_monitor()?;
        let width = monitor
            .width()
            .map_err(|err| format!("monitor width unavailable: {err}"))?;
        let height = monitor
            .height()
            .map_err(|err| format!("monitor height unavailable: {err}"))?;
        let settings = Settings::new(
            monitor,
            CursorCaptureSettings::WithoutCursor,
            DrawBorderSettings::WithoutBorder,
            SecondaryWindowSettings::Include,
            MinimumUpdateIntervalSettings::Default,
            DirtyRegionSettings::ReportOnly,
            ColorFormat::Bgra8,
            shared.clone(),
        );
        if let Ok(mut slot) = shared.monitor_rect.lock() {
            *slot = monitor_virtual_rect(&monitor);
        }
        shared
            .monitor_handle
            .store(monitor.as_raw_hmonitor() as isize, Ordering::Relaxed);
        let control = CaptureHandler::start_free_threaded(settings).map_err(|err| {
            format!("Windows Graphics Capture failed to start ({width}x{height}): {err}")
        })?;
        // Keep the capture control reachable instead of leaking the thread handle with
        // mem::forget: the capture thread is stoppable and its handle remains accounted
        // for the whole daemon lifetime.
        match capture_control_slot().lock() {
            Ok(mut slot) => {
                // The control itself moves into the stop action: shutdown consumes it and
                // stops the capture thread for real (issue #65 P1 — no zombie capture).
                *slot = Some(Box::new(CaptureControlGuard {
                    stop: Box::new(move || {
                        if let Err(err) = control.stop() {
                            tracing::warn!(error = ?err, "WGC capture control stop failed");
                        }
                    }),
                }));
            }
            Err(_) => return Err("capture control slot poisoned".into()),
        }
        Ok(())
    }

    /// Strip only the hidden global-hotkey helper window's system-chrome
    /// style bits. The window class and message loop are untouched; a
    /// framechanged SetWindowPos makes the non-client frame cache agree with
    /// the new styles. Returns (hwnd, style-after, exstyle-after).
    unsafe fn strip_global_hotkey_helper_chrome() -> Option<(isize, u32, u32)> {
        use windows::core::BOOL;
        use windows::Win32::Foundation::{HWND, LPARAM};
        use windows::Win32::System::Threading::GetCurrentProcessId;
        use windows::Win32::UI::WindowsAndMessaging::{
            EnumWindows, GWL_EXSTYLE, GWL_STYLE, GetClassNameW, GetWindowLongPtrW,
            GetWindowThreadProcessId, SetWindowLongPtrW, SetWindowPos, SWP_FRAMECHANGED,
            SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE, SWP_NOZORDER, WS_BORDER, WS_CAPTION,
            WS_DLGFRAME, WS_EX_WINDOWEDGE,
        };
        static FOUND: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

        unsafe extern "system" fn find_helper(hwnd: HWND, _lparam: LPARAM) -> BOOL {
            let mut class = [0_u16; 64];
            let n = GetClassNameW(hwnd, &mut class).max(0) as usize;
            if n == 0 || String::from_utf16_lossy(&class[..n]) != "global_hotkey_app" {
                return BOOL(1);
            }
            let mut pid = 0_u32;
            let _ = GetWindowThreadProcessId(hwnd, Some(&mut pid));
            if pid != GetCurrentProcessId() { return BOOL(1); }
            FOUND.store(hwnd.0 as isize, Ordering::SeqCst);
            BOOL(0)
        }

        FOUND.store(0, Ordering::SeqCst);
        let _ = EnumWindows(Some(find_helper), LPARAM(0));
        let raw = FOUND.swap(0, Ordering::SeqCst);
        if raw == 0 { return None; }
        let hwnd = HWND(raw as *mut core::ffi::c_void);
        let style = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let ex_style = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        let chrome = WS_BORDER.0 | WS_DLGFRAME.0 | WS_CAPTION.0;
        let style_after = style & !chrome;
        let ex_style_after = ex_style & !WS_EX_WINDOWEDGE.0;
        if style_after != style {
            SetWindowLongPtrW(hwnd, GWL_STYLE, style_after as isize);
        }
        if ex_style_after != ex_style {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, ex_style_after as isize);
        }
        let changed = SetWindowPos(
            hwnd, None, 0, 0, 0, 0,
            SWP_FRAMECHANGED | SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE,
        );
        let changed_ok = changed.is_ok();
        if let Err(error) = changed {
            tracing::warn!(error = %error, hwnd = raw, "global_hotkey_app framechanged SetWindowPos failed");
        }
        let style_now = GetWindowLongPtrW(hwnd, GWL_STYLE) as u32;
        let ex_now = GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32;
        if std::env::var_os("NEWTYPE_TSF_DIAG").is_some() {
            eprintln!(
                "HOTKEYSTYLE hwnd={raw} style_before=0x{style:x} ex_before=0x{ex_style:x} style_after=0x{style_now:x} ex_after=0x{ex_now:x} framechanged={}",
                changed_ok
            );
        }
        if style_now & chrome != 0 || ex_now & WS_EX_WINDOWEDGE.0 != 0 {
            tracing::warn!(class = "global_hotkey_app", hwnd = raw, style_after = style_now, exstyle_after = ex_now, "hotkey helper chrome bits remain");
        }
        Some((raw, style_now, ex_now))
    }

    #[cfg(test)]
    fn strip_global_hotkey_style_bits(style: u32, ex_style: u32) -> (u32, u32) {
        let chrome = windows::Win32::UI::WindowsAndMessaging::WS_BORDER.0
            | windows::Win32::UI::WindowsAndMessaging::WS_DLGFRAME.0
            | windows::Win32::UI::WindowsAndMessaging::WS_CAPTION.0;
        (style & !chrome, ex_style & !windows::Win32::UI::WindowsAndMessaging::WS_EX_WINDOWEDGE.0)
    }

    #[test]
    fn global_hotkey_helper_chrome_mask_strips_only_border_bits() {
        let (style, ex_style) = strip_global_hotkey_style_bits(
            0x04C0_0000 | 0x1000_0000 | 0x0000_0004,
            0x0808_01A0 | 0x0000_0004,
        );
        assert_eq!(style, 0x0400_0000 | 0x1000_0000 | 0x0000_0004);
        assert_eq!(ex_style, 0x0808_00A0 | 0x0000_0004);
    }

    fn start_hotkeys(
        events: Arc<Mutex<Vec<HotkeyEvent>>>,
        stop: Arc<AtomicBool>,
        thread_id_out: Arc<AtomicU32>,
    ) -> Result<JoinHandle<()>, String> {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let join = std::thread::Builder::new()
            .name("sense-hotkeys".into())
            .spawn(move || {
            let manager = match GlobalHotKeyManager::new() {
                Ok(manager) => manager,
                Err(err) => {
                    let _ = ready_tx.send(Err(format!("global-hotkey manager failed: {err}")));
                    return;
                }
            };
            match unsafe { strip_global_hotkey_helper_chrome() } {
                Some((hwnd, style_after, ex_style_after)) => tracing::info!(
                    hwnd, style_after, ex_style_after,
                    "stripped hidden global_hotkey_app system chrome; message window kept"
                ),
                None => tracing::warn!("global_hotkey_app helper HWND not found after manager creation"),
            }
            // No hard-coded global hotkey grabs: Alt+Space conflicts with the Windows
            // window menu and PowerToys Run. Reserved hotkeys are strictly opt-in via
            // NEWTYPE_RESERVED_HOTKEY (values: "ctrl+alt+space"; more chords can be added
            // here when a real product requirement appears).
            let configured = std::env::var("NEWTYPE_RESERVED_HOTKEY")
                .map(|value| value.trim().to_ascii_lowercase())
                .unwrap_or_default();
            let mut labels = HashMap::new();
            if configured.is_empty() || configured == "none" {
                tracing::info!("no reserved hotkey configured (NEWTYPE_RESERVED_HOTKEY unset); hotkey sensing inactive");
            } else {
                let fallback_trigger =
                    HotKey::new(Some(Modifiers::ALT | Modifiers::CONTROL), Code::Space);
                if configured == "ctrl+alt+space" {
                    match manager.register(fallback_trigger) {
                        Ok(()) => {
                            labels.insert(fallback_trigger.id(), "Ctrl+Alt+Space");
                        }
                        Err(err) => {
                            tracing::warn!(error = %err, "reserved Ctrl+Alt+Space registration failed")
                        }
                    }
                } else {
                    tracing::warn!(value = %configured, "unsupported NEWTYPE_RESERVED_HOTKEY chord; ignoring");
                }
                if labels.is_empty() {
                    tracing::warn!("no reserved hotkey could be registered; continuing with hotkey sensing degraded");
                }
            }
            GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
                let key = labels.get(&event.id).copied().unwrap_or("unknown").to_string();
                let pressed = event.state == HotKeyState::Pressed;
                if std::env::var_os("NEWTYPE_TSF_DIAG").is_some() {
                    eprintln!("HOTKEYDIAG id={} key={} pressed={}", event.id, key, pressed);
                }
                if let Ok(mut queue) = events.lock() {
                    queue.push(HotkeyEvent {
                        key,
                        pressed,
                        ts_ms: now_ms(),
                    });
                }
                crate::ipc::notify_observe_event();
            }));

            thread_id_out.store(
                unsafe { windows::Win32::System::Threading::GetCurrentThreadId() },
                Ordering::SeqCst,
            );
            let _ = ready_tx.send(Ok(()));
            // Blocking message wait (issue #75): PeekMessage+sleep(4ms) burned 250 CPU
            // wakeups per second forever even with zero hotkeys registered. GetMessageW
            // sleeps the thread until a real hotkey message — or shutdown's WM_QUIT —
            // arrives, so idle power cost is exactly zero.
            let mut message = MSG::default();
            loop {
                let ret = unsafe { windows::Win32::UI::WindowsAndMessaging::GetMessageW(&mut message, None, 0, 0) };
                if ret.0 <= 0 {
                    break;
                }
                unsafe {
                    let _ = TranslateMessage(&message);
                    DispatchMessageW(&message);
                }
                if stop.load(Ordering::SeqCst) {
                    break;
                }
            }
            thread_id_out.store(0, Ordering::SeqCst);
        })
        .map_err(|err| format!("hotkey thread spawn failed: {err}"))?;
        match ready_rx.recv_timeout(Duration::from_secs(3)) {
            Ok(Ok(())) => Ok(join),
            Ok(Err(err)) => {
                let _ = join.join();
                Err(err)
            }
            Err(_) => Err("timed out waiting for reserved hotkey registration".into()),
        }
    }

    thread_local! {
        // UIA COM objects are thread-affine. Keep one per worker thread so repeated ROI probes
        // avoid setup cost; cross-process element retrieval can still dominate slow targets.
        static UIA_INSTANCE: RefCell<Option<UIAutomation>> = const { RefCell::new(None) };
    }

    fn with_ui_automation<T>(
        f: impl FnOnce(&UIAutomation) -> Result<T, String>,
    ) -> Result<T, String> {
        UIA_INSTANCE.with(|cell| {
            if cell.borrow().is_none() {
                let automation = UIAutomation::new()
                    .map_err(|err| format!("UIA initialization failed: {err}"))?;
                *cell.borrow_mut() = Some(automation);
            }
            let borrow = cell.borrow();
            f(borrow.as_ref().expect("UIA instance initialized"))
        })
    }

    fn register_uia_cache_properties(
        request: &uiautomation::core::UICacheRequest,
    ) -> Result<(), String> {
        for property in [
            UIProperty::RuntimeId,
            UIProperty::Name,
            UIProperty::AutomationId,
            UIProperty::ClassName,
            UIProperty::ControlType,
            UIProperty::ProcessId,
            UIProperty::NativeWindowHandle,
            UIProperty::BoundingRectangle,
            UIProperty::IsEnabled,
            UIProperty::IsOffscreen,
            // IsPassword must ride the same cross-process batch: without registration the
            // cached getter silently degrades to a live property read or returns false,
            // leaving the password-protection scrub effectively dead in the ROI main path
            // (issue #65 P0).
            UIProperty::IsPassword,
        ] {
            request
                .add_property(property)
                .map_err(|err| format!("UIA cache property registration failed: {err}"))?;
        }
        Ok(())
    }

    fn create_uia_cache_request(
        automation: &UIAutomation,
        depth: usize,
    ) -> Result<uiautomation::core::UICacheRequest, String> {
        let request = automation
            .create_cache_request()
            .map_err(|err| format!("UIA cache request creation failed: {err}"))?;
        register_uia_cache_properties(&request)?;
        // A zero-depth ROI hit needs only one cross-process batch. Deeper explicit scans use
        // the subtree cache so child/property reads do not become one COM round trip per node.
        request
            // UIA cache scopes are a bitmask in COM. Children alone does not include the
            // root element, which would leave the ROI hit's own cached properties empty;
            // use the complete subtree for explicit deep scans and Element for the fast ROI path.
            .set_tree_scope(if depth == 0 {
                TreeScope::Element
            } else {
                TreeScope::Subtree
            })
            .map_err(|err| format!("UIA cache scope registration failed: {err}"))?;
        // Depth-zero ROI hits need only cached scalar data. Dropping live element
        // references avoids extra cross-process provider marshaling in the reflex path.
        request
            .set_element_mode(if depth == 0 {
                ElementMode::None
            } else {
                ElementMode::Full
            })
            .map_err(|err| format!("UIA cache element mode registration failed: {err}"))?;
        Ok(request)
    }

    /// Scope-parameterized cache request (issue #93/#127): batches every property read
    /// per node through UIA's cross-process cache instead of issuing one live COM round
    /// trip per field per element.
    fn create_scope_cache_request(
        automation: &UIAutomation,
        scope: TreeScope,
    ) -> Result<uiautomation::core::UICacheRequest, String> {
        let request = automation
            .create_cache_request()
            .map_err(|err| format!("UIA cache request creation failed: {err}"))?;
        register_uia_cache_properties(&request)?;
        request
            .set_tree_scope(scope)
            .map_err(|err| format!("UIA cache scope registration failed: {err}"))?;
        request
            .set_element_mode(ElementMode::Full)
            .map_err(|err| format!("UIA cache element mode registration failed: {err}"))?;
        Ok(request)
    }

    /// ROI-first UIA collection. Instead of walking the desktop tree and filtering
    /// afterwards, resolve the deepest element at the ROI center and walk only its local subtree.
    fn is_own_overlay_node(node: &UiaNode) -> bool {
        node.class_name == "newtype.layer1.overlay"
    }

    fn collect_uia_roi(
        depth: usize,
        max_nodes: usize,
        roi: crate::protocol::Rect,
    ) -> Result<Vec<UiaNode>, String> {
        with_ui_automation(|automation| {
            let center_x = roi.x + roi.width / 2;
            let center_y = roi.y + roi.height / 2;
            let cache_request = create_uia_cache_request(automation, depth)?;
            // `IUIAutomation::ElementFromPoint` performs a cross-process tree hit-test and can
            // cost hundreds of milliseconds in browser/Electron hosts. Win32 already knows the
            // owning child window at the point, so use it as a fast ROI entry and fall back to
            // native UIA hit-testing only when the hwnd has no UIA provider.
            let hwnd = unsafe {
                WindowFromPoint(POINT {
                    x: center_x,
                    y: center_y,
                })
            };
            let hit = if !hwnd.0.is_null() {
                automation
                    .element_from_handle_build_cache(
                        UiaHandle::from(hwnd.0 as isize),
                        &cache_request,
                    )
                    .or_else(|_| {
                        automation.element_from_point_build_cache(
                            UiaPoint::new(center_x, center_y),
                            &cache_request,
                        )
                    })
                    .map_err(|err| {
                        format!(
                            "UIA element at ROI center ({center_x},{center_y}) unavailable: {err}"
                        )
                    })?
            } else {
                automation
                    .element_from_point_build_cache(
                        UiaPoint::new(center_x, center_y),
                        &cache_request,
                    )
                    .map_err(|err| {
                        format!(
                            "UIA element at ROI center ({center_x},{center_y}) unavailable: {err}"
                        )
                    })?
            };
            let mut budget = max_nodes;
            let mut node = element_to_node_cached(&hit);
            if is_own_overlay_node(&node) {
                // The companion surface must never perceive itself as the user's target.
                return Ok(Vec::new());
            }
            budget = budget.saturating_sub(1);
            collect_cached_children(&hit, depth, &mut budget, &mut node);
            Ok(vec![node])
        })
    }

    fn collect_uia(depth: usize, max_nodes: usize) -> Result<Vec<UiaNode>, String> {
        with_ui_automation(|automation| {
            // Per-window batching (issue #127): the root cache pulls desktop children only,
            // then each top-level window gets its own scoped cache instead of one
            // desktop-wide subtree batch that can freeze on a huge browser/Electron tree.
            let root_request = create_scope_cache_request(automation, TreeScope::Children)?;
            let root = automation
                .get_root_element_build_cache(&root_request)
                .map_err(|err| format!("UIA root unavailable: {err}"))?;
            let mut budget = max_nodes;
            let mut root_node = element_to_node_cached(&root);
            if depth == 0 {
                // One extra level on the root yields its top-level children at depth 0,
                // matching the old walker semantics.
                collect_cached_children(&root, 1, &mut budget, &mut root_node);
                return Ok(root_node
                    .children
                    .into_iter()
                    .filter(|node| !is_own_overlay_node(node))
                    .collect());
            }
            let top_level = root.get_cached_children().unwrap_or_default();
            let window_scope = if depth == 1 {
                TreeScope::Children
            } else {
                TreeScope::Subtree
            };
            let window_request = create_scope_cache_request(automation, window_scope)?;
            let mut out = Vec::new();
            for child in top_level {
                if budget == 0 {
                    break;
                }
                budget -= 1;
                let window_node = element_to_node_cached(&child);
                if is_own_overlay_node(&window_node) {
                    continue;
                }
                let hwnd = window_node.native_window_handle;
                let mut rebuilt = None;
                if hwnd != 0 {
                    if let Ok(window_element) = automation.element_from_handle_build_cache(
                        UiaHandle::from(hwnd),
                        &window_request,
                    ) {
                        let mut node = element_to_node_cached(&window_element);
                        if !is_own_overlay_node(&node) {
                            collect_cached_children(&window_element, depth, &mut budget, &mut node);
                            rebuilt = Some(node);
                        }
                    }
                }
                out.push(rebuilt.unwrap_or(window_node));
            }
            Ok(out)
        })
    }

    fn collect_cached_children(
        element: &uiautomation::UIElement,
        depth: usize,
        budget: &mut usize,
        node: &mut UiaNode,
    ) {
        if depth == 0 || *budget == 0 {
            return;
        }
        let Ok(children) = element.get_cached_children() else {
            return;
        };
        for child in children {
            if *budget == 0 {
                break;
            }
            *budget -= 1;
            let mut child_node = element_to_node_cached(&child);
            if is_own_overlay_node(&child_node) {
                continue;
            }
            collect_cached_children(&child, depth - 1, budget, &mut child_node);
            node.children.push(child_node);
        }
    }

    /// UIA `IsPassword` marks elements whose content is a secret. Both collection paths
    /// must honor it: `hardProtected` is set for downstream policy enforcement and the
    /// element name is scrubbed because some password controls echo masked or even raw
    /// content through it.
    fn cached_is_password(element: &uiautomation::UIElement) -> bool {
        element
            .get_cached_property_value(UIProperty::IsPassword)
            .ok()
            .and_then(|variant| variant.get_value().ok())
                        .and_then(|value| match value {
                UiaVariantValue::BOOL(flag) => Some(flag),
                UiaVariantValue::I4(number) | UiaVariantValue::INT(number) => Some(number != 0),
                _ => None,
            })
            .unwrap_or(false)
    }

    fn element_to_node_cached(element: &uiautomation::UIElement) -> UiaNode {
        let rect = element
            .get_cached_bounding_rectangle()
            .unwrap_or_else(|_| uiautomation::types::Rect::new(0, 0, 0, 0));
        let hard_protected = cached_is_password(element);
        UiaNode {
            name: if hard_protected {
                String::new()
            } else {
                element.get_cached_name().unwrap_or_default()
            },
            automation_id: element.get_cached_automation_id().unwrap_or_default(),
            class_name: element.get_cached_classname().unwrap_or_default(),
            control_type: element
                .get_cached_control_type()
                .map(|value| format!("{value:?}"))
                .unwrap_or_default(),
            process_id: element
                .get_cached_process_id()
                .ok()
                .and_then(|value| u32::try_from(value).ok())
                .unwrap_or_default(),
            native_window_handle: element
                .get_cached_native_window_handle()
                .map(isize::from)
                .unwrap_or_default(),
            runtime_id: element
                .get_cached_property_value(UIProperty::RuntimeId)
                .ok()
                .and_then(|variant| variant.get_value().ok())
                .and_then(|value| match value {
                    UiaVariantValue::ArrayI4(values) => Some(values),
                    _ => None,
                })
                .unwrap_or_default(),
            rect: Rect {
                x: rect.get_left(),
                y: rect.get_top(),
                width: rect.get_width(),
                height: rect.get_height(),
            },
            enabled: element.is_cached_enabled().unwrap_or(false),
            offscreen: element.is_cached_offscreen().unwrap_or(true),
            hard_protected,
            children: Vec::new(),
        }
    }

    fn recognize_ocr(pixels: &FramePixels) -> Result<Vec<OcrWord>, String> {
        let Some(input_bytes) = checked_ocr_bgra_bytes(pixels.width, pixels.height) else {
            return Err("capture pixel buffer has invalid dimensions".into());
        };
        if pixels.bgra.len() < input_bytes {
            return Err("capture pixel buffer has invalid dimensions".into());
        }
        unsafe {
            if let Err(err) = RoInitialize(RO_INIT_MULTITHREADED) {
                if err.code() != windows::Win32::Foundation::RPC_E_CHANGED_MODE {
                    return Err(format!("WinRT initialization failed: {err}"));
                }
            }
        }
        // Pixel upload WITHOUT IMemoryBufferByteAccess (machine-level workaround):
        // the COM byte-access interface is broken on some Windows Insider builds
        // (E_NOINTERFACE observed on 10.0.26300 even for the reference object).
        // DataWriter::WriteBytes + DetachBuffer assembles the same IBuffer through
        // pure WinRT calls — no raw COM interface cast anywhere.
        let writer = windows::Storage::Streams::DataWriter::new()
            .map_err(|err| format!("OCR data writer creation failed: {err}"))?;
        writer
            .WriteBytes(&pixels.bgra[..input_bytes])
            .map_err(|err| format!("OCR pixel upload failed: {err}"))?;
        let buffer = writer
            .DetachBuffer()
            .map_err(|err| format!("OCR buffer detach failed: {err}"))?;
        let bitmap = SoftwareBitmap::CreateCopyWithAlphaFromBuffer(
            &buffer,
            BitmapPixelFormat::Bgra8,
            pixels.width as i32,
            pixels.height as i32,
            BitmapAlphaMode::Ignore,
        )
        .map_err(|err| format!("OCR SoftwareBitmap conversion failed: {err}"))?;
        // Cached engine (issue #75): TryCreateFromUserProfileLanguages re-activates the
        // WinRT pipeline on every call — recognize_ocr runs per OCR request, so the
        // engine is built once per thread and reused.
        thread_local! {
            static OCR_ENGINE: std::cell::RefCell<Option<OcrEngine>> = const { std::cell::RefCell::new(None) };
        }
        let engine = OCR_ENGINE.with(|slot| {
            let mut slot = slot.borrow_mut();
            if slot.is_none() {
                *slot = OcrEngine::TryCreateFromUserProfileLanguages().ok();
            }
            slot.clone()
        })
        .ok_or_else(|| "Windows.Media.Ocr unavailable for profile languages".to_string())?;
        let operation = engine
            .RecognizeAsync(&bitmap)
            .map_err(|err| format!("OCR RecognizeAsync failed: {err}"))?;
        let result = operation
            .join()
            .map_err(|err| format!("OCR recognition failed: {err}"))?;
        let mut words = Vec::new();
        let lines = result
            .Lines()
            .map_err(|err| format!("OCR lines unavailable: {err}"))?;
        for line in lines {
            let line_words = line
                .Words()
                .map_err(|err| format!("OCR words unavailable: {err}"))?;
            for word in line_words {
                let bounds = word
                    .BoundingRect()
                    .map_err(|err| format!("OCR bounds unavailable: {err}"))?;
                let raw_text = word
                    .Text()
                    .map_err(|err| format!("OCR text unavailable: {err}"))?
                    .to_string_lossy();
                let Some(text) = normalized_ocr_text(&raw_text) else {
                    continue;
                };
                let Some(rect) = checked_ocr_bounds(
                    bounds.X,
                    bounds.Y,
                    bounds.Width,
                    bounds.Height,
                    pixels.width,
                    pixels.height,
                ) else {
                    continue;
                };
                words.push(OcrWord { text, rect });
            }
        }
        Ok(words)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn request_ocr_sets_wanted_flag_and_coalesces() {
            let shared = CaptureShared {
                meta: Mutex::new(None),
                pixels: ArcSwapOption::from(None),
                ocr_hot: ArcSwap::from_pointee(OcrHot::default()),
                ocr_wanted: AtomicBool::new(false),
                ocr_requested_roi: Mutex::new(None),
                ocr_wake: std::sync::Condvar::new(),
                ocr_wake_lock: Mutex::new(()),
                frame_seq: AtomicU64::new(0),
                last_observe_ms: AtomicU64::new(0),
                monitor_rect: Mutex::new(None),
                monitor_handle: std::sync::atomic::AtomicIsize::new(0),
            };
            assert!(!shared.ocr_wanted.load(Ordering::Acquire));
            shared.request_ocr(None);
            assert!(shared.ocr_wanted.swap(false, Ordering::AcqRel));
            assert_eq!(*shared.ocr_requested_roi.lock().unwrap(), None);
            let roi = Rect { x: 10, y: 20, width: 30, height: 40 };
            shared.request_ocr(Some(roi));
            assert!(shared.ocr_wanted.swap(false, Ordering::AcqRel));
            assert_eq!(*shared.ocr_requested_roi.lock().unwrap(), Some(roi));
            shared.request_ocr(Some(roi));
            shared.request_ocr(Some(roi));
            assert!(shared.ocr_wanted.swap(false, Ordering::AcqRel));
            assert!(!shared.ocr_wanted.load(Ordering::Acquire));
        }

        #[test]
        fn monitor_frame_gate_classifies_heavy_updates_and_clips_dirty_rects() {
            assert!(monitor_frame_is_heavy_update(1920, 1080, &[]));
            let full = DirtyRect { x: 0, y: 0, width: 1920, height: 1080 };
            assert!(monitor_frame_is_heavy_update(1920, 1080, &[full]));
            let halves = [
                DirtyRect { x: 0, y: 0, width: 960, height: 1080 },
                DirtyRect { x: 960, y: 0, width: 960, height: 1080 },
            ];
            assert!(monitor_frame_is_heavy_update(1920, 1080, &halves));
            let exact_half = DirtyRect { x: 0, y: 0, width: 960, height: 1080 };
            assert!(monitor_frame_is_heavy_update(1920, 1080, &[exact_half]));
            let almost_half = DirtyRect { x: 0, y: 0, width: 959, height: 1080 };
            assert!(!monitor_frame_is_heavy_update(1920, 1080, &[almost_half]));
            let small = DirtyRect { x: 10, y: 20, width: 100, height: 80 };
            assert!(!monitor_frame_is_heavy_update(1920, 1080, &[small]));
            let clipped = DirtyRect { x: -100, y: -100, width: 150, height: 150 };
            assert_eq!(monitor_dirty_area(1920, 1080, &[clipped]), 2_500);
            assert!(!monitor_frame_is_heavy_update(1920, 1080, &[clipped]));
            let outside = DirtyRect { x: 3000, y: 3000, width: 100, height: 100 };
            assert_eq!(monitor_dirty_area(1920, 1080, &[outside]), 0);
            assert!(!monitor_frame_is_heavy_update(1920, 1080, &[outside]));
            assert!(!monitor_frame_is_heavy_update(0, 1080, &[]));
            assert!(!monitor_frame_is_heavy_update(1920, 0, &[]));
        }

        #[test]
        fn monitor_heavy_gate_coalesces_60hz_full_frame_callbacks_to_ten_hz() {
            assert!(monitor_heavy_frame_due(1_000, None));
            assert!(!monitor_heavy_frame_due(1_000, Some(1_000)));
            assert!(!monitor_heavy_frame_due(1_099, Some(1_000)));
            assert!(monitor_heavy_frame_due(1_100, Some(1_000)));
            // A backwards sample clock must not open the gate.
            assert!(!monitor_heavy_frame_due(900, Some(1_000)));
            let mut last = None;
            let mut accepted = 0usize;
            for tick in 0..=375u64 {
                let now = tick * 16; // 6 seconds of 60Hz WGC callbacks
                if monitor_heavy_frame_due(now, last) {
                    last = Some(now);
                    accepted += 1;
                }
            }
            // 376 heavy callbacks at 60Hz collapse to <= 61 copies (~10Hz).
            assert!(accepted <= 61, "heavy copies must be coalesced: {accepted}");
            assert!(accepted >= 2, "heavy frame progress must not stall");
        }

        #[test]
        fn monitor_dirty_bounds_cover_only_clipped_small_dirty_regions() {
            let small = DirtyRect { x: 10, y: 20, width: 100, height: 80 };
            assert_eq!(monitor_dirty_bounds(1920, 1080, &[small]), Some((10, 20, 110, 100)));
            assert_eq!(monitor_dirty_crop_bounds(1920, 1080, &[small], false), Some((10, 20, 110, 100)));
            assert_eq!(monitor_dirty_crop_bounds(1920, 1080, &[small], true), None);
            assert_eq!(monitor_dirty_crop_bounds(1920, 1080, &[], false), None);
            let clipped = DirtyRect { x: -100, y: -100, width: 150, height: 150 };
            assert_eq!(monitor_dirty_bounds(1920, 1080, &[clipped]), Some((0, 0, 50, 50)));
            assert_eq!(monitor_dirty_crop_bounds(1920, 1080, &[clipped], false), Some((0, 0, 50, 50)));
            let corner_a = DirtyRect { x: 0, y: 0, width: 100, height: 100 };
            let corner_b = DirtyRect { x: 1820, y: 980, width: 100, height: 100 };
            assert_eq!(monitor_dirty_crop_bounds(1920, 1080, &[corner_a, corner_b], false), None,
                "a scattered bounding box over half the frame stays on the full-buffer path");
            let outside = DirtyRect { x: 3000, y: 3000, width: 100, height: 100 };
            assert_eq!(monitor_dirty_bounds(1920, 1080, &[outside]), None);
        }

        #[test]
        fn monitor_idle_lease_coalesces_all_small_animation_frames_to_one_hz() {
            assert!(monitor_idle_frame_due(1_000, None));
            assert!(!monitor_idle_frame_due(1_000, Some(1_000)));
            assert!(!monitor_idle_frame_due(1_999, Some(1_000)));
            assert!(monitor_idle_frame_due(2_000, Some(1_000)));
            assert!(!monitor_idle_frame_due(900, Some(1_000)));
            assert!(!monitor_observe_is_active(1_000, 0));
            assert!(monitor_observe_is_active(1_000, 1_000));
            assert!(monitor_observe_is_active(1_300, 1_000));
            assert!(!monitor_observe_is_active(1_301, 1_000));
            let mut last = None;
            let mut accepted = 0usize;
            for tick in 0..=375u64 {
                let now = tick * 16; // 6 seconds of 60Hz idle small dirty callbacks
                if monitor_idle_frame_due(now, last) {
                    last = Some(now);
                    accepted += 1;
                }
            }
            assert!(accepted <= 7, "idle all-frame copies must collapse to <=1Hz: {accepted}");
            assert!(accepted >= 2, "idle frame progress must not stall");
        }

        #[test]
        fn metadata_only_observe_does_not_renew_wgc_demand_lease() {
            let metadata_only = ObserveRequest {
                include_uia: false,
                include_ocr: false,
                ..ObserveRequest::default()
            };
            assert!(!observe_demands_scene(&metadata_only));
            let scene_scan = ObserveRequest {
                include_uia: true,
                include_ocr: false,
                ..ObserveRequest::default()
            };
            assert!(observe_demands_scene(&scene_scan));
            let ocr_only = ObserveRequest {
                include_uia: false,
                include_ocr: true,
                ..ObserveRequest::default()
            };
            assert!(observe_demands_scene(&ocr_only));
            assert!(observe_demands_scene(&ObserveRequest::default()));
        }

        #[test]
        fn ocr_hot_covers_request_only_accepts_full_or_covering_crop() {
            let req = Rect { x: 20, y: 30, width: 50, height: 50 };
            let full = OcrHot::default();
            assert!(ocr_hot_covers_request(&full, None));
            assert!(ocr_hot_covers_request(&full, Some(req)));
            let cropped = OcrHot {
                roi: Some(Rect { x: 10, y: 10, width: 100, height: 100 }),
                ..OcrHot::default()
            };
            assert!(!ocr_hot_covers_request(&cropped, None));
            assert!(ocr_hot_covers_request(&cropped, Some(req)));
            assert!(!ocr_hot_covers_request(
                &cropped,
                Some(Rect { x: 90, y: 30, width: 50, height: 50 })
            ));
        }

        #[test]
        fn crop_frame_pixels_copies_exact_rows() {
            let mut bytes = vec![0u8; 3 * 2 * 4];
            for i in 0..bytes.len() {
                bytes[i] = i as u8;
            }
            let frame = FramePixels {
                width: 3,
                height: 2,
                bgra: Arc::new(bytes),
            };
            let crop = Rect { x: 1, y: 0, width: 2, height: 2 };
            let out = crop_frame_pixels(&frame, crop).expect("valid crop");
            assert_eq!((out.width, out.height), (2, 2));
            // Row 0: frame pixels 1,2; row 1: frame pixels 1,2 of the second row.
            assert_eq!(&out.bgra[0..8], &[4, 5, 6, 7, 8, 9, 10, 11]);
            assert_eq!(&out.bgra[8..16], &[16, 17, 18, 19, 20, 21, 22, 23]);
            assert!(crop_frame_pixels(&frame, Rect { x: 0, y: 0, width: 0, height: 1 }).is_none());
        }

        fn shared_for_ocr_roi(rect: Rect) -> CaptureShared {
            CaptureShared {
                meta: Mutex::new(None),
                pixels: ArcSwapOption::from(None),
                ocr_hot: ArcSwap::from_pointee(OcrHot::default()),
                ocr_wanted: AtomicBool::new(false),
                ocr_requested_roi: Mutex::new(None),
                ocr_wake: std::sync::Condvar::new(),
                ocr_wake_lock: Mutex::new(()),
                frame_seq: AtomicU64::new(0),
                last_observe_ms: AtomicU64::new(0),
                monitor_rect: Mutex::new(Some(rect)),
                monitor_handle: std::sync::atomic::AtomicIsize::new(0),
            }
        }

        #[test]
        fn round107_ocr_input_bytes_are_overflow_checked_and_small_buffers_fail_closed() {
            assert_eq!(checked_ocr_bgra_bytes(0, 1), None);
            assert_eq!(checked_ocr_bgra_bytes(1, 0), None);
            assert_eq!(checked_ocr_bgra_bytes(1, 1), Some(4));
            assert_eq!(checked_ocr_bgra_bytes(3840, 2160), Some(33_177_600));
            assert_eq!(checked_ocr_bgra_bytes(u32::MAX, u32::MAX), None);
            assert_eq!(checked_ocr_bgra_bytes(i32::MAX as u32 + 1, 1), None);
            assert_eq!(checked_ocr_bgra_bytes(i32::MAX as u32, 1), Some((i32::MAX as usize) * 4));

            let short = FramePixels { width: 4, height: 2, bgra: Arc::new(vec![0u8; 31]) };
            assert!(crop_frame_pixels(&short, Rect { x: 0, y: 0, width: 4, height: 2 }).is_none());
            assert!(recognize_ocr(&short).is_err());
            let huge = FramePixels { width: u32::MAX, height: u32::MAX, bgra: Arc::new(Vec::new()) };
            assert!(crop_frame_pixels(&huge, Rect { x: 0, y: 0, width: 1, height: 1 }).is_none());
            assert!(recognize_ocr(&huge).is_err());

            let bytes: Vec<u8> = (0..3 * 2 * 4).map(|b| b as u8).collect();
            let frame = FramePixels { width: 3, height: 2, bgra: Arc::new(bytes) };
            assert!(crop_frame_pixels(&frame, Rect { x: i32::MAX, y: 0, width: 1, height: 1 }).is_none());
            assert!(crop_frame_pixels(&frame, Rect { x: i32::MIN, y: 0, width: 1, height: 1 }).is_none());
            let all = crop_frame_pixels(&frame, Rect { x: -100, y: -100, width: i32::MAX, height: i32::MAX })
                .expect("huge ROI clips to the full frame without panic");
            assert_eq!((all.width, all.height), (3, 2));
            assert_eq!(all.bgra.as_slice(), frame.bgra.as_slice());
        }

        #[test]
        fn round107_ocr_bounds_reject_nonfinite_negative_overflow_and_out_of_frame() {
            assert_eq!(checked_ocr_bounds(0.4, 1.6, 2.4, 3.5, 10, 10), Some(Rect { x: 0, y: 2, width: 2, height: 4 }));
            assert_eq!(checked_ocr_bounds(0.0, 0.0, 10.0, 10.0, 10, 10), Some(Rect { x: 0, y: 0, width: 10, height: 10 }));
            for (x, y, w, h) in [
                (f32::NAN, 0.0, 1.0, 1.0), (0.0, f32::INFINITY, 1.0, 1.0),
                (0.0, 0.0, f32::NEG_INFINITY, 1.0), (0.0, 0.0, 1.0, f32::NAN),
                (-1.0, 0.0, 2.0, 2.0), (0.0, -1.0, 2.0, 2.0),
                (1.0, 1.0, 0.0, 2.0), (1.0, 1.0, -2.0, 2.0),
                (0.0, 0.0, 0.4, 1.0), (-0.4, 0.0, 1.0, 1.0), (0.0, -0.4, 1.0, 1.0), (9.0, 0.0, 2.0, 1.0), (0.0, 9.0, 1.0, 2.0),
                (1e30, 0.0, 1.0, 1.0), (2_147_483_648.0, 0.0, 1.0, 1.0),
            ] {
                assert_eq!(checked_ocr_bounds(x, y, w, h, 10, 10), None, "{x},{y},{w},{h}");
            }
            assert_eq!(checked_ocr_bounds(0.0, 0.0, 1.0, 1.0, 0, 10), None);

            assert_eq!(normalized_ocr_text("Hello-世界 123"), Some("Hello-世界 123".into()));
            assert_eq!(normalized_ocr_text("  spaced  "), Some("  spaced  ".into()));
            for bad in ["", "   \t\n", "a\nb", "a\u{0000}b", "\u{001b}[31m", "\u{FFFD}"] {
                assert!(normalized_ocr_text(bad).is_none(), "text {bad:?}");
            }
        }

        #[test]
        fn round107_ocr_roi_mapping_and_word_shifts_are_checked_no_panic() {
            let shared = shared_for_ocr_roi(Rect { x: -1920, y: 0, width: 3840, height: 1080 });
            assert_eq!(
                virtual_to_frame(&shared, Rect { x: -1920, y: 0, width: 3840, height: 1080 }),
                Some(Rect { x: 0, y: 0, width: 3840, height: 1080 })
            );
            assert_eq!(
                virtual_to_frame(&shared, Rect { x: 0, y: 100, width: 100, height: 200 }),
                Some(Rect { x: 1920, y: 100, width: 100, height: 200 })
            );
            assert_eq!(virtual_to_frame(&shared, Rect { x: i32::MAX, y: 0, width: i32::MAX, height: 1 }), None);
            assert_eq!(virtual_to_frame(&shared, Rect { x: i32::MIN, y: 0, width: -1, height: 1 }), None);
            assert!(virtual_to_frame(&shared, Rect { x: -4000, y: -50, width: 100, height: 100 }).is_none());

            let mut words = vec![
                OcrWord { text: "ok".into(), rect: Rect { x: 10, y: 20, width: 5, height: 6 } },
                OcrWord { text: "overflow".into(), rect: Rect { x: i32::MAX, y: 0, width: 1, height: 1 } },
            ];
            shift_ocr_word_rects(&mut words, 100, -5);
            assert_eq!(words.len(), 1);
            assert_eq!(words[0].rect, Rect { x: 110, y: 15, width: 5, height: 6 });
            let mut right_overflow = vec![OcrWord { text: "r".into(), rect: Rect { x: i32::MAX - 2, y: 0, width: 10, height: 1 } }];
            shift_ocr_word_rects(&mut right_overflow, 0, 0);
            assert!(right_overflow.is_empty());
        }
    }
}

#[cfg(windows)]
pub use platform::{global_capture_shared, FramePixels, SenseHandle};

#[cfg(not(windows))]
#[derive(Clone)]
pub struct FramePixels {
    pub width: u32,
    pub height: u32,
    pub bgra: std::sync::Arc<Vec<u8>>,
}

#[cfg(not(windows))]
pub struct SenseHandle;

#[cfg(not(windows))]
impl SenseHandle {
    pub fn start() -> Result<Self, String> {
        Err("win-layer1 sensing is only available on Windows".into())
    }

    pub fn observe(&self, _request: &ObserveRequest) -> Result<ObserveResult, String> {
        Ok(empty_observe(crate::overlay::now_ms()))
    }

    pub fn latest_frame(&self) -> Result<Option<FramePixels>, String> {
        Ok(None)
    }

    pub fn latest_capture_meta(&self) -> Result<Option<CaptureFrameMeta>, String> {
        Ok(None)
    }

    pub fn has_pending_hotkeys(&self) -> bool {
        false
    }

    pub fn latest_roi_frame(
        &self,
        _roi: crate::protocol::Rect,
    ) -> Result<Option<(FramePixels, i32, i32)>, String> {
        Ok(None)
    }

    pub fn shutdown(&self) {}
}
