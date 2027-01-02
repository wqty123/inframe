//! Runtime-facing multimodal AI service.
//!
//! The heavy inference primitives live in `ai.rs`; this module owns their lifecycle inside
//! the Windows daemon: microphone capture for sherpa-onnx deictic timing, bounded event
//! queues, and lazy screen-understanding sessions. Webcam gaze was removed per issue #65:
//! screen-coordinate gaze estimation is owned by the upstream EyeTrax python sidecar.

#[cfg(windows)]
use crate::ai::SherpaStreamingAsr;
use rubato::{Resampler as _, SincFixedIn, SincInterpolationParameters, SincInterpolationType, WindowFunction};
use crate::ai::{
    load_sherpa_api, AsrWordEvent, DesktopElement, ImageFrame, MobileSam,
    MobileSamConfig, OmniParserConfig, OmniParserDetector, OnnxRuntimeConfig, OnnxRuntimeHost,
    PixelFormat, PointPrompt, SegmentationMask, SegmentationMaskLowRes, SherpaApi,
    SherpaAsrConfig, SherpaSileroVadConfig,
};
#[cfg(windows)]
use crate::ai::{AiError, AiResult};
#[cfg(windows)]
use crate::ai::SherpaSileroVad;
use serde::{Deserialize, Serialize};
use std::collections::VecDeque;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
#[cfg(windows)]
use std::time::Duration;

#[cfg(windows)]
use crate::overlay::now_ms;

#[cfg(windows)]
const MAX_BUFFERED_ASR_EVENTS: usize = 256;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiServiceConfig {
    pub onnx: OnnxRuntimeConfig,
    pub model_dir: Option<PathBuf>,
    pub enable_asr: bool,
    pub enable_vision: bool,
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

/// Canonical default model filenames shared with the public vision config defaults
/// in `ai/vision.rs`. These constants are deliberately named/asserted in tests so
/// the service defaults cannot drift from the documented model layout again.
pub(crate) const DEFAULT_VAD_MODEL_FILE: &str = "silero-vad.onnx";
pub(crate) const DEFAULT_MOBILE_SAM_ENCODER_FILE: &str = "mobile_sam_image_encoder.onnx";
pub(crate) const DEFAULT_OMNIPARSER_MODEL_FILE: &str = "omniparser_icon_detect.onnx";

impl AiServiceConfig {
    /// Reads model paths and feature switches from the daemon environment. Feature switches
    /// default to enabled when their required model files exist; explicit `*_ENABLED=0/1`
    /// values always win. This keeps a model-less daemon useful for overlay/UIA/OCR while
    /// making a provisioned Windows host end-to-end without code changes.
    pub fn from_env() -> Self {
        let model_dir = std::env::var_os("NEWTYPE_MODEL_DIR").map(PathBuf::from);
        let asr = SherpaAsrConfig {
            library_path: std::env::var_os(crate::ai::SHERPA_LIBRARY_ENV)
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "sherpa-onnx-c-api.dll")),
            encoder_path: std::env::var_os("NEWTYPE_ASR_ENCODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "encoder.onnx")),
            decoder_path: std::env::var_os("NEWTYPE_ASR_DECODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "decoder.onnx")),
            joiner_path: std::env::var_os("NEWTYPE_ASR_JOINER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "joiner.onnx")),
            tokens_path: std::env::var_os("NEWTYPE_ASR_TOKENS")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "tokens.txt")),
            provider: std::env::var("NEWTYPE_ASR_PROVIDER")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| SherpaAsrConfig::default().provider),
            ..SherpaAsrConfig::default()
        };
        let vad = SherpaSileroVadConfig {
            model_path: std::env::var_os("NEWTYPE_VAD_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), DEFAULT_VAD_MODEL_FILE)),
            provider: std::env::var("NEWTYPE_ASR_PROVIDER")
                .ok()
                .filter(|value| !value.trim().is_empty())
                .unwrap_or_else(|| SherpaSileroVadConfig::default().provider),
            ..SherpaSileroVadConfig::default()
        };
        let mobile_sam = MobileSamConfig {
            encoder_path: std::env::var_os("NEWTYPE_MOBILESAM_ENCODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), DEFAULT_MOBILE_SAM_ENCODER_FILE)),
            decoder_path: std::env::var_os("NEWTYPE_MOBILESAM_DECODER")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), "mobilesam.decoder.onnx")),
            ..MobileSamConfig::default()
        };
        let omni_parser = OmniParserConfig {
            model_path: std::env::var_os("NEWTYPE_OMNIPARSER_MODEL")
                .map(PathBuf::from)
                .unwrap_or_else(|| model_path(model_dir.as_ref(), DEFAULT_OMNIPARSER_MODEL_FILE)),
            ..OmniParserConfig::default()
        };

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
            enable_asr: env_truthy("NEWTYPE_ASR_ENABLED").unwrap_or(asr_models_present),
            enable_vision: env_truthy("NEWTYPE_VISION_ENABLED").unwrap_or(vision_models_present),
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
    pub asr_enabled: bool,
    pub asr_running: bool,
    pub vision_enabled: bool,
    pub buffered_asr_events: usize,
    pub last_asr_ts_ms: Option<u64>,
    pub last_onnx_error: Option<String>,
    pub last_asr_error: Option<String>,
    pub last_vision_error: Option<String>,
    /// #374: same zero-focus `tsfHost` diagnostic contract as `observe.tsfHost`;
    /// `AiService::status` attaches a fresh snapshot to every `layer1.ai.status`
    /// reply. Optional only so older callers can still construct a bare status.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tsf_host: Option<crate::protocol::SpatialInkImeStatus>,
}

#[derive(Debug)]
struct AiSharedState {
    status: AiStatus,
    asr_events: VecDeque<AsrWordEvent>,
}

impl Default for AiSharedState {
    fn default() -> Self {
        Self {
            status: AiStatus::default(),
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

/// Downmix interleaved audio to mono and resample with the rubato crate's windowed-sinc
/// interpolator (issue #66: no hand-rolled linear resampling — linear interpolation acts
/// as a poor anti-aliasing filter and corrupts speech features at 48kHz -> 16kHz).
pub fn resample_mono(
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
    if source_rate == target_rate || mono.len() < 4 {
        return mono;
    }
    let params = SincInterpolationParameters {
        sinc_len: 64,
        f_cutoff: 0.95,
        interpolation: SincInterpolationType::Linear,
        oversampling_factor: 128,
        window: WindowFunction::BlackmanHarris2,
    };
    let ratio = target_rate as f64 / source_rate as f64;
    let mut resampler = match SincFixedIn::<f32>::new(ratio, 2.0, params, mono.len(), 1) {
        Ok(resampler) => resampler,
        Err(_) => return mono,
    };
    let waves = vec![mono];
    match resampler.process(&waves, None) {
        Ok(mut out) => out.pop().map(|mut channel| {
            // rubato appends filter-tail frames; trim to the nominal output length.
            let nominal = ((frame_count as f64) * ratio).round() as usize;
            channel.truncate(nominal.max(1));
            channel
        }).unwrap_or_default(),
        Err(_) => Vec::new(),
    }
}



/// Persistent streaming sinc resampler (issue #67 P1): constructing a SincFixedIn per
/// 5ms audio block both thrashes the allocator and breaks filter phase continuity at
/// block boundaries (audible crackle). Input accumulates into a pending buffer and is
/// processed in fixed-size blocks, so the filter state survives across calls.
pub struct StreamingResampler {
    resampler: Option<SincFixedIn<f32>>,
    ratio: f64,
    input_block: usize,
    pending: Vec<f32>,
}

impl StreamingResampler {
    pub fn new(source_rate: u32, target_rate: u32) -> Self {
        let input_block = (source_rate as usize / 100).max(64); // ~10ms blocks
        let resampler = if source_rate == target_rate {
            None
        } else {
            let params = SincInterpolationParameters {
                sinc_len: 64,
                f_cutoff: 0.95,
                interpolation: SincInterpolationType::Linear,
                oversampling_factor: 128,
                window: WindowFunction::BlackmanHarris2,
            };
            SincFixedIn::<f32>::new(
                target_rate as f64 / source_rate as f64,
                2.0,
                params,
                input_block,
                1,
            )
            .ok()
        };
        Self {
            resampler,
            ratio: target_rate as f64 / source_rate.max(1) as f64,
            input_block,
            pending: Vec::new(),
        }
    }

    /// Feed mono samples; returns whatever complete output frames are available now.
    /// Input shorter than one block is buffered for the next call instead of forcing a
    /// short final block through a mismatched filter configuration.
    pub fn push(&mut self, mono: &[f32]) -> Vec<f32> {
        let Some(resampler) = self.resampler.as_mut() else {
            return mono.to_vec();
        };
        self.pending.extend_from_slice(mono);
        let mut out = Vec::with_capacity((mono.len() as f64 * self.ratio) as usize + 8);
        while self.pending.len() >= self.input_block {
            let block: Vec<f32> = self.pending.drain(..self.input_block).collect();
            let waves = vec![block];
            match resampler.process(&waves, None) {
                Ok(mut processed) => {
                    if let Some(channel) = processed.pop() {
                        out.extend_from_slice(&channel);
                    }
                }
                Err(_) => break,
            }
        }
        out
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
    /// LRU cache of encoded ROI embeddings as shared Arcs (issue #106): the encoder
    /// pass is ~95% of segment cost (80-150ms); repeat point prompts on the same
    /// PDF figure decode in <5ms without cloning the ~4MB embedding.
    sam_embedding_cache: Mutex<SamEmbeddingCache>,
    /// Monotonic generation for latest-wins prewarm (issue #106): a slow prewarm
    /// that was superseded by a newer request must not publish its stale embedding.
    prewarm_generation: AtomicU64,
    omni_parser: Mutex<Option<OmniParserDetector>>,
}

/// Content-addressed identity for a cached embedding. The frame pixels are hashed
/// (FNV-1a) and combined with dimensions + the requested ROI: equivalent to
/// `(frame_seq, roi)` for cache hits, without requiring the IPC layer to plumb a
/// frame sequence through the prewarm API.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct SamEmbeddingKey {
    hash: u64,
    width: u32,
    height: u32,
    roi: Option<(i32, i32, i32, i32)>,
}

impl SamEmbeddingKey {
    fn new(hash: u64, width: u32, height: u32, roi: Option<crate::protocol::Rect>) -> Self {
        Self {
            hash,
            width,
            height,
            roi: roi.map(|r| (r.x, r.y, r.width, r.height)),
        }
    }
}

type SamEmbeddingRef = Arc<crate::ai::vision::SamImageEmbedding>;

/// Small bounded true-LRU for SAM embeddings (capacity 4 ≈ 16MB worst case).
struct SamEmbeddingCache {
    capacity: usize,
    entries: Vec<(SamEmbeddingKey, SamEmbeddingRef)>,
}

impl SamEmbeddingCache {
    fn new(capacity: usize) -> Self {
        Self { capacity: capacity.max(1), entries: Vec::new() }
    }

    fn get(&mut self, key: &SamEmbeddingKey) -> Option<SamEmbeddingRef> {
        let index = self.entries.iter().position(|(candidate, _)| candidate == key)?;
        let entry = self.entries.remove(index);
        let value = Arc::clone(&entry.1);
        self.entries.push(entry);
        Some(value)
    }

    fn insert(&mut self, key: SamEmbeddingKey, value: SamEmbeddingRef) {
        if let Some(index) = self.entries.iter().position(|(candidate, _)| *candidate == key) {
            self.entries.remove(index);
        }
        while self.entries.len() >= self.capacity {
            self.entries.remove(0);
        }
        self.entries.push((key, value));
    }
}

impl AiService {
    pub fn start(config: AiServiceConfig) -> Self {
        let shared = Arc::new(Mutex::new(AiSharedState::default()));
        let stop = Arc::new(AtomicBool::new(false));
        let needs_onnx = config.enable_vision;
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
            state.status.asr_enabled = config.enable_asr;
            state.status.vision_enabled = config.enable_vision;
        }

        let service = Self {
            config: config.clone(),
            runtime,
            sherpa_api,
            shared,
            stop,
            workers: Mutex::new(Vec::new()),
            mobile_sam: Mutex::new(None),
            sam_embedding_cache: Mutex::new(SamEmbeddingCache::new(4)),
            prewarm_generation: AtomicU64::new(0),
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
        if self.config.enable_asr {
            if let Some(api) = self.sherpa_api {
                let config = self.config.clone();
                let shared = self.shared.clone();
                let stop = self.stop.clone();
                workers.push(
                    std::thread::Builder::new()
                        .name("newtype-asr-worker".into())
                        .spawn(move || {
                            asr_worker_loop(config, api, shared, stop);
                        })
                        .expect("spawn newtype-asr-worker thread"),
                );
            } else if let Ok(mut state) = self.shared.lock() {
                state
                    .status
                    .last_asr_error
                    .get_or_insert_with(|| "ASR is enabled but sherpa-onnx did not load".into());
            }
        }
    }

    pub fn status(&self) -> AiStatus {
        let mut status = self
            .shared
            .lock()
            .map(|state| state.status.clone())
            .unwrap_or_default();
        #[cfg(windows)]
        {
            status.tsf_host = crate::tsf_host::host_status_snapshot();
        }
        #[cfg(not(windows))]
        {
            status.tsf_host = Some(crate::protocol::SpatialInkImeStatus::unsupported_platform());
        }
        status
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
    /// Gaze-prewarm (issue #89 P2, original #85 Upgrade A): when the user's gaze
    /// fixates, the runtime calls this with the ROI it will later segment. The
    /// expensive ViT encoder pass runs NOW in the background; the later segment
    /// call hits the embedding cache and only pays the <5ms decoder.
    pub fn prewarm_roi_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
        roi: Option<crate::protocol::Rect>,
    ) -> Result<(), String> {
        if !self.config.enable_vision {
            return Ok(());
        }
        let runtime = match self.runtime.as_ref() {
            Some(runtime) => runtime,
            None => return Ok(()),
        };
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
        let frame = if let Some(crop) = cropped.as_ref() {
            ImageFrame {
                width: crop.width,
                height: crop.height,
                format: crop.format,
                pixels: crop.pixels.as_slice(),
            }
        } else {
            ImageFrame {
                width,
                height,
                format: PixelFormat::Bgra8,
                pixels: bgra,
            }
        };
        let mut hash = 0xcbf29ce484222325_u64;
        for byte in frame.pixels {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        let key = SamEmbeddingKey::new(hash, frame.width, frame.height, roi);
        let already_cached = self
            .sam_embedding_cache
            .lock()
            .ok()
            .and_then(|mut cache| cache.get(&key))
            .is_some();
        if already_cached {
            return Ok(());
        }
        // Latest-wins prewarm (issue #106): never block the segment path on a busy
        // SAM session, and skip work that a newer request has already superseded.
        let generation = self.prewarm_generation.fetch_add(1, Ordering::AcqRel) + 1;
        let mut guard = match self.mobile_sam.try_lock() {
            Ok(guard) => guard,
            Err(std::sync::TryLockError::WouldBlock) => return Ok(()),
            Err(std::sync::TryLockError::Poisoned(_)) => {
                return Err("MobileSAM mutex poisoned".to_string())
            }
        };
        if self.prewarm_generation.load(Ordering::Acquire) != generation {
            return Ok(());
        }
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
        if self.prewarm_generation.load(Ordering::Acquire) == generation {
            if let Ok(mut cache) = self.sam_embedding_cache.lock() {
                cache.insert(key, Arc::new(embedding));
            }
        }
        Ok(())
    }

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
        let (cropped, prompt_x, prompt_y, origin_x, origin_y) =
            prepare_point_segment_frame(width, height, bgra, x, y, roi)?;
        let frame = match cropped.as_ref() {
            Some(crop) => crop.as_frame(),
            None => ImageFrame {
                width,
                height,
                format: PixelFormat::Bgra8,
                pixels: bgra,
            },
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
        let embedding = self.sam_embedding_for_frame(sam, frame, roi)?;
        let mask = sam
            .segment_point(
                embedding.as_ref(),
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

    /// Contour-first point segmentation (issue #149 Proposal 25).
    ///
    /// Same ROI crop, embedding cache and MobileSAM decoder as
    /// [`Self::segment_point_roi_bgra`], but thresholds in the decoder's native
    /// 256x256 mask space and extracts the tight bbox + subpixel contours there.
    /// The caller projects them to screen space with
    /// [`SegmentationMaskLowRes::screen_contours`]. No full-frame f32 mask is
    /// allocated, so a 4K click skips the 33.2 MB bilinear upsample.
    #[allow(clippy::too_many_arguments)]
    pub fn segment_point_low_res_roi_bgra(
        &self,
        width: u32,
        height: u32,
        bgra: &[u8],
        x: f32,
        y: f32,
        threshold: Option<f32>,
        roi: Option<crate::protocol::Rect>,
    ) -> Result<SegmentationMaskLowRes, String> {
        if !self.config.enable_vision {
            return Err("vision AI is disabled or its models are not provisioned".into());
        }
        let runtime = self
            .runtime
            .as_ref()
            .ok_or_else(|| "shared ONNX Runtime host is not loaded".to_string())?;
        let (cropped, prompt_x, prompt_y, origin_x, origin_y) =
            prepare_point_segment_frame(width, height, bgra, x, y, roi)?;
        let frame = match cropped.as_ref() {
            Some(crop) => crop.as_frame(),
            None => ImageFrame {
                width,
                height,
                format: PixelFormat::Bgra8,
                pixels: bgra,
            },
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
        let embedding = self.sam_embedding_for_frame(sam, frame, roi)?;
        let mut mask = sam
            .segment_point_low_res(
                embedding.as_ref(),
                PointPrompt {
                    x: prompt_x,
                    y: prompt_y,
                },
                threshold.unwrap_or(0.0),
            )
            .map_err(|err| {
                self.record_vision_error(err.to_string());
                err.to_string()
            })?;
        mask.origin_x = origin_x;
        mask.origin_y = origin_y;
        Ok(mask)
    }

    /// Returns the (possibly cached) MobileSAM image embedding for an already
    /// prepared frame. Shared by the legacy full-mask path and the low-resolution
    /// contour fast path so both use the same cache key and encoder cost.
    fn sam_embedding_for_frame(
        &self,
        sam: &mut MobileSam,
        frame: ImageFrame<'_>,
        roi: Option<crate::protocol::Rect>,
    ) -> Result<Arc<crate::ai::vision::SamImageEmbedding>, String> {
        let mut hash = 0xcbf29ce484222325_u64;
        for byte in frame.pixels {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x100000001b3);
        }
        let key = SamEmbeddingKey::new(hash, frame.width, frame.height, roi);
        let cache_hit = self
            .sam_embedding_cache
            .lock()
            .ok()
            .and_then(|mut cache| cache.get(&key));
        match cache_hit {
            Some(embedding) => Ok(embedding),
            None => {
                let embedding = sam.encode_image(frame).map_err(|err| {
                    self.record_vision_error(err.to_string());
                    err.to_string()
                })?;
                let embedding = Arc::new(embedding);
                if let Ok(mut cache) = self.sam_embedding_cache.lock() {
                    cache.insert(key, Arc::clone(&embedding));
                }
                Ok(embedding)
            }
        }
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


/// Crops the optional ROI and translates the point prompt into frame-local pixel
/// coordinates. Returns the owned crop (`None` for a full-frame request), the local
/// prompt and the ROI origin. Both point-segmentation paths share this so their
/// prompt/origin mapping cannot drift apart.
fn prepare_point_segment_frame(
    width: u32,
    height: u32,
    bgra: &[u8],
    x: f32,
    y: f32,
    roi: Option<crate::protocol::Rect>,
) -> Result<(Option<crate::ai::OwnedImageFrame>, f32, f32, i32, i32), String> {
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
    if let (Some(crop), Some(roi)) = (cropped.as_ref(), roi) {
        let prompt_x = (x - roi.x as f32).clamp(0.0, crop.width.saturating_sub(1) as f32);
        let prompt_y = (y - roi.y as f32).clamp(0.0, crop.height.saturating_sub(1) as f32);
        Ok((cropped, prompt_x, prompt_y, roi.x, roi.y))
    } else {
        Ok((cropped, x, y, 0, 0))
    }
}

/// Count of low-resolution mask pixels at or above the mask threshold. This is the
/// contour fast path's equivalent of the legacy full-resolution `foreground_pixels`.
pub fn low_res_foreground_pixels(mask: &SegmentationMaskLowRes) -> u32 {
    mask.probabilities
        .iter()
        .filter(|value| **value >= mask.threshold)
        .count() as u32
}

/// Projects the normalized low-resolution `tightBbox` to an absolute screen-space
/// rectangle through the same letterbox inverse used by `screen_contours`. The
/// floor/ceil rounding yields a conservative integer `Rect` enclosing the bbox.
/// Returns `None` when the low-res mask has no foreground bbox.
pub fn low_res_tight_screen_bounds(mask: &SegmentationMaskLowRes) -> Option<crate::protocol::Rect> {
    let bbox = mask.tight_bbox?;
    let mapping = crate::ai::vision::LowResMaskMapping::from_mask(mask);
    let width = mask.width.max(1) as f32;
    let height = mask.height.max(1) as f32;
    let (min_x, min_y) = mapping.screen_point(bbox.min_x * width, bbox.min_y * height);
    let (max_x, max_y) = mapping.screen_point(bbox.max_x * width, bbox.max_y * height);
    let left = min_x.floor() as i32;
    let top = min_y.floor() as i32;
    let right = max_x.ceil() as i32;
    let bottom = max_y.ceil() as i32;
    Some(crate::protocol::Rect {
        x: mask.origin_x.saturating_add(left),
        y: mask.origin_y.saturating_add(top),
        width: (right - left).max(1),
        height: (bottom - top).max(1),
    })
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
    error: Option<String>,
    running: bool,
) {
    if let Ok(mut state) = shared.lock() {
        state.status.last_asr_error = error;
        state.status.asr_running = running;
    }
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
                set_worker_error(&shared, Some(err.to_string()), false);
                std::thread::sleep(Duration::from_millis(2_000));
            }
        }
    }
    set_worker_error(&shared, None, false);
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
    let vad_enabled = env_truthy("NEWTYPE_VAD_ENABLED").unwrap_or(true);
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
    let buffer_frames = std::env::var("NEWTYPE_MIC_BUFFER_FRAMES")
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
    let err_count_f32 = Arc::clone(&input_error_count);
    let err_count_i16 = Arc::clone(&input_error_count);
    let stream = match sample_format {
        SampleFormat::F32 => {
            device.build_input_stream(
                stream_config,
                move |data: &[f32], _: &cpal::InputCallbackInfo| {
                    // Lock-free copy only: no heap allocation or blocking in the realtime callback.
                    let _ = audio_producer.push_iter(data.iter().copied());
                },
                move |err| {
                    // Realtime error callback (issue #106): atomic increment only —
                    // no mutex lock or error-string allocation on the audio thread.
                    let _ = err;
                    err_count_f32.fetch_add(1, Ordering::Relaxed);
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
                    let _ = err;
                    err_count_i16.fetch_add(1, Ordering::Relaxed);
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
    set_worker_error(shared, None, true);

    let mut stream_base_ts = now_ms();
    let pre_roll_capacity = (target_rate as usize / 2).max(1);
    let trailing_limit = target_rate as usize / 10;
    let mut pre_roll = VecDeque::with_capacity(pre_roll_capacity);
    let mut vad_speech_active = false;
    let mut trailing_silence_samples = 0_usize;
    let mut interleaved = Vec::with_capacity((source_rate as usize / 10).max(channels));
    let mut streaming_resampler = StreamingResampler::new(source_rate, target_rate);
    // Consecutive iterations that observed input stream errors. A wedged or
    // invalidated device (headphone unplug, bluetooth switch) reports errors
    // forever — erroring out hands control to asr_worker_loop, which rebuilds
    // the stream against the new default device (issue #85).
    let mut error_streak = 0_u32;
    while !stop.load(Ordering::SeqCst) {
        // Hot-plug detection (issue #106): check the error counter BEFORE the
        // frame_count == 0 early-continue. A lost/invalidated device stops delivering
        // frames, so the old ordering made error_streak unreachable and the worker
        // spun forever instead of rebinding to the new default microphone.
        let input_errors = input_error_count.swap(0, Ordering::Relaxed);
        if input_errors > 0 {
            error_streak = error_streak.saturating_add(1);
            tracing::warn!(count = input_errors, "microphone input stream errors");
            if error_streak >= 5 {
                return Err(AiError::InvalidConfig(format!(
                    "microphone input device lost ({input_errors} stream errors; streak {error_streak}); rebinding default input"
                )));
            }
        }
        // Drain new samples into the persistent buffer WITHOUT clearing it
        // first (issue #85): clearing after a non-aligned length silently
        // dropped the tail sample and permanently phase-shifted L/R channels
        // by half a frame on multi-channel microphones. Only whole frames are
        // consumed; the partial tail carries into the next iteration.
        while let Some(sample) = audio_consumer.try_pop() {
            interleaved.push(sample);
        }
        let frame_count = interleaved.len() / channels;
        if frame_count == 0 {
            std::thread::sleep(Duration::from_millis(5));
            continue;
        }
        if input_errors == 0 {
            error_streak = 0;
        }
        {
            let consumed = frame_count * channels;
            let mut mono = Vec::with_capacity(frame_count);
            for frame in 0..frame_count {
                let mut sum = 0.0f32;
                for channel in 0..channels {
                    sum += interleaved[frame * channels + channel];
                }
                mono.push(sum / channels as f32);
            }
            interleaved.drain(..consumed);
            let samples = streaming_resampler.push(&mono);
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
        // Use a realistic 10ms block: the sinc filter is 64 taps wide, so tiny input
        // vectors are dominated by filter delay and do not have a nominal-length output.
        let stereo = [1.0, -1.0].repeat(480);
        let out = resample_mono(&stereo, 2, 48_000, 16_000);
        assert!(!out.is_empty());
        assert!(out.len() < stereo.len() / 2);
        assert!(out.iter().all(|sample| sample.abs() < 1e-6));

        let mut mono = vec![0.0; 480];
        mono[120] = 1.0;
        let impulse = resample_mono(&mono, 1, 48_000, 16_000);
        assert!(!impulse.is_empty());
        assert!(impulse.len() < mono.len());
    }

    #[test]
    fn streaming_resampler_buffers_partial_blocks_across_calls() {
        let mut resampler = StreamingResampler::new(48_000, 16_000);
        assert!(resampler.push(&vec![0.0; 100]).is_empty());
        let first = resampler.push(&vec![0.0; 380]);
        assert!(!first.is_empty());
        let second = resampler.push(&vec![0.0; 480]);
        assert!(!second.is_empty());
    }

    fn low_res_mask_for_bounds_test(
        tight_bbox: Option<crate::ai::TightBbox>,
    ) -> SegmentationMaskLowRes {
        SegmentationMaskLowRes {
            width: 256,
            height: 256,
            probabilities: vec![0.0; 256 * 256],
            predicted_iou: 0.9,
            threshold: 0.5,
            original_width: 1920,
            original_height: 1080,
            resized_width: 1024,
            resized_height: 576,
            origin_x: 10,
            origin_y: 20,
            tight_bbox,
            contours: Vec::new(),
        }
    }

    #[test]
    fn prepare_point_segment_frame_crops_roi_and_clamps_prompt() {
        let bgra = vec![0u8; 4 * 4 * 4];
        let roi = crate::protocol::Rect { x: 1, y: 1, width: 2, height: 2 };
        let (crop, prompt_x, prompt_y, origin_x, origin_y) =
            prepare_point_segment_frame(4, 4, &bgra, 100.0, -5.0, Some(roi)).unwrap();
        let crop = crop.expect("roi crop");
        assert_eq!((crop.width, crop.height), (2, 2));
        assert_eq!((prompt_x, prompt_y), (1.0, 0.0)); // clamped to crop-local bounds
        assert_eq!((origin_x, origin_y), (1, 1));
        let (crop, prompt_x, prompt_y, origin_x, origin_y) =
            prepare_point_segment_frame(4, 4, &bgra, 2.5, 3.5, None).unwrap();
        assert!(crop.is_none());
        assert_eq!((prompt_x, prompt_y, origin_x, origin_y), (2.5, 3.5, 0, 0));
    }

    #[test]
    fn low_res_tight_bbox_maps_through_letterbox_and_roi_origin() {
        let bbox = crate::ai::TightBbox {
            min_x: 0.25,
            min_y: 0.125,
            max_x: 0.75,
            max_y: 0.875,
        };
        let mask = low_res_mask_for_bounds_test(Some(bbox));
        let bounds = low_res_tight_screen_bounds(&mask).expect("screen bounds");
        // 256 -> 1024x576 letterbox -> 1920x1080 frame, plus the (10,20) ROI origin.
        // f32 round-trip of 480 lands a hair below 480, so the conservative
        // floor/ceil rect starts one pixel earlier (489 = 10 + 479) and is 961 wide.
        assert_eq!(
            (bounds.x, bounds.y, bounds.width, bounds.height),
            (489, 155, 961, 810)
        );
        // An empty low-res mask has no tight bbox and therefore no screen bounds.
        let empty = low_res_mask_for_bounds_test(None);
        assert!(low_res_tight_screen_bounds(&empty).is_none());
    }

    #[test]
    fn low_res_foreground_pixels_counts_at_or_above_threshold() {
        let mut mask = low_res_mask_for_bounds_test(None);
        mask.probabilities = vec![0.0, 0.9, 0.5, 0.49];
        assert_eq!(low_res_foreground_pixels(&mask), 2);
    }

    #[test]
    fn service_defaults_use_the_same_onnx_filenames_as_vision_config_defaults() {
        let vad = SherpaSileroVadConfig::default();
        let mobile_sam = MobileSamConfig::default();
        let omniparser = OmniParserConfig::default();
        assert_eq!(vad.model_path, PathBuf::from(DEFAULT_VAD_MODEL_FILE));
        assert_eq!(
            mobile_sam.encoder_path,
            PathBuf::from(DEFAULT_MOBILE_SAM_ENCODER_FILE)
        );
        assert_eq!(omniparser.model_path, PathBuf::from(DEFAULT_OMNIPARSER_MODEL_FILE));
        assert_eq!(DEFAULT_VAD_MODEL_FILE, "silero-vad.onnx");
        assert_eq!(DEFAULT_MOBILE_SAM_ENCODER_FILE, "mobile_sam_image_encoder.onnx");
        assert_eq!(DEFAULT_OMNIPARSER_MODEL_FILE, "omniparser_icon_detect.onnx");
    }
}
