//! Local multimodal AI host for Inframe OS Layer 1.
//!
//! The module deliberately uses dynamic runtime loading: production deployments provide
//! `onnxruntime.dll` (with the DirectML EP) and `sherpa-onnx-c-api.dll` beside the daemon.
//! `OnnxRuntimeHost` is shared by OpenSeeFace, MobileSAM, and OmniParser sessions instead of
//! constructing one ONNX Runtime environment per model.

use libloading::Library;
use ort::environment::Environment;
use ort::ep::DirectML;
use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::collections::{HashSet, VecDeque};
use std::ffi::{c_char, c_float, c_int, CStr, CString};
use std::path::{Path, PathBuf};

pub const ONNXRUNTIME_DLL_ENV: &str = "INFRAME_ONNXRUNTIME_DLL";
pub const SHERPA_LIBRARY_ENV: &str = "INFRAME_SHERPA_ONNX_LIBRARY";

pub fn onnx_runtime_config_from_env() -> OnnxRuntimeConfig {
    OnnxRuntimeConfig {
        library_path: std::env::var_os(ONNXRUNTIME_DLL_ENV).map(PathBuf::from),
        device_id: std::env::var("INFRAME_DIRECTML_DEVICE_ID")
            .ok()
            .and_then(|value| value.parse::<i32>().ok()),
    }
}

pub type AiResult<T> = Result<T, AiError>;

#[derive(Debug)]
pub enum AiError {
    InvalidConfig(String),
    InvalidInput(String),
    OnnxRuntime(String),
    Sherpa(String),
    ModelOutput(String),
}

impl std::fmt::Display for AiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::InvalidConfig(message) => write!(f, "invalid AI configuration: {message}"),
            Self::InvalidInput(message) => write!(f, "invalid AI input: {message}"),
            Self::OnnxRuntime(message) => write!(f, "ONNX Runtime error: {message}"),
            Self::Sherpa(message) => write!(f, "sherpa-onnx error: {message}"),
            Self::ModelOutput(message) => write!(f, "unexpected model output: {message}"),
        }
    }
}

impl std::error::Error for AiError {}

impl From<ort::Error> for AiError {
    fn from(value: ort::Error) -> Self {
        Self::OnnxRuntime(value.to_string())
    }
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OnnxRuntimeConfig {
    /// Path to an ONNX Runtime DLL built with DirectML. Defaults to `onnxruntime.dll`.
    pub library_path: Option<PathBuf>,
    /// DirectML adapter index. `None` lets DirectML choose according to its device filter.
    pub device_id: Option<i32>,
}

/// Process-wide ONNX Runtime host shared by all local vision models.
pub struct OnnxRuntimeHost {
    environment: Environment,
}

impl OnnxRuntimeHost {
    pub fn create(config: &OnnxRuntimeConfig) -> AiResult<Self> {
        let builder = match &config.library_path {
            Some(path) => ort::init_from(path).map_err(|err| {
                AiError::OnnxRuntime(format!("failed to load {}: {err}", path.display()))
            })?,
            None => ort::init_from("onnxruntime.dll").map_err(|err| {
                AiError::OnnxRuntime(format!(
                    "failed to load onnxruntime.dll; set OnnxRuntimeConfig::library_path: {err}"
                ))
            })?,
        };
        let mut directml = DirectML::default();
        if let Some(device_id) = config.device_id {
            directml = directml.with_device_id(device_id);
        }
        let environment = builder
            .with_execution_providers([directml.build()])
            .build()
            .map_err(AiError::from)?;
        Ok(Self { environment })
    }

    pub fn create_session(&self, model_path: impl AsRef<Path>) -> AiResult<Session> {
        let model_path = model_path.as_ref();
        if !model_path.is_file() {
            return Err(AiError::InvalidConfig(format!(
                "ONNX model does not exist: {}",
                model_path.display()
            )));
        }
        Session::builder(&self.environment)?
            .commit_from_file(model_path)
            .map_err(AiError::from)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum PixelFormat {
    Rgb8,
    /// WGC commonly produces BGRA8; alpha is ignored rather than copied into model tensors.
    Bgra8,
}

impl PixelFormat {
    fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgb8 => 3,
            Self::Bgra8 => 4,
        }
    }

    fn rgb_at(self, pixels: &[u8], offset: usize) -> (u8, u8, u8) {
        match self {
            Self::Rgb8 => (pixels[offset], pixels[offset + 1], pixels[offset + 2]),
            Self::Bgra8 => (pixels[offset + 2], pixels[offset + 1], pixels[offset]),
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ImageFrame<'a> {
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    pub pixels: &'a [u8],
}

impl ImageFrame<'_> {
    fn validate(&self) -> AiResult<()> {
        let expected = self.width as usize * self.height as usize * self.format.bytes_per_pixel();
        if self.width == 0 || self.height == 0 || self.pixels.len() != expected {
            return Err(AiError::InvalidInput(format!(
                "{}x{} {:?} frame requires {expected} bytes, got {}",
                self.width,
                self.height,
                self.format,
                self.pixels.len()
            )));
        }
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ImageNormalization {
    pub mean: [f32; 3],
    pub std: [f32; 3],
}

impl ImageNormalization {
    pub const fn zero_to_one() -> Self {
        Self {
            mean: [0.0, 0.0, 0.0],
            std: [1.0, 1.0, 1.0],
        }
    }

    pub const fn imagenet() -> Self {
        Self {
            mean: [0.485, 0.456, 0.406],
            std: [0.229, 0.224, 0.225],
        }
    }

    fn validate(&self) -> AiResult<()> {
        if self
            .std
            .iter()
            .any(|value| *value == 0.0 || !value.is_finite())
            || self.mean.iter().any(|value| !value.is_finite())
        {
            return Err(AiError::InvalidConfig(
                "image normalization mean/std must be finite and std nonzero".into(),
            ));
        }
        Ok(())
    }
}

/// Nearest-neighbor NCHW float32 preprocessing. Color order, resize behavior, and normalization
/// are explicit because OpenSeeFace/MobileSAM/OmniParser exports do not share one convention.
pub fn preprocess_image_nchw(
    frame: ImageFrame<'_>,
    input_width: u32,
    input_height: u32,
    normalization: ImageNormalization,
) -> AiResult<Vec<f32>> {
    frame.validate()?;
    normalization.validate()?;
    if input_width == 0 || input_height == 0 {
        return Err(AiError::InvalidConfig(
            "model input dimensions must be nonzero".into(),
        ));
    }
    let bpp = frame.format.bytes_per_pixel();
    let mut out = vec![0.0f32; 3 * input_height as usize * input_width as usize];
    let plane = input_width as usize * input_height as usize;
    for y in 0..input_height as usize {
        let src_y = y * frame.height as usize / input_height as usize;
        for x in 0..input_width as usize {
            let src_x = x * frame.width as usize / input_width as usize;
            let src = (src_y * frame.width as usize + src_x) * bpp;
            let dst = y * input_width as usize + x;
            let (r, g, b) = frame.format.rgb_at(frame.pixels, src);
            for (channel, value) in [r, g, b].into_iter().enumerate() {
                out[channel * plane + dst] = (value as f32 / 255.0 - normalization.mean[channel])
                    / normalization.std[channel];
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Landmark {
    pub x_norm: f32,
    pub y_norm: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GazeSample {
    pub ts_ms: u64,
    /// Normalized screen coordinates in `[0, 1]`; `runtime` converts them to physical pixels.
    pub x_norm: f32,
    pub y_norm: f32,
    pub confidence: f32,
    pub sigma_px: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GazeCalibration {
    /// Affine projection from normalized eye-center features to normalized screen coordinates:
    /// `x_norm = a*xn + b*yn + tx`, `y_norm = c*xn + d*yn + ty`.
    pub a: f32,
    pub b: f32,
    pub tx: f32,
    pub c: f32,
    pub d: f32,
    pub ty: f32,
}

impl GazeCalibration {
    pub fn normalized_identity() -> Self {
        Self {
            a: 1.0,
            b: 0.0,
            tx: 0.0,
            c: 0.0,
            d: 1.0,
            ty: 0.0,
        }
    }

    pub fn apply(&self, x_norm: f32, y_norm: f32) -> (f32, f32) {
        (
            self.a * x_norm + self.b * y_norm + self.tx,
            self.c * x_norm + self.d * y_norm + self.ty,
        )
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GazeCalibrationPoint {
    /// Model-derived eye feature (for example normalized iris-center coordinates).
    pub eye_x_norm: f32,
    pub eye_y_norm: f32,
    /// Known normalized screen target shown during calibration.
    pub screen_x_norm: f32,
    pub screen_y_norm: f32,
}

/// Fits the affine calibration used by `OpenSeeFaceGaze` from at least three non-collinear
/// calibration points using ordinary least squares. Deployments can collect 5/9 points and keep
/// the resulting `GazeCalibration` in user-local storage.
pub fn fit_affine_gaze_calibration(points: &[GazeCalibrationPoint]) -> AiResult<GazeCalibration> {
    if points.len() < 3 {
        return Err(AiError::InvalidInput(
            "affine gaze calibration requires at least 3 points".into(),
        ));
    }
    let mut xtx = [[0.0f64; 3]; 3];
    let mut xtz_x = [0.0f64; 3];
    let mut xtz_y = [0.0f64; 3];
    for point in points {
        if !point.eye_x_norm.is_finite()
            || !point.eye_y_norm.is_finite()
            || !point.screen_x_norm.is_finite()
            || !point.screen_y_norm.is_finite()
        {
            return Err(AiError::InvalidInput(
                "gaze calibration points must be finite".into(),
            ));
        }
        let row = [point.eye_x_norm as f64, point.eye_y_norm as f64, 1.0];
        for i in 0..3 {
            for j in 0..3 {
                xtx[i][j] += row[i] * row[j];
            }
            xtz_x[i] += row[i] * point.screen_x_norm as f64;
            xtz_y[i] += row[i] * point.screen_y_norm as f64;
        }
    }
    let coeff_x = solve_3x3(xtx, xtz_x).ok_or_else(|| {
        AiError::InvalidInput("gaze calibration points are collinear or degenerate".into())
    })?;
    let coeff_y = solve_3x3(xtx, xtz_y).ok_or_else(|| {
        AiError::InvalidInput("gaze calibration points are collinear or degenerate".into())
    })?;
    Ok(GazeCalibration {
        a: coeff_x[0] as f32,
        b: coeff_x[1] as f32,
        tx: coeff_x[2] as f32,
        c: coeff_y[0] as f32,
        d: coeff_y[1] as f32,
        ty: coeff_y[2] as f32,
    })
}

fn solve_3x3(mut a: [[f64; 3]; 3], mut b: [f64; 3]) -> Option<[f64; 3]> {
    for column in 0..3 {
        let pivot = (column..3).max_by(|left, right| {
            a[*left][column]
                .abs()
                .partial_cmp(&a[*right][column].abs())
                .unwrap_or(std::cmp::Ordering::Equal)
        })?;
        if a[pivot][column].abs() < 1e-12 {
            return None;
        }
        a.swap(column, pivot);
        b.swap(column, pivot);
        let divisor = a[column][column];
        for item in &mut a[column] {
            *item /= divisor;
        }
        b[column] /= divisor;
        for row in 0..3 {
            if row == column {
                continue;
            }
            let factor = a[row][column];
            for inner in 0..3 {
                a[row][inner] -= factor * a[column][inner];
            }
            b[row] -= factor * b[column];
        }
    }
    Some(b)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSeeFaceConfig {
    pub model_path: PathBuf,
    pub input_width: u32,
    pub input_height: u32,
    pub normalization: ImageNormalization,
    /// Landmark indices used as the stable periocular/gaze center. If the selected OpenSeeFace
    /// export emits iris/pupil landmarks, configure those indices here; the contour default is
    /// only a compatibility fallback for common 68-point exports.
    pub eye_landmark_indices: Vec<usize>,
}

impl Default for OpenSeeFaceConfig {
    fn default() -> Self {
        Self {
            model_path: PathBuf::from("openseeface.onnx"),
            input_width: 224,
            input_height: 224,
            normalization: ImageNormalization::zero_to_one(),
            eye_landmark_indices: (36..=47).collect(),
        }
    }
}

/// OpenSeeFace ONNX inference plus calibrated screen projection.
///
/// The ONNX model supplies dense normalized facial landmarks; the calibrated affine projection
/// is intentionally explicit so deployments can use either a one-time gaze calibration or an
/// externally estimated homography without hard-coding a camera/display setup.
pub struct OpenSeeFaceGaze {
    session: Session,
    config: OpenSeeFaceConfig,
}

impl OpenSeeFaceGaze {
    pub fn create(runtime: &OnnxRuntimeHost, config: OpenSeeFaceConfig) -> AiResult<Self> {
        if config.eye_landmark_indices.is_empty() {
            return Err(AiError::InvalidConfig(
                "OpenSeeFace eye_landmark_indices cannot be empty".into(),
            ));
        }
        let session = runtime.create_session(&config.model_path)?;
        Ok(Self { session, config })
    }

    pub fn infer_landmarks(&mut self, frame: ImageFrame<'_>) -> AiResult<Vec<Landmark>> {
        let pixels = preprocess_image_nchw(
            frame,
            self.config.input_width,
            self.config.input_height,
            self.config.normalization,
        )?;
        let input = Tensor::from_array((
            vec![
                1_i64,
                3,
                self.config.input_height as i64,
                self.config.input_width as i64,
            ],
            pixels,
        ))?;
        let outputs = self.session.run(ort::inputs![input])?;
        let (_shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        if data.len() < 4 || data.len() % 2 != 0 {
            return Err(AiError::ModelOutput(format!(
                "OpenSeeFace landmark output must contain an even number of coordinates, got {}",
                data.len()
            )));
        }
        Ok(data
            .as_chunks::<2>()
            .0
            .iter()
            .map(|xy| {
                normalize_landmark(
                    xy[0],
                    xy[1],
                    self.config.input_width,
                    self.config.input_height,
                )
            })
            .collect())
    }

    pub fn infer_gaze(
        &mut self,
        frame: ImageFrame<'_>,
        calibration: GazeCalibration,
        ts_ms: u64,
    ) -> AiResult<GazeSample> {
        let landmarks = self.infer_landmarks(frame)?;
        let mut sx = 0.0f32;
        let mut sy = 0.0f32;
        let mut count = 0usize;
        for index in &self.config.eye_landmark_indices {
            if let Some(point) = landmarks.get(*index) {
                sx += point.x_norm;
                sy += point.y_norm;
                count += 1;
            }
        }
        if count == 0 {
            return Err(AiError::ModelOutput(
                "none of the configured OpenSeeFace eye landmarks exist".into(),
            ));
        }
        let x_norm = sx / count as f32;
        let y_norm = sy / count as f32;
        let (x, y) = calibration.apply(x_norm, y_norm);
        let confidence = if landmarks.is_empty() {
            0.0
        } else {
            (count as f32 / self.config.eye_landmark_indices.len() as f32).clamp(0.0, 1.0)
        };
        Ok(GazeSample {
            ts_ms,
            x_norm: x.clamp(0.0, 1.0),
            y_norm: y.clamp(0.0, 1.0),
            confidence,
            sigma_px: 24.0,
        })
    }
}

fn normalize_landmark(x: f32, y: f32, width: u32, height: u32) -> Landmark {
    // OpenSeeFace exports vary between normalized [0,1] coordinates and pixel coordinates.
    let x_norm = if x > 1.5 { x / width.max(1) as f32 } else { x };
    let y_norm = if y > 1.5 { y / height.max(1) as f32 } else { y };
    Landmark {
        x_norm: x_norm.clamp(0.0, 1.0),
        y_norm: y_norm.clamp(0.0, 1.0),
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrWordEvent {
    pub text: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub is_final: bool,
}

pub fn is_deictic_word(text: &str) -> bool {
    matches!(
        text.trim().to_ascii_lowercase().as_str(),
        "this" | "that" | "here" | "这个" | "那个" | "这里"
    )
}

fn clean_token(token: &str) -> String {
    token.replace('▁', " ").trim().to_string()
}

/// Extracts deictic phrases from sherpa token streams. This intentionally scans short token
/// windows because BPE/CJK tokenization does not map one-to-one to spoken deictic words.
pub fn extract_deictic_events(
    tokens: &[String],
    timestamps: &[f32],
    is_final: bool,
) -> Vec<AsrWordEvent> {
    let mut events = Vec::new();
    let mut occupied_until = 0usize;
    for start in 0..tokens.len() {
        if start < occupied_until {
            continue;
        }
        let mut phrase = String::new();
        let mut matched: Option<(String, usize)> = None;
        for (end, token) in tokens
            .iter()
            .enumerate()
            .take((start + 4).min(tokens.len()))
            .skip(start)
        {
            let part = clean_token(token);
            if part.is_empty() {
                continue;
            }
            if !phrase.is_empty()
                && phrase
                    .chars()
                    .last()
                    .is_some_and(|c| c.is_ascii_alphanumeric())
            {
                phrase.push(' ');
            }
            phrase.push_str(&part);
            let compact = phrase.replace(' ', "");
            let spaced = phrase.trim().to_string();
            if is_deictic_word(&compact) {
                matched = Some((compact, end));
            } else if is_deictic_word(&spaced) {
                matched = Some((spaced, end));
            }
        }
        if let Some((text, end)) = matched {
            let start_sec = timestamps.get(start).copied().unwrap_or_default();
            let end_sec = timestamps.get(end).copied().unwrap_or(start_sec);
            events.push(AsrWordEvent {
                text,
                start_ms: (start_sec * 1000.0).max(0.0) as u64,
                end_ms: (end_sec * 1000.0).max(0.0) as u64,
                is_final,
            });
            occupied_until = end + 1;
        }
    }
    events
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeicticBinding {
    pub phrase: String,
    pub spoken_ts_ms: u64,
    pub target_x_norm: f32,
    pub target_y_norm: f32,
    pub gaze_ts_ms: u64,
}

/// 200ms Eye-Voice Span resolver. It implements the documented `[t_word - 350ms, t_word]`
/// retrieval window with a default 200ms expected eye-lead and never invents a target if no gaze
/// sample exists in the evidence window.
pub struct DeicticTimeline {
    eye_voice_span_ms: u64,
    tolerance_ms: u64,
    gaze_samples: VecDeque<GazeSample>,
    capacity: usize,
}

impl Default for DeicticTimeline {
    fn default() -> Self {
        Self::new(200, 150, 1024)
    }
}

impl DeicticTimeline {
    pub fn new(eye_voice_span_ms: u64, tolerance_ms: u64, capacity: usize) -> Self {
        Self {
            eye_voice_span_ms,
            tolerance_ms,
            gaze_samples: VecDeque::new(),
            capacity: capacity.max(1),
        }
    }

    pub fn push_gaze(&mut self, sample: GazeSample) {
        if self.gaze_samples.len() == self.capacity {
            self.gaze_samples.pop_front();
        }
        self.gaze_samples.push_back(sample);
    }

    pub fn resolve_word(&self, word: &AsrWordEvent) -> Option<DeicticBinding> {
        if !is_deictic_word(&word.text) {
            return None;
        }
        let word_ts = word.end_ms;
        let window_start = word_ts.saturating_sub(self.eye_voice_span_ms + self.tolerance_ms);
        let sample = self
            .gaze_samples
            .iter()
            .filter(|sample| sample.ts_ms >= window_start && sample.ts_ms <= word_ts)
            .max_by_key(|sample| sample.ts_ms)?;
        Some(DeicticBinding {
            phrase: word.text.clone(),
            spoken_ts_ms: word_ts,
            target_x_norm: sample.x_norm,
            target_y_norm: sample.y_norm,
            gaze_ts_ms: sample.ts_ms,
        })
    }
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineTransducerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
    joiner: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineParaformerModelConfig {
    encoder: *const c_char,
    decoder: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineZipformer2CtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineNemoCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineToneCtcModelConfig {
    model: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysKaldiModelConfig {
    model_dir: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineModelConfig {
    transducer: SysOnlineTransducerModelConfig,
    paraformer: SysOnlineParaformerModelConfig,
    zipformer2_ctc: SysOnlineZipformer2CtcModelConfig,
    tokens: *const c_char,
    num_threads: c_int,
    provider: *const c_char,
    debug: c_int,
    model_type: *const c_char,
    modeling_unit: *const c_char,
    bpe_vocab: *const c_char,
    tokens_buf: *const u8,
    tokens_buf_size: c_int,
    nemo_ctc: SysOnlineNemoCtcModelConfig,
    t_one_ctc: SysOnlineToneCtcModelConfig,
    kaldi: SysKaldiModelConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysFeatureConfig {
    sample_rate: c_int,
    feature_dim: c_int,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineCtcFstDecoderConfig {
    graph: *const c_char,
    max_active: c_int,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysHomophoneReplacerConfig {
    dict_dir: *const c_char,
    lexicon: *const c_char,
    rule_fsts: *const c_char,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineRecognizerConfig {
    feat_config: SysFeatureConfig,
    model_config: SysOnlineModelConfig,
    decoding_method: *const c_char,
    max_active_paths: c_int,
    enable_endpoint: c_int,
    rule1_min_trailing_silence: c_float,
    rule2_min_trailing_silence: c_float,
    rule3_min_utterance_length: c_float,
    hotwords_file: *const c_char,
    hotwords_score: c_float,
    ctc_fst_decoder_config: SysOnlineCtcFstDecoderConfig,
    rule_fsts: *const c_char,
    rule_fars: *const c_char,
    blank_penalty: c_float,
    hotwords_buf: *const u8,
    hotwords_buf_size: c_int,
    hr: SysHomophoneReplacerConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysSileroVadModelConfig {
    model: *const c_char,
    threshold: c_float,
    min_silence_duration: c_float,
    min_speech_duration: c_float,
    window_size: c_int,
    max_speech_duration: c_float,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysTenVadModelConfig {
    model: *const c_char,
    threshold: c_float,
    min_silence_duration: c_float,
    min_speech_duration: c_float,
    window_size: c_int,
    max_speech_duration: c_float,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysVadModelConfig {
    silero_vad: SysSileroVadModelConfig,
    sample_rate: c_int,
    num_threads: c_int,
    provider: *const c_char,
    debug: c_int,
    ten_vad: SysTenVadModelConfig,
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysSpeechSegment {
    start: i64,
    samples: *mut f32,
    n: c_int,
}

enum SysOnlineRecognizer {}
enum SysOnlineStream {}
enum SysVoiceActivityDetector {}

type CreateRecognizer =
    unsafe extern "C" fn(*const SysOnlineRecognizerConfig) -> *const SysOnlineRecognizer;
type DestroyRecognizer = unsafe extern "C" fn(*const SysOnlineRecognizer);
type CreateStream = unsafe extern "C" fn(*const SysOnlineRecognizer) -> *const SysOnlineStream;
type DestroyStream = unsafe extern "C" fn(*const SysOnlineStream);
type AcceptWaveform = unsafe extern "C" fn(*const SysOnlineStream, c_int, *const f32, c_int);
type IsReady = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> c_int;
type Decode = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream);
type GetResultJson =
    unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> *const c_char;
type DestroyResultJson = unsafe extern "C" fn(*const c_char);
type InputFinished = unsafe extern "C" fn(*const SysOnlineStream);
type IsEndpoint = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream) -> c_int;
type ResetStream = unsafe extern "C" fn(*const SysOnlineRecognizer, *const SysOnlineStream);
type GetVersionString = unsafe extern "C" fn() -> *const c_char;
type CreateVoiceActivityDetector =
    unsafe extern "C" fn(*const SysVadModelConfig, c_float) -> *const SysVoiceActivityDetector;
type DestroyVoiceActivityDetector = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadAcceptWaveform = unsafe extern "C" fn(*const SysVoiceActivityDetector, *const f32, c_int);
type VadEmpty = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> c_int;
type VadDetected = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> c_int;
type VadPop = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadClear = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadFront = unsafe extern "C" fn(*const SysVoiceActivityDetector) -> *const SysSpeechSegment;
type DestroySpeechSegment = unsafe extern "C" fn(*const SysSpeechSegment);
type VadReset = unsafe extern "C" fn(*const SysVoiceActivityDetector);
type VadFlush = unsafe extern "C" fn(*const SysVoiceActivityDetector);

pub struct SherpaApi {
    _library: Library,
    create_recognizer: CreateRecognizer,
    destroy_recognizer: DestroyRecognizer,
    create_stream: CreateStream,
    destroy_stream: DestroyStream,
    accept_waveform: AcceptWaveform,
    is_ready: IsReady,
    decode: Decode,
    get_result_json: GetResultJson,
    destroy_result_json: DestroyResultJson,
    input_finished: InputFinished,
    is_endpoint: IsEndpoint,
    reset_stream: ResetStream,
    get_version_string: Option<GetVersionString>,
    get_onnxruntime_version_string: Option<GetVersionString>,
    create_vad: Option<CreateVoiceActivityDetector>,
    destroy_vad: Option<DestroyVoiceActivityDetector>,
    vad_accept_waveform: Option<VadAcceptWaveform>,
    vad_empty: Option<VadEmpty>,
    vad_detected: Option<VadDetected>,
    vad_pop: Option<VadPop>,
    vad_clear: Option<VadClear>,
    vad_front: Option<VadFront>,
    destroy_speech_segment: Option<DestroySpeechSegment>,
    vad_reset: Option<VadReset>,
    vad_flush: Option<VadFlush>,
}

impl SherpaApi {
    pub fn version(&self) -> Option<String> {
        self.get_version_string.and_then(|version| unsafe {
            let ptr = version();
            (!ptr.is_null()).then(|| CStr::from_ptr(ptr).to_string_lossy().into_owned())
        })
    }

    pub fn onnxruntime_version(&self) -> Option<String> {
        self.get_onnxruntime_version_string
            .and_then(|version| unsafe {
                let ptr = version();
                (!ptr.is_null()).then(|| CStr::from_ptr(ptr).to_string_lossy().into_owned())
            })
    }

    fn load(path: impl AsRef<Path>) -> AiResult<Self> {
        let path = path.as_ref();
        let library = unsafe { Library::new(path) }
            .map_err(|err| AiError::Sherpa(format!("failed to load {}: {err}", path.display())))?;
        macro_rules! symbol {
            ($name:literal, $ty:ty) => {{
                let symbol: libloading::Symbol<'_, $ty> =
                    unsafe { library.get($name) }.map_err(|err| {
                        AiError::Sherpa(format!(
                            "missing sherpa-onnx symbol {}: {err}",
                            String::from_utf8_lossy($name)
                        ))
                    })?;
                *symbol
            }};
        }
        Ok(Self {
            create_recognizer: symbol!(b"SherpaOnnxCreateOnlineRecognizer\0", CreateRecognizer),
            destroy_recognizer: symbol!(b"SherpaOnnxDestroyOnlineRecognizer\0", DestroyRecognizer),
            create_stream: symbol!(b"SherpaOnnxCreateOnlineStream\0", CreateStream),
            destroy_stream: symbol!(b"SherpaOnnxDestroyOnlineStream\0", DestroyStream),
            accept_waveform: symbol!(b"SherpaOnnxOnlineStreamAcceptWaveform\0", AcceptWaveform),
            is_ready: symbol!(b"SherpaOnnxIsOnlineStreamReady\0", IsReady),
            decode: symbol!(b"SherpaOnnxDecodeOnlineStream\0", Decode),
            get_result_json: symbol!(b"SherpaOnnxGetOnlineStreamResultAsJson\0", GetResultJson),
            destroy_result_json: symbol!(
                b"SherpaOnnxDestroyOnlineStreamResultJson\0",
                DestroyResultJson
            ),
            input_finished: symbol!(b"SherpaOnnxOnlineStreamInputFinished\0", InputFinished),
            is_endpoint: symbol!(b"SherpaOnnxOnlineStreamIsEndpoint\0", IsEndpoint),
            reset_stream: symbol!(b"SherpaOnnxOnlineStreamReset\0", ResetStream),
            get_version_string: unsafe {
                library.get::<GetVersionString>(b"SherpaOnnxGetVersionStr\0")
            }
            .ok()
            .map(|symbol| *symbol),
            get_onnxruntime_version_string: unsafe {
                library.get::<GetVersionString>(b"SherpaOnnxGetOnnxruntimeVersionStr\0")
            }
            .ok()
            .map(|symbol| *symbol),
            create_vad: unsafe {
                library
                    .get::<CreateVoiceActivityDetector>(b"SherpaOnnxCreateVoiceActivityDetector\0")
            }
            .ok()
            .map(|symbol| *symbol),
            destroy_vad: unsafe {
                library.get::<DestroyVoiceActivityDetector>(
                    b"SherpaOnnxDestroyVoiceActivityDetector\0",
                )
            }
            .ok()
            .map(|symbol| *symbol),
            vad_accept_waveform: unsafe {
                library.get::<VadAcceptWaveform>(b"SherpaOnnxVoiceActivityDetectorAcceptWaveform\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_empty: unsafe {
                library.get::<VadEmpty>(b"SherpaOnnxVoiceActivityDetectorEmpty\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_detected: unsafe {
                library.get::<VadDetected>(b"SherpaOnnxVoiceActivityDetectorDetected\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_pop: unsafe { library.get::<VadPop>(b"SherpaOnnxVoiceActivityDetectorPop\0") }
                .ok()
                .map(|symbol| *symbol),
            vad_clear: unsafe {
                library.get::<VadClear>(b"SherpaOnnxVoiceActivityDetectorClear\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_front: unsafe {
                library.get::<VadFront>(b"SherpaOnnxVoiceActivityDetectorFront\0")
            }
            .ok()
            .map(|symbol| *symbol),
            destroy_speech_segment: unsafe {
                library.get::<DestroySpeechSegment>(b"SherpaOnnxDestroySpeechSegment\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_reset: unsafe {
                library.get::<VadReset>(b"SherpaOnnxVoiceActivityDetectorReset\0")
            }
            .ok()
            .map(|symbol| *symbol),
            vad_flush: unsafe {
                library.get::<VadFlush>(b"SherpaOnnxVoiceActivityDetectorFlush\0")
            }
            .ok()
            .map(|symbol| *symbol),
            _library: library,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SherpaAsrConfig {
    /// Path to `sherpa-onnx-c-api.dll` (Windows) or the equivalent shared library.
    pub library_path: PathBuf,
    pub encoder_path: PathBuf,
    pub decoder_path: PathBuf,
    pub joiner_path: PathBuf,
    pub tokens_path: PathBuf,
    pub sample_rate: i32,
    /// sherpa-onnx provider string. Use `directml` when the shared ONNX Runtime build supports it.
    pub provider: String,
    pub enable_endpoint: bool,
}

impl Default for SherpaAsrConfig {
    fn default() -> Self {
        Self {
            library_path: PathBuf::from("sherpa-onnx-c-api.dll"),
            encoder_path: PathBuf::from("encoder.onnx"),
            decoder_path: PathBuf::from("decoder.onnx"),
            joiner_path: PathBuf::from("joiner.onnx"),
            tokens_path: PathBuf::from("tokens.txt"),
            sample_rate: 16_000,
            provider: "directml".into(),
            enable_endpoint: true,
        }
    }
}

#[derive(Debug, Deserialize)]
struct SherpaResultJson {
    #[serde(default)]
    text: String,
    #[serde(default)]
    tokens: Vec<String>,
    #[serde(default)]
    timestamps: Option<Vec<f32>>,
    #[serde(default)]
    is_final: bool,
}

/// Streaming sherpa-onnx ASR session. Audio is pushed in small chunks; every call decodes all
/// currently available frames and returns newly observed deictic word events with token timing.
pub struct SherpaStreamingAsr {
    api: &'static SherpaApi,
    recognizer: *const SysOnlineRecognizer,
    stream: *const SysOnlineStream,
    sample_rate: i32,
    emitted_token_cursor: usize,
    emitted_event_keys: HashSet<(String, u64, u64)>,
}

impl SherpaStreamingAsr {
    pub fn create(api: &'static SherpaApi, config: &SherpaAsrConfig) -> AiResult<Self> {
        for path in [
            &config.encoder_path,
            &config.decoder_path,
            &config.joiner_path,
            &config.tokens_path,
        ] {
            if !path.is_file() {
                return Err(AiError::InvalidConfig(format!(
                    "sherpa model file does not exist: {}",
                    path.display()
                )));
            }
        }
        let mut strings = Vec::new();
        let c = |value: &str, strings: &mut Vec<CString>| -> AiResult<*const c_char> {
            strings.push(
                CString::new(value)
                    .map_err(|_| AiError::InvalidConfig("path contains NUL byte".into()))?,
            );
            Ok(strings.last().unwrap().as_ptr())
        };
        let encoder = c(&config.encoder_path.to_string_lossy(), &mut strings)?;
        let decoder = c(&config.decoder_path.to_string_lossy(), &mut strings)?;
        let joiner = c(&config.joiner_path.to_string_lossy(), &mut strings)?;
        let tokens = c(&config.tokens_path.to_string_lossy(), &mut strings)?;
        let provider = c(&config.provider, &mut strings)?;
        let decoding_method = c("greedy_search", &mut strings)?;
        let null = std::ptr::null();
        let sys_config = SysOnlineRecognizerConfig {
            feat_config: SysFeatureConfig {
                sample_rate: config.sample_rate,
                feature_dim: 80,
            },
            model_config: SysOnlineModelConfig {
                transducer: SysOnlineTransducerModelConfig {
                    encoder,
                    decoder,
                    joiner,
                },
                paraformer: SysOnlineParaformerModelConfig {
                    encoder: null,
                    decoder: null,
                },
                zipformer2_ctc: SysOnlineZipformer2CtcModelConfig { model: null },
                tokens,
                num_threads: 1,
                provider,
                debug: 0,
                model_type: null,
                modeling_unit: null,
                bpe_vocab: null,
                tokens_buf: std::ptr::null(),
                tokens_buf_size: 0,
                nemo_ctc: SysOnlineNemoCtcModelConfig { model: null },
                t_one_ctc: SysOnlineToneCtcModelConfig { model: null },
                kaldi: SysKaldiModelConfig { model_dir: null },
            },
            decoding_method,
            max_active_paths: 0,
            enable_endpoint: config.enable_endpoint as c_int,
            rule1_min_trailing_silence: 2.4,
            rule2_min_trailing_silence: 1.2,
            rule3_min_utterance_length: 20.0,
            hotwords_file: null,
            hotwords_score: 0.0,
            ctc_fst_decoder_config: SysOnlineCtcFstDecoderConfig {
                graph: null,
                max_active: 4,
            },
            rule_fsts: null,
            rule_fars: null,
            blank_penalty: 0.0,
            hotwords_buf: std::ptr::null(),
            hotwords_buf_size: 0,
            hr: SysHomophoneReplacerConfig {
                dict_dir: null,
                lexicon: null,
                rule_fsts: null,
            },
        };
        let recognizer = unsafe { (api.create_recognizer)(&sys_config) };
        if recognizer.is_null() {
            return Err(AiError::Sherpa(
                "SherpaOnnxCreateOnlineRecognizer returned null".into(),
            ));
        }
        let stream = unsafe { (api.create_stream)(recognizer) };
        if stream.is_null() {
            unsafe { (api.destroy_recognizer)(recognizer) };
            return Err(AiError::Sherpa(
                "SherpaOnnxCreateOnlineStream returned null".into(),
            ));
        }
        Ok(Self {
            api,
            recognizer,
            stream,
            sample_rate: config.sample_rate,
            emitted_token_cursor: 0,
            emitted_event_keys: HashSet::new(),
        })
    }

    pub fn push_audio(&mut self, samples: &[f32]) -> AiResult<Vec<AsrWordEvent>> {
        unsafe {
            (self.api.accept_waveform)(
                self.stream,
                self.sample_rate,
                samples.as_ptr(),
                samples.len() as c_int,
            )
        };
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        self.current_events()
    }

    pub fn finish_input(&mut self) -> AiResult<Vec<AsrWordEvent>> {
        unsafe { (self.api.input_finished)(self.stream) };
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        self.current_events()
    }

    pub fn is_endpoint(&self) -> bool {
        unsafe { (self.api.is_endpoint)(self.recognizer, self.stream) != 0 }
    }

    pub fn reset(&mut self) {
        unsafe { (self.api.reset_stream)(self.recognizer, self.stream) };
        self.emitted_token_cursor = 0;
        self.emitted_event_keys.clear();
    }

    fn current_events(&mut self) -> AiResult<Vec<AsrWordEvent>> {
        let ptr = unsafe { (self.api.get_result_json)(self.recognizer, self.stream) };
        if ptr.is_null() {
            return Ok(Vec::new());
        }
        let json = unsafe { CStr::from_ptr(ptr) }
            .to_string_lossy()
            .into_owned();
        unsafe { (self.api.destroy_result_json)(ptr) };
        let result: SherpaResultJson = serde_json::from_str(&json)
            .map_err(|err| AiError::Sherpa(format!("invalid recognizer JSON result: {err}")))?;
        let _ = result.text;
        let timestamps = result.timestamps.unwrap_or_default();
        let total = result.tokens.len().min(timestamps.len());
        if total <= self.emitted_token_cursor {
            return Ok(Vec::new());
        }
        // Keep a small overlap so a phrase split across the previous emission boundary is still detected.
        let overlap = 3usize.min(self.emitted_token_cursor);
        let start = self.emitted_token_cursor - overlap;
        let events = extract_deictic_events(
            &result.tokens[start..total],
            &timestamps[start..total],
            result.is_final,
        );
        self.emitted_token_cursor = total;
        Ok(events
            .into_iter()
            .filter(|event| {
                self.emitted_event_keys
                    .insert((event.text.clone(), event.start_ms, event.end_ms))
            })
            .collect())
    }
}

impl Drop for SherpaStreamingAsr {
    fn drop(&mut self) {
        unsafe {
            (self.api.destroy_stream)(self.stream);
            (self.api.destroy_recognizer)(self.recognizer);
        }
    }
}

/// Loads sherpa-onnx once for the process. Store the result in a `Box::leak` or static owner and
/// pass the reference to `SherpaStreamingAsr::create`; ASR sessions borrow it for their lifetime.
pub fn load_sherpa_api(path: impl AsRef<Path>) -> AiResult<&'static SherpaApi> {
    Ok(Box::leak(Box::new(SherpaApi::load(path)?)))
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PointPrompt {
    pub x: f32,
    pub y: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SegmentationMask {
    pub width: u32,
    pub height: u32,
    /// Row-major confidence values in `[0,1]` resized to the original image dimensions.
    pub probabilities: Vec<f32>,
    pub predicted_iou: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SherpaSileroVadConfig {
    pub model_path: PathBuf,
    pub sample_rate: i32,
    pub threshold: f32,
    pub min_silence_duration: f32,
    pub min_speech_duration: f32,
    /// Silero's conventional 16kHz analysis window is 512 samples (32ms).
    pub window_size: i32,
    pub max_speech_duration: f32,
    /// sherpa-onnx provider string. Use `directml` for the shared DirectML deployment.
    pub provider: String,
    pub buffer_size_seconds: f32,
}

impl Default for SherpaSileroVadConfig {
    fn default() -> Self {
        Self {
            model_path: PathBuf::from("silero-vad.onnx"),
            sample_rate: 16_000,
            threshold: 0.5,
            min_silence_duration: 0.5,
            min_speech_duration: 0.25,
            window_size: 512,
            max_speech_duration: 30.0,
            provider: "directml".into(),
            buffer_size_seconds: 30.0,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct VadSpeechSegment {
    pub start_sample: i64,
    pub start_ms: u64,
    pub samples: Vec<f32>,
}

/// Silero VAD hosted by sherpa-onnx. The returned speech segments can be fed directly into
/// `SherpaStreamingAsr::push_audio`, keeping VAD and ASR on the same provider/runtime deployment.
pub struct SherpaSileroVad {
    api: &'static SherpaApi,
    detector: *const SysVoiceActivityDetector,
    sample_rate: i32,
}

impl SherpaSileroVad {
    pub fn create(api: &'static SherpaApi, config: &SherpaSileroVadConfig) -> AiResult<Self> {
        if !config.model_path.is_file() {
            return Err(AiError::InvalidConfig(format!(
                "Silero VAD model does not exist: {}",
                config.model_path.display()
            )));
        }
        if config.sample_rate <= 0 || config.window_size <= 0 || config.buffer_size_seconds <= 0.0 {
            return Err(AiError::InvalidConfig(
                "Silero VAD sample_rate/window_size/buffer_size_seconds must be positive".into(),
            ));
        }
        macro_rules! required {
            ($field:ident, $name:literal) => {
                api.$field.ok_or_else(|| {
                    AiError::Sherpa(format!("loaded sherpa-onnx library is missing {}", $name))
                })?
            };
        }
        let create_vad = required!(create_vad, "SherpaOnnxCreateVoiceActivityDetector");
        required!(destroy_vad, "SherpaOnnxDestroyVoiceActivityDetector");
        required!(
            vad_accept_waveform,
            "SherpaOnnxVoiceActivityDetectorAcceptWaveform"
        );
        required!(vad_empty, "SherpaOnnxVoiceActivityDetectorEmpty");
        required!(vad_detected, "SherpaOnnxVoiceActivityDetectorDetected");
        required!(vad_pop, "SherpaOnnxVoiceActivityDetectorPop");
        required!(vad_clear, "SherpaOnnxVoiceActivityDetectorClear");
        required!(vad_front, "SherpaOnnxVoiceActivityDetectorFront");
        required!(destroy_speech_segment, "SherpaOnnxDestroySpeechSegment");
        required!(vad_reset, "SherpaOnnxVoiceActivityDetectorReset");
        required!(vad_flush, "SherpaOnnxVoiceActivityDetectorFlush");

        let mut strings = Vec::new();
        let c = |value: &str, strings: &mut Vec<CString>| -> AiResult<*const c_char> {
            strings.push(
                CString::new(value)
                    .map_err(|_| AiError::InvalidConfig("path contains NUL byte".into()))?,
            );
            Ok(strings.last().unwrap().as_ptr())
        };
        let model = c(&config.model_path.to_string_lossy(), &mut strings)?;
        let provider = c(&config.provider, &mut strings)?;
        let sys_config = SysVadModelConfig {
            silero_vad: SysSileroVadModelConfig {
                model,
                threshold: config.threshold,
                min_silence_duration: config.min_silence_duration,
                min_speech_duration: config.min_speech_duration,
                window_size: config.window_size,
                max_speech_duration: config.max_speech_duration,
            },
            sample_rate: config.sample_rate,
            num_threads: 1,
            provider,
            debug: 0,
            ten_vad: SysTenVadModelConfig {
                model: std::ptr::null(),
                threshold: 0.0,
                min_silence_duration: 0.0,
                min_speech_duration: 0.0,
                window_size: 0,
                max_speech_duration: 0.0,
            },
        };
        let detector = unsafe { create_vad(&sys_config, config.buffer_size_seconds) };
        if detector.is_null() {
            return Err(AiError::Sherpa(
                "SherpaOnnxCreateVoiceActivityDetector returned null".into(),
            ));
        }
        Ok(Self {
            api,
            detector,
            sample_rate: config.sample_rate,
        })
    }

    pub fn detected(&self) -> bool {
        let detected = self.api.vad_detected.expect("validated at construction");
        unsafe { detected(self.detector) != 0 }
    }

    pub fn push_audio(&mut self, samples: &[f32]) -> Vec<VadSpeechSegment> {
        let accept = self
            .api
            .vad_accept_waveform
            .expect("validated at construction");
        unsafe { accept(self.detector, samples.as_ptr(), samples.len() as c_int) };
        self.drain_segments()
    }

    pub fn flush(&mut self) -> Vec<VadSpeechSegment> {
        let flush = self.api.vad_flush.expect("validated at construction");
        unsafe { flush(self.detector) };
        self.drain_segments()
    }

    pub fn reset(&mut self) {
        let reset = self.api.vad_reset.expect("validated at construction");
        unsafe { reset(self.detector) };
    }

    pub fn clear(&mut self) {
        let clear = self.api.vad_clear.expect("validated at construction");
        unsafe { clear(self.detector) };
    }

    fn drain_segments(&mut self) -> Vec<VadSpeechSegment> {
        let empty = self.api.vad_empty.expect("validated at construction");
        let front = self.api.vad_front.expect("validated at construction");
        let destroy = self
            .api
            .destroy_speech_segment
            .expect("validated at construction");
        let pop = self.api.vad_pop.expect("validated at construction");
        let mut out = Vec::new();
        loop {
            if unsafe { empty(self.detector) } != 0 {
                break;
            }
            let segment_ptr = unsafe { front(self.detector) };
            if segment_ptr.is_null() {
                break;
            }
            let segment = unsafe {
                let sys = &*segment_ptr;
                let samples = if sys.samples.is_null() || sys.n <= 0 {
                    Vec::new()
                } else {
                    std::slice::from_raw_parts(sys.samples, sys.n as usize).to_vec()
                };
                VadSpeechSegment {
                    start_sample: sys.start,
                    start_ms: ((sys.start.max(0) as u64) * 1000) / self.sample_rate.max(1) as u64,
                    samples,
                }
            };
            unsafe { destroy(segment_ptr) };
            unsafe { pop(self.detector) };
            out.push(segment);
        }
        out
    }
}

impl Drop for SherpaSileroVad {
    fn drop(&mut self) {
        if let Some(destroy) = self.api.destroy_vad {
            unsafe { destroy(self.detector) };
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSamConfig {
    pub encoder_path: PathBuf,
    pub decoder_path: PathBuf,
    pub input_width: u32,
    pub input_height: u32,
    pub normalization: ImageNormalization,
}

impl Default for MobileSamConfig {
    fn default() -> Self {
        Self {
            encoder_path: PathBuf::from("mobilesam.encoder.onnx"),
            decoder_path: PathBuf::from("mobilesam.decoder.onnx"),
            input_width: 1024,
            input_height: 1024,
            normalization: ImageNormalization::imagenet(),
        }
    }
}

pub struct SamImageEmbedding {
    shape: Vec<i64>,
    data: Vec<f32>,
    original_width: u32,
    original_height: u32,
}

/// MobileSAM image encoder + prompt decoder hosted on the shared DirectML runtime.
pub struct MobileSam {
    encoder: Session,
    decoder: Session,
    config: MobileSamConfig,
}

impl MobileSam {
    pub fn create(runtime: &OnnxRuntimeHost, config: MobileSamConfig) -> AiResult<Self> {
        let encoder = runtime.create_session(&config.encoder_path)?;
        let decoder = runtime.create_session(&config.decoder_path)?;
        Ok(Self {
            encoder,
            decoder,
            config,
        })
    }

    pub fn encode_image(&mut self, frame: ImageFrame<'_>) -> AiResult<SamImageEmbedding> {
        let pixels = preprocess_image_nchw(
            frame,
            self.config.input_width,
            self.config.input_height,
            self.config.normalization,
        )?;
        let input = Tensor::from_array((
            vec![
                1_i64,
                3,
                self.config.input_height as i64,
                self.config.input_width as i64,
            ],
            pixels,
        ))?;
        let outputs = self.encoder.run(ort::inputs![input])?;
        let (shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        Ok(SamImageEmbedding {
            shape: shape.to_vec(),
            data: data.to_vec(),
            original_width: frame.width,
            original_height: frame.height,
        })
    }

    pub fn segment_point(
        &mut self,
        embedding: &SamImageEmbedding,
        point: PointPrompt,
    ) -> AiResult<SegmentationMask> {
        let scale_x = self.config.input_width as f32 / embedding.original_width.max(1) as f32;
        let scale_y = self.config.input_height as f32 / embedding.original_height.max(1) as f32;
        let embedding_tensor =
            Tensor::from_array((embedding.shape.clone(), embedding.data.clone()))?;
        let point_coords = Tensor::from_array((
            vec![1_i64, 1, 2],
            vec![point.x * scale_x, point.y * scale_y],
        ))?;
        let point_labels = Tensor::from_array((vec![1_i64, 1], vec![1.0f32]))?;
        let mask_input = Tensor::from_array((vec![1_i64, 1, 256, 256], vec![0.0f32; 256 * 256]))?;
        let has_mask_input = Tensor::from_array((vec![1_i64], vec![0.0f32]))?;
        let original_size = Tensor::from_array((
            vec![2_i64],
            vec![
                embedding.original_height as f32,
                embedding.original_width as f32,
            ],
        ))?;
        let outputs = self.decoder.run(ort::inputs![
            embedding_tensor,
            point_coords,
            point_labels,
            mask_input,
            has_mask_input,
            original_size,
        ])?;
        let (mask_shape, mask_data) = outputs[0].try_extract_tensor::<f32>()?.to_owned();
        let mut best_index = 0usize;
        let mut best_iou = 0.0f32;
        if outputs.len() > 1 {
            let (_iou_shape, ious) = outputs[1].try_extract_tensor::<f32>()?;
            for (index, value) in ious.iter().enumerate() {
                if *value > best_iou {
                    best_iou = *value;
                    best_index = index;
                }
            }
        }
        let (mask_width, mask_height, mask_count, stride) =
            decode_mask_shape(mask_shape, mask_data.len())?;
        if mask_count == 0 || best_index >= mask_count {
            return Err(AiError::ModelOutput(format!(
                "MobileSAM mask output shape {:?} does not contain selected mask {best_index}",
                mask_shape
            )));
        }
        let selected = &mask_data[best_index * stride..(best_index + 1) * stride];
        let probabilities = resize_mask_nearest(
            selected,
            mask_width,
            mask_height,
            embedding.original_width,
            embedding.original_height,
        );
        Ok(SegmentationMask {
            width: embedding.original_width,
            height: embedding.original_height,
            probabilities,
            predicted_iou: best_iou,
        })
    }
}

fn decode_mask_shape(shape: &[i64], len: usize) -> AiResult<(usize, usize, usize, usize)> {
    let nonzero: Vec<i64> = shape.iter().copied().filter(|dim| *dim > 1).collect();
    let (width, height, count) = match nonzero.as_slice() {
        [count, height, width] => (*width as usize, *height as usize, *count as usize),
        [height, width] => (*width as usize, *height as usize, 1usize),
        _ => {
            return Err(AiError::ModelOutput(format!(
                "unsupported MobileSAM mask shape {shape:?}"
            )))
        }
    };
    let stride = width * height;
    if stride == 0 || len < stride * count {
        return Err(AiError::ModelOutput(format!(
            "MobileSAM mask shape {shape:?} does not match {len} values"
        )));
    }
    Ok((width, height, count, stride))
}

pub fn resize_mask_nearest(
    input: &[f32],
    width: usize,
    height: usize,
    out_width: u32,
    out_height: u32,
) -> Vec<f32> {
    let out_width = out_width as usize;
    let out_height = out_height as usize;
    let mut out = vec![0.0f32; out_width * out_height];
    if width == 0 || height == 0 || out_width == 0 || out_height == 0 {
        return out;
    }
    for y in 0..out_height {
        let src_y = y * height / out_height;
        for x in 0..out_width {
            let src_x = x * width / out_width;
            out[y * out_width + x] = input.get(src_y * width + src_x).copied().unwrap_or(0.0);
        }
    }
    out
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopElement {
    pub label: String,
    pub score: f32,
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OmniParserConfig {
    pub model_path: PathBuf,
    pub input_width: u32,
    pub input_height: u32,
    pub normalization: ImageNormalization,
    pub score_threshold: f32,
}

impl Default for OmniParserConfig {
    fn default() -> Self {
        Self {
            model_path: PathBuf::from("omniparser-v2.onnx"),
            input_width: 1024,
            input_height: 1024,
            normalization: ImageNormalization::imagenet(),
            score_threshold: 0.35,
        }
    }
}

/// OmniParser v2 ONNX desktop element detector. The parser supports both common export layouts:
/// separate `(boxes, scores, labels)` outputs or a single rows-of-`[x1,y1,x2,y2,score,label]` tensor.
pub struct OmniParserDetector {
    session: Session,
    config: OmniParserConfig,
}

impl OmniParserDetector {
    pub fn create(runtime: &OnnxRuntimeHost, config: OmniParserConfig) -> AiResult<Self> {
        let session = runtime.create_session(&config.model_path)?;
        Ok(Self { session, config })
    }

    pub fn detect(&mut self, frame: ImageFrame<'_>) -> AiResult<Vec<DesktopElement>> {
        let pixels = preprocess_image_nchw(
            frame,
            self.config.input_width,
            self.config.input_height,
            self.config.normalization,
        )?;
        let input = Tensor::from_array((
            vec![
                1_i64,
                3,
                self.config.input_height as i64,
                self.config.input_width as i64,
            ],
            pixels,
        ))?;
        let outputs = self.session.run(ort::inputs![input])?;
        let scale_x = frame.width as f32 / self.config.input_width as f32;
        let scale_y = frame.height as f32 / self.config.input_height as f32;
        if outputs.len() >= 3 {
            let (_box_shape, boxes) = outputs[0].try_extract_tensor::<f32>()?;
            let (_score_shape, scores) = outputs[1].try_extract_tensor::<f32>()?;
            let labels: Vec<f32> = match outputs[2].try_extract_tensor::<f32>() {
                Ok((_label_shape, labels)) => labels.to_vec(),
                Err(_) => {
                    let (_label_shape, labels) = outputs[2].try_extract_tensor::<i64>()?;
                    labels.iter().map(|label| *label as f32).collect()
                }
            };
            return parse_separate_detections(
                boxes,
                scores,
                &labels,
                scale_x,
                scale_y,
                self.config.score_threshold,
            );
        }
        if outputs.len() == 0 {
            return Err(AiError::ModelOutput(
                "OmniParser returned no outputs".into(),
            ));
        }
        let (_shape, rows) = outputs[0].try_extract_tensor::<f32>()?;
        parse_row_detections(rows, scale_x, scale_y, self.config.score_threshold)
    }
}

fn parse_separate_detections(
    boxes: &[f32],
    scores: &[f32],
    labels: &[f32],
    scale_x: f32,
    scale_y: f32,
    threshold: f32,
) -> AiResult<Vec<DesktopElement>> {
    if boxes.len() < scores.len() * 4 {
        return Err(AiError::ModelOutput(format!(
            "OmniParser boxes length {} is incompatible with {} scores",
            boxes.len(),
            scores.len()
        )));
    }
    let mut out = Vec::new();
    for (index, score) in scores.iter().copied().enumerate() {
        if score < threshold {
            continue;
        }
        let box_start = index * 4;
        let x1 = boxes[box_start] * scale_x;
        let y1 = boxes[box_start + 1] * scale_y;
        let x2 = boxes[box_start + 2] * scale_x;
        let y2 = boxes[box_start + 3] * scale_y;
        out.push(DesktopElement {
            label: labels
                .get(index)
                .map(|label| format!("class_{}", *label as i64))
                .unwrap_or_else(|| "element".into()),
            score,
            x: x1.min(x2),
            y: y1.min(y2),
            width: (x2 - x1).abs(),
            height: (y2 - y1).abs(),
        });
    }
    Ok(out)
}

fn parse_row_detections(
    rows: &[f32],
    scale_x: f32,
    scale_y: f32,
    threshold: f32,
) -> AiResult<Vec<DesktopElement>> {
    let mut out = Vec::new();
    for row in rows.as_chunks::<6>().0 {
        let score = row[4];
        if score < threshold {
            continue;
        }
        let x1 = row[0] * scale_x;
        let y1 = row[1] * scale_y;
        let x2 = row[2] * scale_x;
        let y2 = row[3] * scale_y;
        out.push(DesktopElement {
            label: format!("class_{}", row[5] as i64),
            score,
            x: x1.min(x2),
            y: y1.min(y2),
            width: (x2 - x1).abs(),
            height: (y2 - y1).abs(),
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rgb_preprocessing_uses_nchw_plane_order() {
        let frame = ImageFrame {
            width: 2,
            height: 1,
            format: PixelFormat::Rgb8,
            pixels: &[255, 0, 0, 0, 255, 0],
        };
        let data = preprocess_image_nchw(frame, 2, 1, ImageNormalization::zero_to_one()).unwrap();
        assert_eq!(data, vec![1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);
    }

    #[test]
    fn affine_gaze_calibration_recovers_known_projection() {
        let points = [
            (0.1, 0.2, 0.25, 0.75),
            (0.8, 0.2, 0.85, 0.70),
            (0.1, 0.9, 0.20, 0.10),
            (0.8, 0.9, 0.80, 0.05),
        ]
        .into_iter()
        .map(
            |(eye_x_norm, eye_y_norm, screen_x_norm, screen_y_norm)| GazeCalibrationPoint {
                eye_x_norm,
                eye_y_norm,
                screen_x_norm,
                screen_y_norm,
            },
        )
        .collect::<Vec<_>>();
        let calibration = fit_affine_gaze_calibration(&points).unwrap();
        for point in points {
            let (x, y) = calibration.apply(point.eye_x_norm, point.eye_y_norm);
            assert!((x - point.screen_x_norm).abs() < 1e-5);
            assert!((y - point.screen_y_norm).abs() < 1e-5);
        }
    }

    #[test]
    fn bgra_preprocessing_drops_alpha_and_reorders_channels() {
        let frame = ImageFrame {
            width: 1,
            height: 1,
            format: PixelFormat::Bgra8,
            pixels: &[3, 2, 1, 255],
        };
        let data = preprocess_image_nchw(frame, 1, 1, ImageNormalization::zero_to_one()).unwrap();
        assert_eq!(data, vec![1.0 / 255.0, 2.0 / 255.0, 3.0 / 255.0]);
    }

    #[test]
    fn deictic_phrases_survive_bpe_and_cjk_tokenization() {
        let tokens = vec![
            "▁move".into(),
            "▁this".into(),
            "这".into(),
            "个".into(),
            "button".into(),
        ];
        let timestamps = vec![0.1, 0.2, 0.3, 0.36, 0.5];
        let events = extract_deictic_events(&tokens, &timestamps, true);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].text, "this");
        assert_eq!(events[1].text, "这个");
        assert_eq!(events[1].end_ms, 360);
    }

    #[test]
    fn evs_uses_latest_gaze_inside_evidence_window() {
        let mut timeline = DeicticTimeline::default();
        timeline.push_gaze(GazeSample {
            ts_ms: 100,
            x_norm: 0.2,
            y_norm: 0.2,
            confidence: 0.9,
            sigma_px: 20.0,
        });
        timeline.push_gaze(GazeSample {
            ts_ms: 180,
            x_norm: 0.8,
            y_norm: 0.9,
            confidence: 0.9,
            sigma_px: 20.0,
        });
        let binding = timeline
            .resolve_word(&AsrWordEvent {
                text: "这个".into(),
                start_ms: 330,
                end_ms: 380,
                is_final: true,
            })
            .unwrap();
        assert_eq!(
            (
                binding.target_x_norm,
                binding.target_y_norm,
                binding.gaze_ts_ms
            ),
            (0.8, 0.9, 180)
        );
        assert!(timeline
            .resolve_word(&AsrWordEvent {
                text: "button".into(),
                start_ms: 330,
                end_ms: 380,
                is_final: true
            })
            .is_none());
    }

    #[test]
    fn mask_resize_preserves_nearest_values() {
        let resized = resize_mask_nearest(&[0.0, 1.0, 0.5, 0.25], 2, 2, 4, 4);
        assert_eq!(resized[0], 0.0);
        assert_eq!(resized[1], 0.0);
        assert_eq!(resized[2], 1.0);
        assert_eq!(resized[15], 0.25);
    }

    #[test]
    fn row_detection_parser_filters_scores() {
        let rows = vec![0.0, 0.0, 10.0, 20.0, 0.7, 3.0, 1.0, 1.0, 2.0, 2.0, 0.1, 4.0];
        let detections = parse_row_detections(&rows, 2.0, 2.0, 0.5).unwrap();
        assert_eq!(detections.len(), 1);
        assert_eq!(detections[0].label, "class_3");
        assert_eq!(detections[0].width, 20.0);
    }
}
