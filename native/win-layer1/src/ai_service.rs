//! Runtime-facing multimodal AI service.
//!
//! The heavy inference primitives live in `ai.rs`; this module owns their lifecycle inside
//! the Windows daemon: webcam capture for OpenSeeFace gaze, microphone capture for
//! sherpa-onnx deictic timing, bounded event queues, and lazy screen-understanding sessions.

#[cfg(windows)]
use crate::ai::{
    crop_image_frame, AiError, AiResult, OpenSeeFaceDetector, OpenSeeFaceGaze, SherpaSileroVad,
    SherpaStreamingAsr,
};
use crate::ai::{
    fit_affine_gaze_calibration, load_sherpa_api, AsrWordEvent, DesktopElement, GazeCalibration,
    GazeCalibrationPoint, GazeSample, ImageFrame, MobileSam, MobileSamConfig, OmniParserConfig,
    OmniParserDetector, OnnxRuntimeConfig, OnnxRuntimeHost, OpenSeeFaceConfig,
    OpenSeeFaceDetectionConfig, PixelFormat, PointPrompt, SegmentationMask, SherpaApi,
    SherpaAsrConfig, SherpaSileroVadConfig,
};
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::PathBuf;
#[cfg(windows)]
use std::sync::atomic::AtomicU64;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use crate::overlay::now_ms;

#[cfg(windows)]
const MAX_BUFFERED_GAZE_SAMPLES: usize = 512;
#[cfg(windows)]
const MAX_BUFFERED_ASR_EVENTS: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiServiceConfig {
    pub onnx: OnnxRuntimeConfig,
    pub model_dir: Option<PathBuf>,
    pub enable_gaze: bool,
    pub enable_asr: bool,
    pub enable_vision: bool,
    pub camera_index: u32,
    pub detection: OpenSeeFaceDetectionConfig,
    pub gaze: OpenSeeFaceConfig,
    pub asr: SherpaAsrConfig,
    pub vad: SherpaSileroVadConfig,
    pub mobile_sam: MobileSamConfig,
    pub omni_parser: OmniParserConfig,
}

fn env_truthy(name: &str) -> Option<bool> {
    std::env::var(name).ok().map(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes" | "on"
        )
    })
}

fn model_path(model_dir: Option<&PathBuf>, file_name: &str) -> PathBuf {
    model_dir
        .map(|dir| dir.join(file_name))
        .unwrap_or_else(|| PathBuf::from(file_name))
}

impl AiServiceConfig {
    /// Reads model paths and feature switches from the daemon environment. Feature switches
    /// default to enabled when their required model files exist; explicit `*_ENABLED=0/1`
    /// values always win. This keeps a model-less daemon useful for overlay/UIA/OCR while
    /// making a provisioned Windows host end-to-end without code changes.
    pub fn from_env() -> Self {
        let model_dir = std::env::var_os("INFRAME_MODEL_DIR").map(PathBuf::from);
        let detection = OpenSeeFaceDetectionConfig {
            model_path: std::env::var_os("INFRAME_OSF_DETECTION_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "mnv3_detection_opt.onnx")),
            ..OpenSeeFaceDetectionConfig::default()
        };
        let gaze = OpenSeeFaceConfig {
            landmark_model_path: std::env::var_os("INFRAME_OSF_LANDMARK_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "lm_model3_opt.onnx")),
            gaze_model_path: std::env::var_os("INFRAME_OSF_GAZE_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "mnv3_gaze32_split_opt.onnx")),
            ..OpenSeeFaceConfig::default()
        };
        let asr = SherpaAsrConfig {
            library_path: std::env::var_os(crate::ai::SHERPA_LIBRARY_ENV)
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "sherpa-onnx-c-api.dll")),
            encoder_path: std::env::var_os("INFRAME_ASR_ENCODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "encoder.onnx")),
            decoder_path: std::env::var_os("INFRAME_ASR_DECODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "decoder.onnx")),
            joiner_path: std::env::var_os("INFRAME_ASR_JOINER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "joiner.onnx")),
            tokens_path: std::env::var_os("INFRAME_ASR_TOKENS")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "tokens.txt")),
            provider: std::env::var("INFRAME_ASR_PROVIDER")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| SherpaAsrConfig::default().provider),
            ..SherpaAsrConfig::default()
        };
        let vad = SherpaSileroVadConfig {
            model_path: std::env::var_os("INFRAME_VAD_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "silero_vad.onnx")),
            provider: std::env::var("INFRAME_ASR_PROVIDER")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| SherpaSileroVadConfig::default().provider),
            ..SherpaSileroVadConfig::default()
        };
        let mobile_sam = MobileSamConfig {
            encoder_path: std::env::var_os("INFRAME_MOBILESAM_ENCODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "mobilesam.encoder.onnx")),
            decoder_path: std::env::var_os("INFRAME_MOBILESAM_DECODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "mobilesam.decoder.onnx")),
            ..MobileSamConfig::default()
        };
        let omni_parser = OmniParserConfig {
            model_path: std::env::var_os("INFRAME_OMNIPARSER_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "omniparser-v2.onnx")),
            ..OmniParserConfig::default()
        };

        let gaze_models_present = detection.model_path.is_file()
            && gaze.landmark_model_path.is_file()
            && gaze.gaze_model_path.is_file();
        let asr_models_present = asr.library_path.is_file()
            && asr.encoder_path.is_file()
            && asr.decoder_path.is_file()
            && asr.joiner_path.is_file()
            && asr.tokens_path.is_file();
        let vision_models_present = mobile_sam.encoder_path.is_file()
            && mobile_sam.decoder_path.is_file()
            && omni_parser.model_path.is_file();
        let mut onnx = crate::ai::onnx_runtime_config_from_env();
        if onnx.library_path.is_none() {
            if let Some(dir) = &model_dir {
                let bundled = dir.join("onnxruntime.dll");
                if bundled.is_file() {
                    onnx.library_path = Some(bundled);
                }
            }
        }
        Self {
            onnx,
            model_dir,
            // The self-built in-daemon gaze pipeline is retired per issue #62 in favor of
            // the vendored OpenSeeFace sidecar. It is now strictly opt-in for comparison
            // debugging and no longer starts just because model files are present; this
            // also releases the webcam for the sidecar by default.
            enable_gaze: env_truthy("INFRAME_GAZE_ENABLED").unwrap_or(false),
            enable_asr: env_truthy("INFRAME_ASR_ENABLED").unwrap_or(asr_models_present),
            enable_vision: env_truthy("INFRAME_VISION_ENABLED").unwrap_or(vision_models_present),
            camera_index: std::env::var("INFRAME_CAMERA_INDEX")
                .ok()
                .and_then(|value| value.parse().ok())
                .unwrap_or(0),
            detection,
            gaze,
            asr,
            vad,
            mobile_sam,
            omni_parser,
        }
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AiStatus {
    pub onnx_loaded: bool,
    pub gaze_enabled: bool,
    pub gaze_running: bool,
    pub asr_enabled: bool,
    pub asr_running: bool,
    pub vision_enabled: bool,
    pub camera_index: u32,
    pub buffered_gaze_samples: usize,
    pub buffered_asr_events: usize,
    pub last_gaze_ts_ms: Option<u64>,
    pub last_asr_ts_ms: Option<u64>,
    pub last_onnx_error: Option<String>,
    pub last_gaze_error: Option<String>,
    pub last_asr_error: Option<String>,
    pub last_vision_error: Option<String>,
}

#[derive(Debug)]
struct AiSharedState {
    status: AiStatus,
    calibration: GazeCalibration,
    latest_gaze_sample: Option<GazeSample>,
    recent_gaze_samples: VecDeque<GazeSample>,
    gaze_samples: VecDeque<GazeSample>,
    asr_events: VecDeque<AsrWordEvent>,
}

impl Default for AiSharedState {
    fn default() -> Self {
        Self {
            status: AiStatus::default(),
            calibration: GazeCalibration::normalized_identity(),
            latest_gaze_sample: None,
            recent_gaze_samples: VecDeque::new(),
            gaze_samples: VecDeque::new(),
            asr_events: VecDeque::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SegmentationMaskRle {
    pub width: u32,
    pub height: u32,
    /// Screen-space origin of ROI-local masks; zero for full-frame masks.
    #[serde(default)]
    pub origin_x: i32,
    #[serde(default)]
    pub origin_y: i32,
    pub threshold: f32,
    pub predicted_iou: f32,
    /// Counts alternating background/foreground runs, always starting with a background run.
    pub counts: Vec<u32>,
    pub foreground_pixels: u32,
}

/// Compact binary-mask representation suitable for newline-delimited JSON IPC.
pub fn encode_mask_rle(mask: &SegmentationMask, threshold: f32) -> SegmentationMaskRle {
    let mut counts = Vec::new();
    let mut current = false;
    let mut run = 0u32;
    let mut foreground_pixels = 0u32;
    for value in &mask.probabilities {
        let bit = *value >= threshold;
        if bit {
            foreground_pixels += 1;
        }
        if bit == current {
            run += 1;
        } else {
            counts.push(run);
            run = 1;
            current = bit;
        }
    }
    counts.push(run);
    SegmentationMaskRle {
        width: mask.width,
        height: mask.height,
        origin_x: 0,
        origin_y: 0,
        threshold,
        predicted_iou: mask.predicted_iou,
        counts,
        foreground_pixels,
    }
}

/// Downmix interleaved audio to mono and linearly resample it. The ASR model expects
/// exactly 16kHz f32; using a small deterministic software path avoids an external audio service.
pub fn resample_mono_linear(
    interleaved: &[f32],
    channels: usize,
    source_rate: u32,
    target_rate: u32,
) -> Vec<f32> {
    if channels == 0 || source_rate == 0 || target_rate == 0 {
        return Vec::new();
    }
    let frame_count = interleaved.len() / channels;
    if frame_count == 0 {
        return Vec::new();
    }
    let mut mono = Vec::with_capacity(frame_count);
    for frame in 0..frame_count {
        let mut sum = 0.0f32;
        for channel in 0..channels {
            sum += interleaved[frame * channels + channel];
        }
        mono.push(sum / channels as f32);
    }
    if source_rate == target_rate || mono.len() == 1 {
        return mono;
    }
    let ratio = source_rate as f64 / target_rate as f64;
    let out_len = ((mono.len() - 1) as f64 / ratio).floor().max(0.0) as usize + 1;
    let mut out = Vec::with_capacity(out_len);
    for index in 0..out_len {
        let source_pos = index as f64 * ratio;
        let left = source_pos.floor() as usize;
        let right = (left + 1).min(mono.len() - 1);
        let frac = (source_pos - left as f64) as f32;
        out.push(mono[left] * (1.0 - frac) + mono[right] * frac);
    }
    out
}

fn gaze_calibration_file_path() -> Option<PathBuf> {
    std::env::var_os("INFRAME_GAZE_CALIBRATION_FILE")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var_os("USERPROFILE").map(|home| {
                PathBuf::from(home)
                    .join(".inframe")
                    .join("gaze-calibration-v3.json")
            })
        })
}

fn load_persisted_gaze_calibration() -> Option<GazeCalibration> {
    let path = gaze_calibration_file_path()?;
    let text = std::fs::read_to_string(path).ok()?;
    serde_json::from_str::<GazeCalibration>(&text).ok()
}

fn persist_gaze_calibration(calibration: GazeCalibration) {
    let Some(path) = gaze_calibration_file_path() else {
        return;
    };
    if let Some(parent) = path.parent() {
        if let Err(err) = std::fs::create_dir_all(parent) {
            tracing::warn!(error = %err, path = %parent.display(), "failed to create gaze calibration directory");
            return;
        }
    }
    match serde_json::to_string_pretty(&calibration) {
        Ok(json) => {
            if let Err(err) = std::fs::write(&path, json) {
                tracing::warn!(error = %err, path = %path.display(), "failed to persist gaze calibration");
            }
        }
        Err(err) => tracing::warn!(error = %err, "failed to serialize gaze calibration"),
    }
}

pub struct AiService {
    config: AiServiceConfig,
    runtime: Option<Arc<OnnxRuntimeHost>>,
    sherpa_api: Option<&'static SherpaApi>,
    shared: Arc<Mutex<AiSharedState>>,
    stop: Arc<AtomicBool>,
    workers: Mutex<Vec<JoinHandle<()>>>,
    mobile_sam: Mutex<Option<MobileSam>>,
    omni_parser: Mutex<Option<OmniParserDetector>>,
}

impl AiService {
    pub fn start(config: AiServiceConfig) -> Self {
        let shared = Arc::new(Mutex::new(AiSharedState::default()));
        if let Some(calibration) = load_persisted_gaze_calibration() {
            if let Ok(mut state) = shared.lock() {
                state.calibration = calibration;
            }
        }
        let stop = Arc::new(AtomicBool::new(false));
        let needs_onnx = config.enable_gaze || config.enable_vision;
        let runtime = if needs_onnx {
            match OnnxRuntimeHost::create(&config.onnx) {
                Ok(runtime) => {
                    if let Ok(mut state) = shared.lock() {
                        state.status.onnx_loaded = true;
                    }
                    Some(Arc::new(runtime))
                }
                Err(err) => {
                    if let Ok(mut state) = shared.lock() {
                        state.status.last_onnx_error = Some(err.to_string());
                    }
                    None
                }
            }
        } else {
            None
        };
        let sherpa_api = if config.enable_asr {
            match load_sherpa_api(&config.asr.library_path) {
                Ok(api) => Some(api),
                Err(err) => {
                    if let Ok(mut state) = shared.lock() {
                        state.status.last_asr_error = Some(err.to_string());
                    }
                    None
                }
            }
        } else {
            None
        };
        if let Ok(mut state) = shared.lock() {
            state.status.gaze_enabled = config.enable_gaze;
            state.status.asr_enabled = config.enable_asr;
            state.status.vision_enabled = config.enable_vision;
            state.status.camera_index = config.camera_index;
        }

        let service = Self {
            config: config.clone(),
            runtime,
            sherpa_api,
            shared,
            stop,
            workers: Mutex::new(Vec::new()),
            mobile_sam: Mutex::new(None),
            omni_parser: Mutex::new(None),
        };
        service.spawn_workers();
        service
    }

    pub fn start_from_env() -> Self {
        Self::start(AiServiceConfig::from_env())
    }

    fn spawn_workers(&self) {
        let mut workers = match self.workers.lock() {
            Ok(workers) => workers,
            Err(_) => return,
        };
        if self.config.enable_gaze {
            if let Some(runtime) = self.runtime.clone() {
                let config = self.config.clone();
                let shared = self.shared.clone();
                let stop = self.stop.clone();
                workers.push(std::thread::spawn(move || {
                    gaze_worker_loop(config, runtime, shared, stop);
                }));
            } else if let Ok(mut state) = self.shared.lock() {
                state.status.last_gaze_error =
                    Some("gaze is enabled but the shared ONNX Runtime host did not load".into());
            }
        }
        if self.config.enable_asr {
            if let Some(api) = self.sherpa_api {
                let config = self.config.clone();
                let shared = self.shared.clone();
                let stop = self.stop.clone();
                workers.push(std::thread::spawn(move || {
                    asr_worker_loop(config, api, shared, stop);
                }));
            } else if let Ok(mut state) = self.shared.lock() {
                state
                    .status
                    .last_asr_error
                    .get_or_insert_with(|| "ASR is enabled but sherpa-onnx did not load".into());
            }
        }
    }

    pub fn status(&self) -> AiStatus {
        self.shared
            .lock()
            .map(|state| state.status.clone())
            .unwrap_or_default()
    }

    pub fn drain_gaze_samples(&self) -> Vec<GazeSample> {
        let mut state = match self.shared.lock() {
            Ok(state) => state,
            Err(_) => return Vec::new(),
        };
        let out = state.gaze_samples.drain(..).collect::<Vec<_>>();
        state.status.buffered_gaze_samples = 0;
        out
    }

    pub fn drain_asr_events(&self) -> Vec<AsrWordEvent> {
        let mut state = match self.shared.lock() {
            Ok(state) => state,
            Err(_) => return Vec::new(),
        };
        let out = state.asr_events.drain(..).collect::<Vec<_>>();
        state.status.buffered_asr_events = 0;
        out
    }

    pub fn latest_gaze_sample(&self) -> Option<GazeSample> {
        // Keep a non-draining copy for calibration and diagnostics: observe intentionally
        // consumes the event queue, but calibration must still see the freshest raw feature.
        self.shared
            .lock()
            .ok()
            .and_then(|state| state.latest_gaze_sample)
    }

    pub fn capture_gaze_calibration_point(
        &self,
        screen_x_norm: f32,
        screen_y_norm: f32,
        max_age_ms: Option<u64>,
    ) -> Result<(GazeCalibrationPoint, GazeSample), String> {
        if !screen_x_norm.is_finite()
            || !screen_y_norm.is_finite()
            || !(0.0..=1.0).contains(&screen_x_norm)
            || !(0.0..=1.0).contains(&screen_y_norm)
        {
            return Err("screen calibration coordinates must be finite normalized values".into());
        }
        let sample = self
            .latest_gaze_sample()
            .ok_or_else(|| "no live gaze sample is available".to_string())?;
        let age = crate::overlay::now_ms().saturating_sub(sample.ts_ms);
        let max_age = max_age_ms.unwrap_or(500);
        if age > max_age {
            return Err(format!(
                "latest gaze sample is stale ({age}ms old; max {max_age}ms)"
            ));
        }
        if sample.confidence < 0.2 {
            return Err(format!(
                "latest gaze sample confidence {:.2} is too low for calibration",
                sample.confidence
            ));
        }
        let (eye_x_norm, eye_y_norm, confidence) = self
            .shared
            .lock()
            .map(|state| {
                // Average the freshest 300ms of non-draining samples. A single noisy pupil
                // frame should not become a persistent affine calibration control point.
                let window_start = sample.ts_ms.saturating_sub(300);
                let mut count = 0_u32;
                let mut sum_x = 0_f32;
                let mut sum_y = 0_f32;
                let mut sum_confidence = 0_f32;
                for item in state.recent_gaze_samples.iter().filter(|item| {
                    item.ts_ms >= window_start
                        && item.ts_ms <= sample.ts_ms
                        && item.confidence >= 0.2
                }) {
                    count += 1;
                    sum_x += item.raw_eye_x_norm;
                    sum_y += item.raw_eye_y_norm;
                    sum_confidence += item.confidence;
                }
                if count == 0 {
                    (
                        sample.raw_eye_x_norm,
                        sample.raw_eye_y_norm,
                        sample.confidence,
                    )
                } else {
                    (
                        sum_x / count as f32,
                        sum_y / count as f32,
                        sum_confidence / count as f32,
                    )
                }
            })
            .unwrap_or((
                sample.raw_eye_x_norm,
                sample.raw_eye_y_norm,
                sample.confidence,
            ));
        let averaged = GazeSample {
            confidence,
            ..sample
        };
        Ok((
            GazeCalibrationPoint {
                eye_x_norm,
                eye_y_norm,
                screen_x_norm,
                screen_y_norm,
            },
            averaged,
        ))
    }

    pub fn set_gaze_calibration(&self, calibration: GazeCalibration) -> Result<(), String> {
        let mut state = self
            .shared
            .lock()
            .map_err(|_| "AI state mutex poisoned".to_string())?;
        state.calibration = calibration;
        persist_gaze_calibration(calibration);
        Ok(())
    }

    pub fn fit_gaze_calibration(
        &self,
        points: &[GazeCalibrationPoint],
    ) -> Result<GazeCalibration, String> {
        let calibration = fit_affine_gaze_calibration(points).map_err(|err| err.to_string())?;
        self.set_gaze_calibration(calibration)?;
        Ok(calibration)
    }

    pub fn gaze_calibration(&self) -> GazeCalibration {
        self.shared
            .lock()
            .map(|state| state.calibration)
            .unwrap_or_else(|_| GazeCalibration::normalized_identity())
    }

    pub fn detect_elements_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
    ) -> Result<Vec<DesktopElement>, String> {
        self.detect_elements_roi_bgra(width, height, bgra, None)
    }

    pub fn detect_elements_roi_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
        roi: Option<crate::protocol::Rect>,
    ) -> Result<Vec<DesktopElement>, String> {
        if !self.config.enable_vision {
            return Err("vision AI is disabled or its models are not provisioned".into());
        }
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| "shared ONNX Runtime host is not loaded".to_string())?;
        let cropped = if let Some(roi) = roi {
            Some(
                crate::ai::crop_image_frame(
                    ImageFrame {
                        width,
                        height,
                        format: PixelFormat::Bgra8,
                        pixels: bgra,
                    },
                    roi.x as f32,
                    roi.y as f32,
                    roi.width as f32,
                    roi.height as f32,
                    1.0,
                )
                .map_err(|err| err.to_string())?,
            )
        } else {
            None
        };
        let frame = cropped.as_ref().map_or(
            ImageFrame {
                width,
                height,
                format: PixelFormat::Bgra8,
                pixels: bgra,
            },
            |crop| ImageFrame {
                width: crop.width,
                height: crop.height,
                format: crop.format,
                pixels: crop.pixels.as_slice(),
            },
        );
        let mut guard = self
            .omni_parser
            .lock()
            .map_err(|_| "OmniParser mutex poisoned".to_string())?;
        if guard.is_none() {
            match OmniParserDetector::create(runtime, self.config.omni_parser.clone()) {
                Ok(detector) => *guard = Some(detector),
                Err(err) => {
                    self.record_vision_error(err.to_string());
                    return Err(err.to_string());
                }
            }
        }
        let detector = guard
            .as_mut()
            .ok_or_else(|| "OmniParser session is unavailable".to_string())?;
        let mut elements = detector.detect(frame).map_err(|err| {
            self.record_vision_error(err.to_string());
            err.to_string()
        })?;
        if let Some(roi) = roi {
            for element in &mut elements {
                element.x += roi.x as f32;
                element.y += roi.y as f32;
            }
        }
        Ok(elements)
    }

    pub fn segment_point_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
        x: f32,
        y: f32,
        threshold: Option<f32>,
    ) -> Result<SegmentationMaskRle, String> {
        self.segment_point_roi_bgra(width, height, bgra, x, y, threshold, None)
    }

    /// ROI-first point segmentation. Cropping happens before encoder inference, so a
    /// 512x512 deictic ROI never pays full-screen MobileSAM encoder cost.
    #[allow(clippy::too_many_arguments)]
    pub fn segment_point_roi_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
        x: f32,
        y: f32,
        threshold: Option<f32>,
        roi: Option<crate::protocol::Rect>,
    ) -> Result<SegmentationMaskRle, String> {
        if !self.config.enable_vision {
            return Err("vision AI is disabled or its models are not provisioned".into());
        }
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| "shared ONNX Runtime host is not loaded".to_string())?;
        let cropped = if let Some(roi) = roi {
            Some(
                crate::ai::crop_image_frame(
                    ImageFrame {
                        width,
                        height,
                        format: PixelFormat::Bgra8,
                        pixels: bgra,
                    },
                    roi.x as f32,
                    roi.y as f32,
                    roi.width as f32,
                    roi.height as f32,
                    1.0,
                )
                .map_err(|err| err.to_string())?,
            )
        } else {
            None
        };
        let (frame, prompt_x, prompt_y, origin_x, origin_y) =
            if let (Some(crop), Some(roi)) = (cropped.as_ref(), roi) {
                (
                    ImageFrame {
                        width: crop.width,
                        height: crop.height,
                        format: crop.format,
                        pixels: crop.pixels.as_slice(),
                    },
                    (x - roi.x as f32).clamp(0.0, crop.width.saturating_sub(1) as f32),
                    (y - roi.y as f32).clamp(0.0, crop.height.saturating_sub(1) as f32),
                    roi.x,
                    roi.y,
                )
            } else {
                (
                    ImageFrame {
                        width,
                        height,
                        format: PixelFormat::Bgra8,
                        pixels: bgra,
                    },
                    x,
                    y,
                    0,
                    0,
                )
            };
        let mut guard = self
            .mobile_sam
            .lock()
            .map_err(|_| "MobileSAM mutex poisoned".to_string())?;
        if guard.is_none() {
            match MobileSam::create(runtime, self.config.mobile_sam.clone()) {
                Ok(sam) => *guard = Some(sam),
                Err(err) => {
                    self.record_vision_error(err.to_string());
                    return Err(err.to_string());
                }
            }
        }
        let sam = guard
            .as_mut()
            .ok_or_else(|| "MobileSAM session is unavailable".to_string())?;
        let embedding = sam.encode_image(frame).map_err(|err| {
            self.record_vision_error(err.to_string());
            err.to_string()
        })?;
        let mask = sam
            .segment_point(
                &embedding,
                PointPrompt {
                    x: prompt_x,
                    y: prompt_y,
                },
            )
            .map_err(|err| {
                self.record_vision_error(err.to_string());
                err.to_string()
            })?;
        let mut encoded = encode_mask_rle(&mask, threshold.unwrap_or(0.0));
        encoded.origin_x = origin_x;
        encoded.origin_y = origin_y;
        Ok(encoded)
    }

    fn record_vision_error(&self, error: String) {
        if let Ok(mut state) = self.shared.lock() {
            state.status.last_vision_error = Some(error);
        }
    }

    pub fn shutdown(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Ok(mut workers) = self.workers.lock() {
            for worker in workers.drain(..) {
                let _ = worker.join();
            }
        }
    }

    pub fn config(&self) -> &AiServiceConfig {
        &self.config
    }
}

impl Drop for AiService {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
    }
}

#[cfg(windows)]
fn push_gaze_sample(shared: &Arc<Mutex<AiSharedState>>, sample: GazeSample) {
    if let Ok(mut state) = shared.lock() {
        if state.gaze_samples.len() == MAX_BUFFERED_GAZE_SAMPLES {
            state.gaze_samples.pop_front();
        }
        state.status.last_gaze_ts_ms = Some(sample.ts_ms);
        state.latest_gaze_sample = Some(sample);
        if state.recent_gaze_samples.len() >= 32 {
            state.recent_gaze_samples.pop_front();
        }
        state.recent_gaze_samples.push_back(sample);
        state.gaze_samples.push_back(sample);
        state.status.buffered_gaze_samples = state.gaze_samples.len();
    }
}

#[cfg(windows)]
fn push_asr_events(shared: &Arc<Mutex<AiSharedState>>, events: Vec<AsrWordEvent>) {
    if events.is_empty() {
        return;
    }
    if let Ok(mut state) = shared.lock() {
        for event in events {
            if state.asr_events.len() == MAX_BUFFERED_ASR_EVENTS {
                state.asr_events.pop_front();
            }
            state.status.last_asr_ts_ms = Some(event.end_ms);
            state.asr_events.push_back(event);
        }
        state.status.buffered_asr_events = state.asr_events.len();
    }
}

fn set_worker_error(
    shared: &Arc<Mutex<AiSharedState>>,
    gaze: bool,
    error: Option<String>,
    running: bool,
) {
    if let Ok(mut state) = shared.lock() {
        if gaze {
            state.status.last_gaze_error = error;
            state.status.gaze_running = running;
        } else {
            state.status.last_asr_error = error;
            state.status.asr_running = running;
        }
    }
}

#[cfg(windows)]
fn gaze_worker_loop(
    config: AiServiceConfig,
    runtime: Arc<OnnxRuntimeHost>,
    shared: Arc<Mutex<AiSharedState>>,
    stop: Arc<AtomicBool>,
) {
    while !stop.load(Ordering::SeqCst) {
        match run_gaze_pipeline(&config, &runtime, &shared, &stop) {
            Ok(()) => break,
            Err(err) => {
                set_worker_error(&shared, true, Some(err.to_string()), false);
                std::thread::sleep(Duration::from_millis(2_000));
            }
        }
    }
    set_worker_error(&shared, true, None, false);
}

#[cfg(not(windows))]
fn gaze_worker_loop(
    _config: AiServiceConfig,
    _runtime: Arc<OnnxRuntimeHost>,
    shared: Arc<Mutex<AiSharedState>>,
    _stop: Arc<AtomicBool>,
) {
    set_worker_error(
        &shared,
        true,
        Some("webcam gaze capture is only available on Windows".into()),
        false,
    );
}

#[cfg(windows)]
fn run_gaze_pipeline(
    config: &AiServiceConfig,
    runtime: &OnnxRuntimeHost,
    shared: &Arc<Mutex<AiSharedState>>,
    stop: &Arc<AtomicBool>,
) -> AiResult<()> {
    use nokhwa::pixel_format::RgbFormat;
    use nokhwa::utils::{CameraIndex, FrameFormat, RequestedFormat, RequestedFormatType};
    use nokhwa::Camera;

    tracing::info!("gaze worker loading OpenSeeFace detector/landmark models");
    let mut detector = OpenSeeFaceDetector::create(runtime, config.detection.clone())?;
    let mut gaze = OpenSeeFaceGaze::create(runtime, config.gaze.clone())?;
    tracing::info!(
        camera_index = config.camera_index,
        "gaze worker opening webcam"
    );
    // Prefer a low webcam resolution. OpenSeeFace crops the face before its expensive
    // landmark/gaze stages, so 1080p capture only burns JPEG/YUYV decode and memory bandwidth.
    let camera_width = std::env::var("INFRAME_CAMERA_WIDTH")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|width| *width >= 320)
        .unwrap_or(640);
    let camera_height = std::env::var("INFRAME_CAMERA_HEIGHT")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|height| *height >= 240)
        .unwrap_or(480);
    let camera_fps = std::env::var("INFRAME_CAMERA_FPS")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|fps| *fps > 0)
        .unwrap_or(30);
    // FrameFormat::Closest cannot fall back across compressed/uncompressed source formats:
    // a webcam which exposes 640x480 only as YUYV would fail outright if we asked for MJPEG.
    // Probe once, then choose the nearest supported low-resolution format explicitly.
    let mut probe = Camera::new(
        CameraIndex::Index(config.camera_index),
        RequestedFormat::new::<RgbFormat>(RequestedFormatType::None),
    )
    .map_err(|err| AiError::InvalidConfig(format!("webcam open failed: {err}")))?;
    let formats = probe
        .compatible_camera_formats()
        .map_err(|err| AiError::InvalidConfig(format!("webcam format query failed: {err}")))?;
    let desired_area = i64::from(camera_width) * i64::from(camera_height);
    let camera_format = formats
        .iter()
        .copied()
        .min_by_key(|format| {
            let area = i64::from(format.width()) * i64::from(format.height());
            let resolution_distance = (area - desired_area).abs();
            let fps_distance = i64::from(format.frame_rate().abs_diff(camera_fps));
            // At 640x480 YUYV conversion is cheaper than JPEG entropy decode; use it as a tie-breaker.
            let format_rank = if format.format() == FrameFormat::YUYV {
                0_i64
            } else {
                1_i64
            };
            (resolution_distance, fps_distance, format_rank)
        })
        .ok_or_else(|| AiError::InvalidConfig("webcam exposes no RGB-decodable formats".into()))?;
    tracing::info!(
        width = camera_format.width(),
        height = camera_format.height(),
        fps = camera_format.frame_rate(),
        format = ?camera_format.format(),
        "gaze worker selected webcam format"
    );
    let requested = RequestedFormat::new::<RgbFormat>(RequestedFormatType::Exact(camera_format));
    let mut camera = Camera::new(CameraIndex::Index(config.camera_index), requested)
        .map_err(|err| AiError::InvalidConfig(format!("webcam open failed: {err}")))?;
    camera
        .open_stream()
        .map_err(|err| AiError::InvalidConfig(format!("webcam stream failed: {err}")))?;
    set_worker_error(shared, true, None, true);
    tracing::info!("gaze worker webcam stream running");

    let max_fps = std::env::var("INFRAME_GAZE_MAX_FPS")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|fps| *fps > 0)
        .unwrap_or(15);
    let frame_period = Duration::from_millis((1_000 / max_fps.max(1)) as u64);
    let mut tracked_face: Option<crate::ai::FaceDetection> = None;
    let mut frames_since_detection = 0_u32;
    let no_face_detect_period = Duration::from_millis(
        std::env::var("INFRAME_GAZE_IDLE_DETECT_MS")
            .ok()
            .and_then(|value| value.parse::<u64>().ok())
            .filter(|ms| *ms >= 50)
            .unwrap_or(250),
    );
    let mut last_face_detection = std::time::Instant::now()
        .checked_sub(no_face_detect_period)
        .unwrap_or_else(std::time::Instant::now);
    while !stop.load(Ordering::SeqCst) {
        let iteration_started = std::time::Instant::now();
        let buffer = camera
            .frame()
            .map_err(|err| AiError::InvalidInput(format!("webcam frame capture failed: {err}")))?;
        let resolution = buffer.resolution();
        let rgb = buffer
            .decode_image::<RgbFormat>()
            .map_err(|err| AiError::InvalidInput(format!("webcam frame decode failed: {err}")))?
            .into_raw();
        let frame = ImageFrame {
            width: resolution.width_x,
            height: resolution.height_y,
            format: PixelFormat::Rgb8,
            pixels: &rgb,
        };
        // Full-frame face detection is the costly part of the gaze loop. Once a face is
        // acquired, track it in a generous crop for several frames and redetect at about 2Hz
        // (or immediately after losing the face) instead of running the detector every frame.
        let redetect_interval = (max_fps / 2).max(1);
        let should_detect = if tracked_face.is_some() {
            frames_since_detection >= redetect_interval
        } else {
            last_face_detection.elapsed() >= no_face_detect_period
        };
        if tracked_face.is_none() && !should_detect {
            let elapsed = iteration_started.elapsed();
            if elapsed < frame_period {
                std::thread::sleep(frame_period - elapsed);
            }
            continue;
        }
        let face = if should_detect {
            last_face_detection = std::time::Instant::now();
            let detections = detector.detect(frame, 1)?;
            let Some(face) = detections.first().copied() else {
                tracked_face = None;
                let elapsed = iteration_started.elapsed();
                if elapsed < frame_period {
                    std::thread::sleep(frame_period - elapsed);
                }
                continue;
            };
            tracked_face = Some(face);
            frames_since_detection = 0;
            face
        } else {
            frames_since_detection += 1;
            tracked_face.expect("tracked face checked above")
        };
        let crop = crop_image_frame(frame, face.x, face.y, face.width, face.height, 1.6)?;
        let calibration = shared
            .lock()
            .map(|state| state.calibration)
            .unwrap_or_else(|_| GazeCalibration::normalized_identity());
        let sample = gaze.infer_gaze(crop.as_frame(), calibration, now_ms());
        match sample {
            Ok(sample) => push_gaze_sample(shared, sample),
            Err(err) => set_worker_error(shared, true, Some(err.to_string()), true),
        }
        let elapsed = iteration_started.elapsed();
        if elapsed < frame_period {
            std::thread::sleep(frame_period - elapsed);
        }
    }
    Ok(())
}

#[cfg(windows)]
fn asr_worker_loop(
    config: AiServiceConfig,
    api: &'static SherpaApi,
    shared: Arc<Mutex<AiSharedState>>,
    stop: Arc<AtomicBool>,
) {
    while !stop.load(Ordering::SeqCst) {
        match run_asr_pipeline(&config, api, &shared, &stop) {
            Ok(()) => break,
            Err(err) => {
                set_worker_error(&shared, false, Some(err.to_string()), false);
                std::thread::sleep(Duration::from_millis(2_000));
            }
        }
    }
    set_worker_error(&shared, false, None, false);
}

#[cfg(not(windows))]
fn asr_worker_loop(
    _config: AiServiceConfig,
    _api: &'static SherpaApi,
    shared: Arc<Mutex<AiSharedState>>,
    _stop: Arc<AtomicBool>,
) {
    set_worker_error(
        &shared,
        false,
        Some("microphone ASR capture is only available on Windows".into()),
        false,
    );
}

#[cfg(windows)]
fn shift_and_push_asr_events(
    shared: &Arc<Mutex<AiSharedState>>,
    stream_base_ts: u64,
    events: Vec<AsrWordEvent>,
    vad_boundary_ts: Option<u64>,
) {
    let shifted = events
        .into_iter()
        .map(|mut event| {
            event.start_ms += stream_base_ts;
            event.end_ms += stream_base_ts;
            let emitted = now_ms();
            event.end_to_emit_ms = Some(emitted as i64 - event.end_ms as i64);
            event.vad_end_to_emit_ms =
                vad_boundary_ts.map(|boundary| emitted as i64 - boundary as i64);
            event.emitted_ts_ms = Some(emitted);
            event
        })
        .collect();
    push_asr_events(shared, shifted);
}

#[cfg(windows)]
fn feed_asr_samples(
    asr: &mut SherpaStreamingAsr,
    shared: &Arc<Mutex<AiSharedState>>,
    stream_base_ts: &mut u64,
    samples: &[f32],
) -> AiResult<bool> {
    let events = asr.push_audio(samples)?;
    shift_and_push_asr_events(shared, *stream_base_ts, events, None);
    let endpoint = asr.is_endpoint();
    if endpoint {
        asr.reset();
        *stream_base_ts = now_ms();
    }
    Ok(endpoint)
}

#[cfg(windows)]
fn run_asr_pipeline(
    config: &AiServiceConfig,
    api: &'static SherpaApi,
    shared: &Arc<Mutex<AiSharedState>>,
    stop: &Arc<AtomicBool>,
) -> AiResult<()> {
    use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};
    use cpal::SampleFormat;
    use ringbuf::traits::{Consumer, Producer, Split};

    let mut asr = SherpaStreamingAsr::create(api, &config.asr)?;
    let vad_enabled = env_truthy("INFRAME_VAD_ENABLED").unwrap_or(true);
    let mut vad = if vad_enabled && config.vad.model_path.is_file() {
        match SherpaSileroVad::create(api, &config.vad) {
            Ok(vad) => {
                tracing::info!(model = %config.vad.model_path.display(), "silero VAD gating enabled");
                Some(vad)
            }
            Err(err) => {
                tracing::warn!(error = %err, "silero VAD unavailable; falling back to continuous ASR");
                None
            }
        }
    } else {
        None
    };
    let host = cpal::default_host();
    let device = host
        .default_input_device()
        .ok_or_else(|| AiError::InvalidConfig("no default microphone input device".into()))?;
    let supported = device
        .default_input_config()
        .map_err(|err| AiError::InvalidConfig(format!("microphone config failed: {err}")))?;
    let sample_format = supported.sample_format();
    let mut stream_config: cpal::StreamConfig = supported.into();
    // WASAPI shared-mode devices often use very small interrupt periods. A modest fixed
    // input buffer keeps bursty capture rescheduling from dropping audio while staying
    // around 20ms at common 48kHz microphone rates; deployments can tune it explicitly.
    let buffer_frames = std::env::var("INFRAME_MIC_BUFFER_FRAMES")
        .ok()
        .and_then(|value| value.parse::<u32>().ok())
        .filter(|frames| *frames >= 256)
        .unwrap_or(2_048);
    stream_config.buffer_size = cpal::BufferSize::Fixed(buffer_frames);
    let channels = usize::from(stream_config.channels);
    let source_rate = stream_config.sample_rate;
    let target_rate = config.asr.sample_rate as u32;
    // Keep two seconds of interleaved input in a preallocated SPSC ring. The realtime
    // WASAPI callback must never allocate or block on the ASR worker; heap allocation in
    // that callback was causing input overruns whenever the rest of Layer 1 became busy.
    let ring_capacity = (source_rate as usize)
        .saturating_mul(channels)
        .saturating_mul(2)
        .max(8_192);
    let ring = ringbuf::HeapRb::<f32>::new(ring_capacity);
    let (mut audio_producer, mut audio_consumer) = ring.split();
    // cpal invokes this callback from the realtime audio path. Never format/log there:
    // tracing itself can allocate or contend with the IPC/UIA threads and turn one driver
    // glitch into a repeating overrun. Count errors here and emit a throttled summary in
    // the worker loop instead.
    let input_error_count = Arc::new(AtomicU64::new(0));
    let last_input_error = Arc::new(std::sync::Mutex::new(String::new()));
    let err_count_f32 = Arc::clone(&input_error_count);
    let err_count_i16 = Arc::clone(&input_error_count);
    let last_err_f32 = Arc::clone(&last_input_error);
    let last_err_i16 = Arc::clone(&last_input_error);
    let stream = match sample_format {
        SampleFormat::F32 => {
            device.build_input_stream(
                stream_config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    // Lock-free copy only: no heap allocation or blocking in the realtime callback.
                    let _ = audio_producer.push_iter(data.iter().copied());
                },
                move |err| {
                    err_count_f32.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut slot) = last_err_f32.lock() {
                        *slot = err.to_string();
                    }
                },
                None,
            )
        }
        SampleFormat::I16 => {
            device.build_input_stream(
                stream_config,
                move |data: &[i16], _: &cpal::InputCallbackInfo| {
                    // Integer-to-float conversion is arithmetic-only and stays bounded per sample.
                    let _ = audio_producer
                        .push_iter(data.iter().map(|sample| *sample as f32 / i16::MAX as f32));
                },
                move |err| {
                    err_count_i16.fetch_add(1, Ordering::Relaxed);
                    if let Ok(mut slot) = last_err_i16.lock() {
                        *slot = err.to_string();
                    }
                },
                None,
            )
        }
        other => {
            return Err(AiError::InvalidConfig(format!(
                "unsupported microphone sample format: {other:?}"
            )))
        }
    }
    .map_err(|err| AiError::InvalidConfig(format!("microphone stream creation failed: {err}")))?;
    stream
        .play()
        .map_err(|err| AiError::InvalidConfig(format!("microphone stream start failed: {err}")))?;
    set_worker_error(shared, false, None, true);

    let mut stream_base_ts = now_ms();
    let pre_roll_capacity = (target_rate as usize / 2).max(1);
    let trailing_limit = target_rate as usize / 10;
    let mut pre_roll = VecDeque::with_capacity(pre_roll_capacity);
    let mut vad_speech_active = false;
    let mut trailing_silence_samples = 0_usize;
    let mut interleaved = Vec::with_capacity((source_rate as usize / 10).max(channels));
    while !stop.load(Ordering::SeqCst) {
        interleaved.clear();
        while let Some(sample) = audio_consumer.try_pop() {
            interleaved.push(sample);
        }
        if interleaved.is_empty() {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        }
        {
            let input_errors = input_error_count.swap(0, Ordering::Relaxed);
            if input_errors > 0 {
                let detail = last_input_error
                    .lock()
                    .map(|slot| slot.clone())
                    .unwrap_or_default();
                tracing::warn!(count = input_errors, error = %detail, "microphone input stream errors");
            }
            let samples = resample_mono_linear(&interleaved, channels, source_rate, target_rate);
            if samples.is_empty() {
                continue;
            }
            if let Some(vad) = vad.as_mut() {
                // Silero runs continuously because it is orders of magnitude cheaper than
                // transducer decoding. The recognizer only sees a small pre-roll plus speech
                // and trailing silence, so idle browsing costs no ASR inference or tokens.
                if !vad_speech_active {
                    pre_roll.extend(samples.iter().copied());
                    while pre_roll.len() > pre_roll_capacity {
                        pre_roll.pop_front();
                    }
                }
                // Drain completed VAD segments to bound sherpa's internal queue. The live
                // detected flag plus our pre-roll is what feeds low-latency streaming ASR.
                let completed_segments = vad.push_audio(&samples);
                let vad_utterance_complete = !completed_segments.is_empty();
                if vad.detected() {
                    trailing_silence_samples = 0;
                    if !vad_speech_active {
                        vad_speech_active = true;
                        asr.reset();
                        let pre_roll_ms =
                            ((pre_roll.len() as u64) * 1000) / u64::from(target_rate.max(1));
                        stream_base_ts = now_ms().saturating_sub(pre_roll_ms);
                        let pending = pre_roll.drain(..).collect::<Vec<_>>();
                        if feed_asr_samples(&mut asr, shared, &mut stream_base_ts, &pending)? {
                            vad_speech_active = false;
                        }
                    } else if feed_asr_samples(&mut asr, shared, &mut stream_base_ts, &samples)? {
                        vad_speech_active = false;
                        trailing_silence_samples = 0;
                    }
                } else if vad_speech_active {
                    let sherpa_endpoint =
                        feed_asr_samples(&mut asr, shared, &mut stream_base_ts, &samples)?;
                    if sherpa_endpoint {
                        vad_speech_active = false;
                        trailing_silence_samples = 0;
                    } else if vad_utterance_complete {
                        // Silero has already applied its min-silence hangover before emitting a
                        // completed segment. Finalize immediately at that VAD boundary rather than
                        // adding another fixed trailing-silence delay to the model-trigger path.
                        let vad_boundary_ts = now_ms();
                        let final_events = asr.finish_input()?;
                        shift_and_push_asr_events(
                            shared,
                            stream_base_ts,
                            final_events,
                            Some(vad_boundary_ts),
                        );
                        vad_speech_active = false;
                        trailing_silence_samples = 0;
                        asr.reset();
                        stream_base_ts = now_ms();
                        pre_roll.clear();
                    } else {
                        trailing_silence_samples += samples.len();
                        if trailing_silence_samples >= trailing_limit {
                            // Safety net for VAD implementations that expose detected=false but no
                            // completed segment object. This is intentionally short because the
                            // configured VAD min-silence interval has already been consumed.
                            let final_events = asr.finish_input()?;
                            let vad_boundary_ts = now_ms();
                            shift_and_push_asr_events(
                                shared,
                                stream_base_ts,
                                final_events,
                                Some(vad_boundary_ts),
                            );
                            vad_speech_active = false;
                            trailing_silence_samples = 0;
                            asr.reset();
                            stream_base_ts = now_ms();
                            pre_roll.clear();
                        }
                    }
                }
            } else if feed_asr_samples(&mut asr, shared, &mut stream_base_ts, &samples)? {
                // Continuous fallback preserves previous behavior when the VAD model is absent.
            }
        }
    }
    drop(stream);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rle_roundtrip_shape_and_counts() {
        let mask = SegmentationMask {
            width: 4,
            height: 1,
            probabilities: vec![0.0, 1.0, 1.0, 0.0],
            predicted_iou: 0.8,
        };
        let rle = encode_mask_rle(&mask, 0.5);
        assert_eq!(rle.counts, vec![1, 2, 1]);
        assert_eq!(rle.foreground_pixels, 2);
    }

    #[test]
    fn resampler_downmixes_and_downsamples() {
        let out = resample_mono_linear(&[1.0, -1.0, 1.0, -1.0], 2, 48_000, 16_000);
        assert_eq!(out.len(), 1);
        assert!((out[0] - 0.0).abs() < 1e-6);
        let impulse = resample_mono_linear(&[0.0, 1.0, 0.0, 0.0], 1, 4, 2);
        assert_eq!(impulse.len(), 2);
    }
}
