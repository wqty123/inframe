#[cfg(not(windows))]
use crate::protocol::CaptureFrameMeta;
use crate::protocol::{ObserveRequest, ObserveResult};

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
    use std::thread::{self, JoinHandle};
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
        /// Virtual-desktop rect of the monitor this WGC session is capturing
        /// (issue #75): sampling APIs must subtract this origin before indexing
        /// frame pixels — frame space is monitor-local, requests are virtual.
        pub monitor_rect: Mutex<Option<crate::protocol::Rect>>,
        /// Raw HMONITOR of the captured monitor for the follow thread.
        pub monitor_handle: std::sync::atomic::AtomicIsize,
    }

    struct CaptureHandler {
        shared: Arc<CaptureShared>,
    }

    impl GraphicsCaptureApiHandler for CaptureHandler {
        type Flags = Arc<CaptureShared>;
        type Error = BoxError;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self { shared: ctx.flags })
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
            let timestamp_qpc_us = frame
                .timestamp()
                .map(|ts| (ts.Duration / 10).max(0) as u64)
                .unwrap_or_default();
            let frame_seq = self.shared.frame_seq.fetch_add(1, Ordering::Relaxed) + 1;

            let mut buffer = frame.buffer()?;
            let row_pitch = buffer.row_pitch() as usize;
            let raw = buffer.as_raw_buffer();
            let bytes_per_row = width as usize * 4;
            let required_raw = row_pitch
                .saturating_mul(height.saturating_sub(1) as usize)
                .saturating_add(bytes_per_row);

            // Copy dirty rows straight out of the mapped staging texture using the real
            // D3D row pitch (issue #93). The old `as_nopadding_buffer` path first compacted
            // the entire padded frame into a temporary Vec (a full 1–2GB/s copy at refresh
            // rate) only for this function to copy the rows again. Now untouched rows are
            // never read and the alpha-free contiguous backing store stays coherent.
            if width > 0 && height > 0 && raw.len() >= required_raw {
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
                            let src = y as usize * row_pitch + x0 as usize * 4;
                            let dst = (y as usize * width as usize + x0 as usize) * 4;
                            target[dst..dst + row_bytes]
                                .copy_from_slice(&raw[src..src + row_bytes]);
                        }
                    }
                }
                self.shared.pixels.store(Some(Arc::new(frame_pixels)));
            }

            if let Ok(mut meta) = self.shared.meta.lock() {
                *meta = Some(CaptureFrameMeta {
                    frame_seq,
                    timestamp_qpc_us,
                    width,
                    height,
                    dirty_rects,
                });
            }
            Ok(())
        }
    }

    fn crop_frame_pixels(frame: &FramePixels, roi: crate::protocol::Rect) -> Option<FramePixels> {
        let x0 = roi.x.max(0) as u32;
        let y0 = roi.y.max(0) as u32;
        let x1 = ((roi.x + roi.width).max(0) as u32).min(frame.width);
        let y1 = ((roi.y + roi.height).max(0) as u32).min(frame.height);
        if x1 <= x0
            || y1 <= y0
            || frame.bgra.len() < frame.width as usize * frame.height as usize * 4
        {
            return None;
        }
        let width = x1 - x0;
        let height = y1 - y0;
        let stride = width as usize * 4;
        let mut pixels = vec![0u8; stride * height as usize];
        for row in 0..height {
            let src = ((y0 + row) * frame.width + x0) as usize * 4;
            let dst = row as usize * stride;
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

    pub struct SenseHandle {
        shared: Arc<CaptureShared>,
        uia_roi_cache: Arc<UiaRoiCache>,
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
            let follow_join = std::thread::spawn(move || {
                monitor_follow_loop(follow_shared, follow_stop_thread)
            });
            // Background OCR worker (issue #93): recognize on the latest hot snapshot and
            // publish words into an ArcSwap so observe never blocks on WinRT OCR.
            let ocr_stop = Arc::new(AtomicBool::new(false));
            let ocr_stop_thread = ocr_stop.clone();
            let ocr_shared = shared.clone();
            let ocr_join = std::thread::spawn(move || ocr_worker_loop(ocr_shared, ocr_stop_thread));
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
            let mut result = empty_observe(now_ms());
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

        pub fn shutdown(&self) {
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
            for word in &mut words {
                word.rect.x += origin.0 + crop_origin.0;
                word.rect.y += origin.1 + crop_origin.1;
            }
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
        let x1 = (roi.x - mrect.x).max(0);
        let y1 = (roi.y - mrect.y).max(0);
        let x2 = (roi.x + roi.width - mrect.x).min(mrect.width);
        let y2 = (roi.y + roi.height - mrect.y).min(mrect.height);
        if x2 <= x1 || y2 <= y1 {
            return None;
        }
        Some(crate::protocol::Rect {
            x: x1,
            y: y1,
            width: x2 - x1,
            height: y2 - y1,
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

    fn start_hotkeys(
        events: Arc<Mutex<Vec<HotkeyEvent>>>,
        stop: Arc<AtomicBool>,
        thread_id_out: Arc<AtomicU32>,
    ) -> Result<JoinHandle<()>, String> {
        let (ready_tx, ready_rx) = std::sync::mpsc::channel::<Result<(), String>>();
        let join = thread::spawn(move || {
            let manager = match GlobalHotKeyManager::new() {
                Ok(manager) => manager,
                Err(err) => {
                    let _ = ready_tx.send(Err(format!("global-hotkey manager failed: {err}")));
                    return;
                }
            };
            // No hard-coded global hotkey grabs: Alt+Space conflicts with the Windows
            // window menu and PowerToys Run. Reserved hotkeys are strictly opt-in via
            // INFRAME_RESERVED_HOTKEY (values: "ctrl+alt+space"; more chords can be added
            // here when a real product requirement appears).
            let configured = std::env::var("INFRAME_RESERVED_HOTKEY")
                .map(|value| value.trim().to_ascii_lowercase())
                .unwrap_or_default();
            let mut labels = HashMap::new();
            if configured.is_empty() || configured == "none" {
                tracing::info!("no reserved hotkey configured (INFRAME_RESERVED_HOTKEY unset); hotkey sensing inactive");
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
                    tracing::warn!(value = %configured, "unsupported INFRAME_RESERVED_HOTKEY chord; ignoring");
                }
                if labels.is_empty() {
                    tracing::warn!("no reserved hotkey could be registered; continuing with hotkey sensing degraded");
                }
            }
            GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
                if let Ok(mut queue) = events.lock() {
                    queue.push(HotkeyEvent {
                        key: labels
                            .get(&event.id)
                            .copied()
                            .unwrap_or("unknown")
                            .to_string(),
                        pressed: event.state == HotKeyState::Pressed,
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
        });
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
        node.class_name == "inframe.layer1.overlay"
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
        unsafe {
            if let Err(err) = RoInitialize(RO_INIT_MULTITHREADED) {
                if err.code() != windows::Win32::Foundation::RPC_E_CHANGED_MODE {
                    return Err(format!("WinRT initialization failed: {err}"));
                }
            }
        }
        if pixels.width == 0
            || pixels.height == 0
            || pixels.bgra.len() < pixels.width as usize * pixels.height as usize * 4
        {
            return Err("capture pixel buffer has invalid dimensions".into());
        }
        // Pixel upload WITHOUT IMemoryBufferByteAccess (machine-level workaround):
        // the COM byte-access interface is broken on some Windows Insider builds
        // (E_NOINTERFACE observed on 10.0.26300 even for the reference object).
        // DataWriter::WriteBytes + DetachBuffer assembles the same IBuffer through
        // pure WinRT calls — no raw COM interface cast anywhere.
        let writer = windows::Storage::Streams::DataWriter::new()
            .map_err(|err| format!("OCR data writer creation failed: {err}"))?;
        writer
            .WriteBytes(&pixels.bgra)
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
                words.push(OcrWord {
                    text: word
                        .Text()
                        .map_err(|err| format!("OCR text unavailable: {err}"))?
                        .to_string_lossy(),
                    rect: Rect {
                        x: bounds.X.round() as i32,
                        y: bounds.Y.round() as i32,
                        width: bounds.Width.round() as i32,
                        height: bounds.Height.round() as i32,
                    },
                });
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
