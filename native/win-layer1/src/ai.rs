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
        let intra_threads = std::env::var("INFRAME_ONNX_INTRA_THREADS")
            .ok()
            .and_then(|value| value.parse::<usize>().ok())
            .filter(|threads| *threads > 0)
            .unwrap_or(2);
        let builder = Session::builder(&self.environment)?;
        let builder = builder
            .with_intra_threads(intra_threads)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
        let builder = builder
            .with_inter_threads(1)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
        let builder = builder
            .with_intra_op_spinning(false)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
        let mut builder = builder
            .with_inter_op_spinning(false)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
        builder.commit_from_file(model_path).map_err(AiError::from)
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

/// Bilinear NCHW float32 preprocessing. Color order, resize behavior, and normalization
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
    let mut out = vec![0.0f32; 3 * input_height as usize * input_width as usize];
    let plane = input_width as usize * input_height as usize;
    for y in 0..input_height as usize {
        let src_y = ((y as f32 + 0.5) * frame.height as f32 / input_height as f32 - 0.5)
            .clamp(0.0, frame.height.saturating_sub(1) as f32);
        for x in 0..input_width as usize {
            let src_x = ((x as f32 + 0.5) * frame.width as f32 / input_width as f32 - 0.5)
                .clamp(0.0, frame.width.saturating_sub(1) as f32);
            let dst = y * input_width as usize + x;
            let (r, g, b) = sample_bilinear_clamped(frame, src_x, src_y);
            for (channel, value) in [r, g, b].into_iter().enumerate() {
                out[channel * plane + dst] =
                    (value / 255.0 - normalization.mean[channel]) / normalization.std[channel];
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
    /// Uncalibrated mean eye-feature coordinates used for affine screen calibration.
    pub raw_eye_x_norm: f32,
    pub raw_eye_y_norm: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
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
    /// Official OpenSeeFace landmark model, for example `lm_model3_opt.onnx`.
    /// The input is expected to be an already cropped face image; face detection/tracking
    /// remains a capture-pipeline responsibility.
    pub landmark_model_path: PathBuf,
    /// Official OpenSeeFace gaze model, normally `mnv3_gaze32_split_opt.onnx`.
    pub gaze_model_path: PathBuf,
    pub input_width: u32,
    pub input_height: u32,
    pub normalization: ImageNormalization,
    pub landmark_count: usize,
    /// Official 224x224 landmark models emit 28x28 heatmaps; smaller model variants can override this.
    pub heatmap_size: usize,
    pub logit_factor: f32,
    /// Right-eye outer/inner corner indices in OpenSeeFace's 66-point layout.
    pub right_eye_corner_indices: [usize; 2],
    /// Left-eye outer/inner corner indices in OpenSeeFace's 66-point layout.
    pub left_eye_corner_indices: [usize; 2],
}

impl Default for OpenSeeFaceConfig {
    fn default() -> Self {
        Self {
            landmark_model_path: PathBuf::from("lm_model3_opt.onnx"),
            gaze_model_path: PathBuf::from("mnv3_gaze32_split_opt.onnx"),
            input_width: 224,
            input_height: 224,
            normalization: ImageNormalization::imagenet(),
            landmark_count: 66,
            heatmap_size: 28,
            logit_factor: 16.0,
            right_eye_corner_indices: [36, 39],
            left_eye_corner_indices: [42, 45],
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FaceLandmarks {
    pub points: Vec<Landmark>,
    pub confidence: f32,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct EyeGazeFeatures {
    /// Pupil offsets from each eye-corner midpoint in units of the inter-corner distance.
    /// Head-pose invariant: near zero when looking straight, roughly ±0.5 at extreme gaze.
    pub right_x_norm: f32,
    pub right_y_norm: f32,
    pub left_x_norm: f32,
    pub left_y_norm: f32,
    pub confidence: f32,
}

impl EyeGazeFeatures {
    pub fn mean_xy(&self) -> (f32, f32) {
        (
            (self.right_x_norm + self.left_x_norm) * 0.5,
            (self.right_y_norm + self.left_y_norm) * 0.5,
        )
    }
}

/// OpenSeeFace landmark + gaze ONNX inference with calibrated screen projection.
///
/// This implements the upstream model format instead of assuming a fictional flat xy output:
/// landmark models emit `[66 heatmap | 66 x-offset | 66 y-offset]` channels, while
/// `mnv3_gaze32_split_opt.onnx` consumes both aligned 32x32 eye crops and emits 8x8 pupil
/// heatmaps plus subpixel logit offsets. The affine calibration maps the resulting normalized
/// pupil features to normalized screen coordinates.
pub struct OpenSeeFaceGaze {
    landmark_session: Session,
    gaze_session: Session,
    config: OpenSeeFaceConfig,
}

impl OpenSeeFaceGaze {
    pub fn create(runtime: &OnnxRuntimeHost, config: OpenSeeFaceConfig) -> AiResult<Self> {
        if config.input_width == 0
            || config.input_height == 0
            || config.landmark_count == 0
            || config.heatmap_size < 2
            || config.logit_factor <= 0.0
        {
            return Err(AiError::InvalidConfig(
                "OpenSeeFace dimensions, landmark_count, heatmap_size and logit_factor must be positive".into(),
            ));
        }
        let landmark_session = runtime.create_session(&config.landmark_model_path)?;
        let gaze_session = runtime.create_session(&config.gaze_model_path)?;
        Ok(Self {
            landmark_session,
            gaze_session,
            config,
        })
    }

    pub fn infer_face(&mut self, frame: ImageFrame<'_>) -> AiResult<FaceLandmarks> {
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
        let outputs = self.landmark_session.run(ort::inputs![input])?;
        let (_shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        decode_openseeface_landmarks(data, &self.config)
    }

    pub fn infer_landmarks(&mut self, frame: ImageFrame<'_>) -> AiResult<Vec<Landmark>> {
        Ok(self.infer_face(frame)?.points)
    }

    pub fn infer_eye_features(
        &mut self,
        frame: ImageFrame<'_>,
        landmarks: &[Landmark],
    ) -> AiResult<EyeGazeFeatures> {
        let (right, right_transform) = prepare_openseeface_eye(
            frame,
            landmarks,
            self.config.right_eye_corner_indices,
            false,
            self.config.normalization,
        )?;
        let (left, left_transform) = prepare_openseeface_eye(
            frame,
            landmarks,
            self.config.left_eye_corner_indices,
            true,
            self.config.normalization,
        )?;
        let mut batch = right;
        batch.extend(left);
        let input = Tensor::from_array((vec![2_i64, 3, 32, 32], batch))?;
        let outputs = self.gaze_session.run(ort::inputs![input])?;
        let (_shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        let crop_features = decode_openseeface_gaze(data)?;
        // Project pupil positions out of the volatile crop coordinate system into
        // head-pose-invariant eye-relative features. Crop-space coordinates compress the
        // usable signal into a few percent of range and let crop alignment noise dominate,
        // which is what made affine screen calibration diverge in practice.
        // Feature space selection: `corner` (default before) uses head-pose-invariant
        // pupil offsets relative to the eye corners. In practice users move their head
        // horizontally when looking across the screen, so the invariant features erase
        // exactly the dominant horizontal gaze signal (measured: eyeX flat across the
        // whole width). `frame` keeps the pupil position in full camera-frame
        // coordinates (normalized 0..1), letting natural head motion contribute signal;
        // it is the default because it is what webcam gaze trackers rely on.
        let frame_mode = std::env::var("INFRAME_GAZE_FEATURES")
            .map(|value| value != "corner")
            .unwrap_or(true);
        let (frame_w, frame_h) = (frame.width.max(1) as f32, frame.height.max(1) as f32);
        let project = |transform: &EyeCropTransform, crop_x: f32, crop_y: f32| {
            if frame_mode {
                let (fx, fy) = transform.pupil_to_frame(crop_x, crop_y);
                (fx / frame_w, fy / frame_h)
            } else {
                transform.normalized_pupil_feature(crop_x, crop_y)
            }
        };
        let (right_fx, right_fy) = project(
            &right_transform,
            crop_features.right_x_norm * 32.0,
            crop_features.right_y_norm * 32.0,
        );
        let (left_fx, left_fy) = project(
            &left_transform,
            crop_features.left_x_norm * 32.0,
            crop_features.left_y_norm * 32.0,
        );
        Ok(EyeGazeFeatures {
            right_x_norm: right_fx,
            right_y_norm: right_fy,
            left_x_norm: left_fx,
            left_y_norm: left_fy,
            confidence: crop_features.confidence,
        })
    }

    pub fn infer_gaze(
        &mut self,
        frame: ImageFrame<'_>,
        calibration: GazeCalibration,
        ts_ms: u64,
    ) -> AiResult<GazeSample> {
        let face = self.infer_face(frame)?;
        let features = self.infer_eye_features(frame, &face.points)?;
        let (feature_x, feature_y) = features.mean_xy();
        let (x, y) = calibration.apply(feature_x, feature_y);
        let confidence = (face.confidence * features.confidence).clamp(0.0, 1.0);
        // OpenSeeFace's pupil heatmap peak is a relative quality measure rather than a
        // calibrated probability. Reflect lower-quality/live-lighting frames in positional
        // uncertainty instead of pretending every accepted sample is equally precise.
        let sigma_px = 24.0 + (1.0 - confidence) * 72.0;
        Ok(GazeSample {
            ts_ms,
            x_norm: x.clamp(0.0, 1.0),
            y_norm: y.clamp(0.0, 1.0),
            confidence,
            sigma_px,
            raw_eye_x_norm: feature_x,
            raw_eye_y_norm: feature_y,
        })
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OpenSeeFaceDetectionConfig {
    /// Official OpenSeeFace face detector, normally `mnv3_detection_opt.onnx`.
    pub model_path: PathBuf,
    pub input_width: u32,
    pub input_height: u32,
    pub normalization: ImageNormalization,
    pub score_threshold: f32,
}

impl Default for OpenSeeFaceDetectionConfig {
    fn default() -> Self {
        Self {
            model_path: PathBuf::from("mnv3_detection_opt.onnx"),
            input_width: 224,
            input_height: 224,
            normalization: ImageNormalization::imagenet(),
            score_threshold: 0.35,
        }
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FaceDetection {
    /// Pixel-space bounding box in the source webcam frame.
    pub x: f32,
    pub y: f32,
    pub width: f32,
    pub height: f32,
    pub confidence: f32,
}

/// OpenSeeFace's small fully-convolutional face detector. Its output is a confidence
/// heatmap plus a radius heatmap; only local maxima surviving the model's maxpool output
/// are considered, matching upstream `Tracker.detect_faces`.
pub struct OpenSeeFaceDetector {
    session: Session,
    config: OpenSeeFaceDetectionConfig,
}

impl OpenSeeFaceDetector {
    pub fn create(runtime: &OnnxRuntimeHost, config: OpenSeeFaceDetectionConfig) -> AiResult<Self> {
        if config.input_width == 0 || config.input_height == 0 {
            return Err(AiError::InvalidConfig(
                "OpenSeeFace detection input dimensions must be positive".into(),
            ));
        }
        let session = runtime.create_session(&config.model_path)?;
        Ok(Self { session, config })
    }

    pub fn detect(
        &mut self,
        frame: ImageFrame<'_>,
        max_faces: usize,
    ) -> AiResult<Vec<FaceDetection>> {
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
        if outputs.len() == 0 {
            return Err(AiError::ModelOutput(
                "OpenSeeFace detector returned no outputs".into(),
            ));
        }
        let (shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        if shape.len() != 4 || shape[0] != 1 || shape[1] < 2 {
            return Err(AiError::ModelOutput(format!(
                "OpenSeeFace detector output shape must be [1,2,H,W], got {shape:?}"
            )));
        }
        let heatmap_height = usize::try_from(shape[2])
            .map_err(|_| AiError::ModelOutput("negative detector heatmap height".into()))?;
        let heatmap_width = usize::try_from(shape[3])
            .map_err(|_| AiError::ModelOutput("negative detector heatmap width".into()))?;
        let plane = heatmap_width * heatmap_height;
        if plane == 0 || data.len() < plane * 2 {
            return Err(AiError::ModelOutput(format!(
                "OpenSeeFace detector output shape {shape:?} does not match {} values",
                data.len()
            )));
        }
        let maxpool_data = if outputs.len() > 1 {
            let (_maxpool_shape, maxpool) = outputs[1].try_extract_tensor::<f32>()?;
            Some(maxpool)
        } else {
            None
        };
        let mut detections = Vec::new();
        for y in 0..heatmap_height {
            for x in 0..heatmap_width {
                let index = y * heatmap_width + x;
                let confidence = data[index];
                if confidence < self.config.score_threshold {
                    continue;
                }
                if let Some(maxpool) = maxpool_data {
                    if maxpool.len() > index && maxpool[index] != confidence {
                        continue;
                    }
                } else {
                    let mut is_local_max = true;
                    for dy in -1_i32..=1 {
                        for dx in -1_i32..=1 {
                            if dx == 0 && dy == 0 {
                                continue;
                            }
                            let nx = x as i32 + dx;
                            let ny = y as i32 + dy;
                            if nx < 0
                                || ny < 0
                                || nx >= heatmap_width as i32
                                || ny >= heatmap_height as i32
                            {
                                continue;
                            }
                            if data[ny as usize * heatmap_width + nx as usize] > confidence {
                                is_local_max = false;
                            }
                        }
                    }
                    if !is_local_max {
                        continue;
                    }
                }
                let radius = data[plane + index] * self.config.input_width as f32 * 0.5;
                if !radius.is_finite() || radius <= 0.0 {
                    continue;
                }
                let cell_x = x as f32 * self.config.input_width as f32 / heatmap_width as f32;
                let cell_y = y as f32 * self.config.input_height as f32 / heatmap_height as f32;
                let scale_x = frame.width as f32 / self.config.input_width as f32;
                let scale_y = frame.height as f32 / self.config.input_height as f32;
                detections.push(FaceDetection {
                    x: (cell_x - radius) * scale_x,
                    y: (cell_y - radius) * scale_y,
                    width: radius * 2.0 * scale_x,
                    height: radius * 2.0 * scale_y,
                    confidence,
                });
            }
        }
        detections.sort_by(|a, b| b.confidence.total_cmp(&a.confidence));
        detections.truncate(max_faces.max(1));
        Ok(detections)
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct OwnedImageFrame {
    pub width: u32,
    pub height: u32,
    pub format: PixelFormat,
    pub pixels: Vec<u8>,
}

impl OwnedImageFrame {
    pub fn as_frame(&self) -> ImageFrame<'_> {
        ImageFrame {
            width: self.width,
            height: self.height,
            format: self.format,
            pixels: &self.pixels,
        }
    }
}

/// Crop a frame in source pixel coordinates with clamped borders. The crop is expanded
/// around its center by `scale` (1.0 = exact box) and clamped to the valid image area.
pub fn crop_image_frame(
    frame: ImageFrame<'_>,
    x: f32,
    y: f32,
    width: f32,
    height: f32,
    scale: f32,
) -> AiResult<OwnedImageFrame> {
    frame.validate()?;
    if !x.is_finite()
        || !y.is_finite()
        || !width.is_finite()
        || !height.is_finite()
        || width <= 0.0
        || height <= 0.0
    {
        return Err(AiError::InvalidInput(
            "crop rectangle must be finite and positive".into(),
        ));
    }
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let cx = x + width * 0.5;
    let cy = y + height * 0.5;
    let scaled_width = width * scale;
    let scaled_height = height * scale;
    let left = (cx - scaled_width * 0.5)
        .floor()
        .clamp(0.0, frame.width.saturating_sub(1) as f32) as usize;
    let top = (cy - scaled_height * 0.5)
        .floor()
        .clamp(0.0, frame.height.saturating_sub(1) as f32) as usize;
    let right = (cx + scaled_width * 0.5)
        .ceil()
        .clamp((left + 1) as f32, frame.width as f32) as usize;
    let bottom = (cy + scaled_height * 0.5)
        .ceil()
        .clamp((top + 1) as f32, frame.height as f32) as usize;
    let out_width = right - left;
    let out_height = bottom - top;
    let bpp = frame.format.bytes_per_pixel();
    let mut pixels = vec![0u8; out_width * out_height * bpp];
    for row in 0..out_height {
        let src = ((top + row) * frame.width as usize + left) * bpp;
        let dst = row * out_width * bpp;
        pixels[dst..dst + out_width * bpp]
            .copy_from_slice(&frame.pixels[src..src + out_width * bpp]);
    }
    Ok(OwnedImageFrame {
        width: out_width as u32,
        height: out_height as u32,
        format: frame.format,
        pixels,
    })
}

fn logit_clamped(value: f32, factor: f32) -> f32 {
    let p = value.clamp(0.000_000_1, 0.999_999_9);
    (p / (1.0 - p)).ln() / factor
}

fn decode_openseeface_landmarks(
    data: &[f32],
    config: &OpenSeeFaceConfig,
) -> AiResult<FaceLandmarks> {
    let heatmap = config.heatmap_size;
    let plane = heatmap * heatmap;
    let count = config.landmark_count;
    let expected = count * 3 * plane;
    if data.len() != expected {
        return Err(AiError::ModelOutput(format!(
            "OpenSeeFace landmark output must be {} values ({count} landmarks x 3 channel groups x {heatmap}x{heatmap}), got {}",
            expected,
            data.len()
        )));
    }
    let res = (config.input_width.max(1) - 1) as f32;
    let out_res = (heatmap - 1) as f32;
    let mut points = Vec::with_capacity(count);
    let mut confidence_sum = 0.0f32;
    for landmark in 0..count {
        let heat_base = landmark * plane;
        let (max_index, confidence) = data[heat_base..heat_base + plane]
            .iter()
            .copied()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.total_cmp(b))
            .ok_or_else(|| AiError::ModelOutput("empty OpenSeeFace heatmap".into()))?;
        // The official model output is spatially transposed: the first offset channel group
        // refines vertical (row) position and the second refines horizontal (column) position.
        let row = (max_index / heatmap) as f32;
        let column = (max_index % heatmap) as f32;
        let off_vertical = res
            * logit_clamped(
                data[(count + landmark) * plane + max_index],
                config.logit_factor,
            );
        let off_horizontal = res
            * logit_clamped(
                data[(count * 2 + landmark) * plane + max_index],
                config.logit_factor,
            );
        let x_px = res * column / out_res + off_horizontal;
        let y_px = res * row / out_res + off_vertical;
        confidence_sum += confidence;
        points.push(Landmark {
            x_norm: (x_px / config.input_width as f32).clamp(0.0, 1.0),
            y_norm: (y_px / config.input_height as f32).clamp(0.0, 1.0),
        });
    }
    Ok(FaceLandmarks {
        points,
        confidence: (confidence_sum / count as f32).clamp(0.0, 1.0),
    })
}

fn frame_rgb_at(frame: ImageFrame<'_>, x: usize, y: usize) -> (u8, u8, u8) {
    let bpp = frame.format.bytes_per_pixel();
    let offset = (y.min(frame.height as usize - 1) * frame.width as usize
        + x.min(frame.width as usize - 1))
        * bpp;
    frame.format.rgb_at(frame.pixels, offset)
}

fn sample_bilinear_clamped(frame: ImageFrame<'_>, x: f32, y: f32) -> (f32, f32, f32) {
    let x = x.clamp(0.0, frame.width.saturating_sub(1) as f32);
    let y = y.clamp(0.0, frame.height.saturating_sub(1) as f32);
    sample_bilinear(frame, x, y)
}

fn sample_bilinear(frame: ImageFrame<'_>, x: f32, y: f32) -> (f32, f32, f32) {
    if !x.is_finite()
        || !y.is_finite()
        || x < 0.0
        || y < 0.0
        || x >= frame.width as f32
        || y >= frame.height as f32
    {
        return (0.0, 0.0, 0.0);
    }
    let x0 = x.floor() as usize;
    let y0 = y.floor() as usize;
    let x1 = (x0 + 1).min(frame.width as usize - 1);
    let y1 = (y0 + 1).min(frame.height as usize - 1);
    let tx = x - x0 as f32;
    let ty = y - y0 as f32;
    let mut rgb = [0.0f32; 3];
    for (corner_x, corner_y, weight) in [
        (x0, y0, (1.0 - tx) * (1.0 - ty)),
        (x1, y0, tx * (1.0 - ty)),
        (x0, y1, (1.0 - tx) * ty),
        (x1, y1, tx * ty),
    ] {
        let (r, g, b) = frame_rgb_at(frame, corner_x, corner_y);
        rgb[0] += r as f32 * weight;
        rgb[1] += g as f32 * weight;
        rgb[2] += b as f32 * weight;
    }
    (rgb[0], rgb[1], rgb[2])
}

/// Geometry of the aligned 32x32 eye crop in source-frame coordinates. Keeping the
/// transform alongside the crop lets the gaze decoder project pupil positions back into
/// the frame and express them relative to the eye itself, which is what makes the feature
/// invariant to head translation and scale.
#[derive(Debug, Clone, Copy)]
struct EyeCropTransform {
    center_x: f32,
    center_y: f32,
    radius_x: f32,
    radius_y: f32,
    sin: f32,
    cos: f32,
    distance: f32,
    flip: bool,
}

impl EyeCropTransform {
    /// Project a pupil position in crop pixel coordinates `[0,32]` back into frame pixels.
    fn pupil_to_frame(&self, crop_x: f32, crop_y: f32) -> (f32, f32) {
        let mut local_x = crop_x / 32.0 * self.radius_x * 2.0 - self.radius_x;
        let local_y = crop_y / 32.0 * self.radius_y * 2.0 - self.radius_y;
        if self.flip {
            local_x = -local_x;
        }
        (
            self.center_x + local_x * self.cos - local_y * self.sin,
            self.center_y + local_x * self.sin + local_y * self.cos,
        )
    }

    /// Head-pose-invariant gaze feature: pupil offset from the eye-corner midpoint in
    /// units of the inter-corner distance. Pure gaze rotation moves the pupil inside the
    /// eye while the corners stay fixed, so this feature isolates gaze direction from
    /// head translation, scale, and crop alignment noise.
    fn normalized_pupil_feature(&self, crop_x: f32, crop_y: f32) -> (f32, f32) {
        let (frame_x, frame_y) = self.pupil_to_frame(crop_x, crop_y);
        (
            (frame_x - self.center_x) / self.distance,
            (frame_y - self.center_y) / self.distance,
        )
    }
}

fn eye_crop_transform(
    frame: ImageFrame<'_>,
    landmarks: &[Landmark],
    corner_indices: [usize; 2],
    flip: bool,
) -> AiResult<EyeCropTransform> {
    let p1 = landmarks.get(corner_indices[0]).ok_or_else(|| {
        AiError::ModelOutput(format!(
            "missing OpenSeeFace eye corner {}",
            corner_indices[0]
        ))
    })?;
    let p2 = landmarks.get(corner_indices[1]).ok_or_else(|| {
        AiError::ModelOutput(format!(
            "missing OpenSeeFace eye corner {}",
            corner_indices[1]
        ))
    })?;
    let x1 = p1.x_norm * frame.width as f32;
    let y1 = p1.y_norm * frame.height as f32;
    let x2 = p2.x_norm * frame.width as f32;
    let y2 = p2.y_norm * frame.height as f32;
    let dx = x2 - x1;
    let dy = y2 - y1;
    let distance = (dx * dx + dy * dy).sqrt();
    if distance < 1.0 || !distance.is_finite() {
        return Err(AiError::ModelOutput(
            "OpenSeeFace eye corner distance is degenerate".into(),
        ));
    }
    let center_x = (x1 + x2) * 0.5;
    let center_y = (y1 + y2) * 0.5;
    let radius_x = distance * 0.5 * 1.4;
    let radius_y = distance * 0.5 * 1.2;
    let angle = dy.atan2(dx);
    let (sin, cos) = angle.sin_cos();
    Ok(EyeCropTransform {
        center_x,
        center_y,
        radius_x,
        radius_y,
        sin,
        cos,
        distance,
        flip,
    })
}

fn prepare_openseeface_eye(
    frame: ImageFrame<'_>,
    landmarks: &[Landmark],
    corner_indices: [usize; 2],
    flip: bool,
    normalization: ImageNormalization,
) -> AiResult<(Vec<f32>, EyeCropTransform)> {
    let transform = eye_crop_transform(frame, landmarks, corner_indices, flip)?;
    let EyeCropTransform {
        center_x,
        center_y,
        radius_x,
        radius_y,
        sin,
        cos,
        ..
    } = transform;
    let plane = 32 * 32;
    let mut out = vec![0.0f32; 3 * plane];
    for y in 0..32usize {
        for x in 0..32usize {
            let mut local_x = (x as f32 + 0.5) / 32.0 * radius_x * 2.0 - radius_x;
            let local_y = (y as f32 + 0.5) / 32.0 * radius_y * 2.0 - radius_y;
            if flip {
                local_x = -local_x;
            }
            // Crop +x follows the eye-corner direction, so rotated head poses still produce
            // a roughly horizontal eye image for the gaze model.
            let src_x = center_x + local_x * cos - local_y * sin;
            let src_y = center_y + local_x * sin + local_y * cos;
            let (r, g, b) = sample_bilinear(frame, src_x, src_y);
            // OpenSeeFace transposes the square eye tensor before inference
            // (`np.transpose(im, (0, 3, 2, 1))`), so NCHW memory is x-major here.
            let dst = x * 32 + y;
            for (channel, value) in [r, g, b].into_iter().enumerate() {
                out[channel * plane + dst] =
                    (value / 255.0 - normalization.mean[channel]) / normalization.std[channel];
            }
        }
    }
    Ok((out, transform))
}

fn decode_openseeface_gaze(data: &[f32]) -> AiResult<EyeGazeFeatures> {
    if data.len() != 2 * 3 * 8 * 8 {
        return Err(AiError::ModelOutput(format!(
            "OpenSeeFace gaze output must be [2,3,8,8] (384 values), got {}",
            data.len()
        )));
    }
    let decode_eye = |eye: usize| -> AiResult<(f32, f32, f32)> {
        let base = eye * 3 * 8 * 8;
        let heat = &data[base..base + 64];
        let (max_index, confidence) = heat
            .iter()
            .copied()
            .enumerate()
            .max_by(|(_, a), (_, b)| a.total_cmp(b))
            .ok_or_else(|| AiError::ModelOutput("empty OpenSeeFace gaze heatmap".into()))?;
        let grid_x = (max_index / 8) as f32;
        let grid_y = (max_index % 8) as f32;
        let off_x = 32.0 * logit_clamped(data[base + 64 + max_index], 8.0);
        let off_y = 32.0 * logit_clamped(data[base + 128 + max_index], 8.0);
        Ok((
            (32.0 * grid_x / 8.0 + off_x).clamp(0.0, 32.0),
            (32.0 * grid_y / 8.0 + off_y).clamp(0.0, 32.0),
            confidence.clamp(0.0, 1.0),
        ))
    };
    let (right_x, right_y, right_conf) = decode_eye(0)?;
    let (left_x_flipped, left_y, left_conf) = decode_eye(1)?;
    Ok(EyeGazeFeatures {
        right_x_norm: right_x / 32.0,
        right_y_norm: right_y / 32.0,
        left_x_norm: (32.0 - left_x_flipped) / 32.0,
        left_y_norm: left_y / 32.0,
        confidence: (right_conf + left_conf) * 0.5,
    })
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AsrWordEvent {
    pub text: String,
    /// `deictic` events are word-level attention triggers; `transcript` carries the final
    /// utterance text so an external model can understand the command around the deictic word.
    #[serde(default = "default_asr_event_kind")]
    pub kind: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub is_final: bool,
    /// Wall-clock emission time after local decode. `end_to_emit_ms` is signed because
    /// streaming decode can emit a word slightly before the conservative next-token onset
    /// used as its end timestamp; negative means the event led the nominal word end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub emitted_ts_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_to_emit_ms: Option<i64>,
    /// Local decode/finalization overhead measured from the VAD utterance boundary.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vad_end_to_emit_ms: Option<i64>,
}

fn default_asr_event_kind() -> String {
    "deictic".into()
}

pub fn is_deictic_word(text: &str) -> bool {
    matches!(
        text.trim().to_ascii_lowercase().replace(' ', "").as_str(),
        "this"
            | "that"
            | "here"
            | "there"
            | "it"
            | "thisone"
            | "thatone"
            | "middleone"
            | "这个"
            | "那个"
            | "这里"
            | "那里"
            | "这"
            | "那"
            | "中间那个"
            | "中间这个"
            | "左边那个"
            | "右边那个"
            | "上面那个"
            | "下面那个"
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
            // sherpa exposes token onset times. A matched word therefore ends at the next
            // token onset; the final token receives a conservative 200ms duration so the
            // Eye-Voice Span resolver does not collapse every word to its onset instant.
            let end_sec = timestamps.get(end + 1).copied().unwrap_or(start_sec + 0.2);
            events.push(AsrWordEvent {
                text,
                kind: "deictic".into(),
                start_ms: (start_sec * 1000.0).max(0.0) as u64,
                end_ms: (end_sec * 1000.0).max(0.0) as u64,
                is_final,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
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
struct SysOnlineModelConfigV1 {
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
}

#[repr(C)]
#[derive(Copy, Clone)]
struct SysOnlineModelConfigV2 {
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
struct SysOnlineRecognizerConfigV1 {
    feat_config: SysFeatureConfig,
    model_config: SysOnlineModelConfigV1,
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
struct SysOnlineRecognizerConfigV2 {
    feat_config: SysFeatureConfig,
    model_config: SysOnlineModelConfigV2,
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
    // sherpa-onnx c-api declares `int32_t start`: the trailing 4 bytes before the
    // 8-byte-aligned samples pointer are uninitialized padding. Declaring this field i64
    // swallowed that padding into the value's high bits, producing garbage-large segment
    // starts and the observed multiply-overflow panic in drain_segments.
    start: c_int,
    samples: *mut f32,
    n: c_int,
}

enum SysOnlineRecognizer {}
enum SysOnlineStream {}
enum SysVoiceActivityDetector {}

type CreateRecognizer = unsafe extern "C" fn(*const std::ffi::c_void) -> *const SysOnlineRecognizer;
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
    emitted_event_keys: HashSet<(String, String, u64, u64)>,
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
        let feat_config = SysFeatureConfig {
            sample_rate: config.sample_rate,
            feature_dim: 80,
        };
        let ctc_fst_decoder_config = SysOnlineCtcFstDecoderConfig {
            graph: null,
            max_active: 4,
        };
        let hr = SysHomophoneReplacerConfig {
            dict_dir: null,
            lexicon: null,
            rule_fsts: null,
        };
        let transducer = SysOnlineTransducerModelConfig {
            encoder,
            decoder,
            joiner,
        };
        let paraformer = SysOnlineParaformerModelConfig {
            encoder: null,
            decoder: null,
        };
        let zipformer2_ctc = SysOnlineZipformer2CtcModelConfig { model: null };
        let nemo_ctc = SysOnlineNemoCtcModelConfig { model: null };
        let t_one_ctc = SysOnlineToneCtcModelConfig { model: null };
        let major_version = api
            .version()
            .and_then(|version| version.split('.').next()?.parse::<u32>().ok());
        let recognizer = if major_version == Some(1) {
            let sys_config = SysOnlineRecognizerConfigV1 {
                feat_config,
                model_config: SysOnlineModelConfigV1 {
                    transducer,
                    paraformer,
                    zipformer2_ctc,
                    tokens,
                    num_threads: 1,
                    provider,
                    debug: 0,
                    model_type: null,
                    modeling_unit: null,
                    bpe_vocab: null,
                    tokens_buf: std::ptr::null(),
                    tokens_buf_size: 0,
                    nemo_ctc,
                    t_one_ctc,
                },
                decoding_method,
                max_active_paths: 0,
                enable_endpoint: config.enable_endpoint as c_int,
                rule1_min_trailing_silence: 2.4,
                rule2_min_trailing_silence: 1.2,
                rule3_min_utterance_length: 20.0,
                hotwords_file: null,
                hotwords_score: 0.0,
                ctc_fst_decoder_config,
                rule_fsts: null,
                rule_fars: null,
                blank_penalty: 0.0,
                hotwords_buf: std::ptr::null(),
                hotwords_buf_size: 0,
                hr,
            };
            unsafe { (api.create_recognizer)(&sys_config as *const _ as *const std::ffi::c_void) }
        } else {
            let sys_config = SysOnlineRecognizerConfigV2 {
                feat_config,
                model_config: SysOnlineModelConfigV2 {
                    transducer,
                    paraformer,
                    zipformer2_ctc,
                    tokens,
                    num_threads: 1,
                    provider,
                    debug: 0,
                    model_type: null,
                    modeling_unit: null,
                    bpe_vocab: null,
                    tokens_buf: std::ptr::null(),
                    tokens_buf_size: 0,
                    nemo_ctc,
                    t_one_ctc,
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
                ctc_fst_decoder_config,
                rule_fsts: null,
                rule_fars: null,
                blank_penalty: 0.0,
                hotwords_buf: std::ptr::null(),
                hotwords_buf_size: 0,
                hr,
            };
            unsafe { (api.create_recognizer)(&sys_config as *const _ as *const std::ffi::c_void) }
        };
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
        let utterance_complete = self.is_endpoint();
        self.current_events(utterance_complete)
    }

    pub fn finish_input(&mut self) -> AiResult<Vec<AsrWordEvent>> {
        unsafe { (self.api.input_finished)(self.stream) };
        while unsafe { (self.api.is_ready)(self.recognizer, self.stream) } != 0 {
            unsafe { (self.api.decode)(self.recognizer, self.stream) };
        }
        self.current_events(true)
    }

    pub fn is_endpoint(&self) -> bool {
        unsafe { (self.api.is_endpoint)(self.recognizer, self.stream) != 0 }
    }

    pub fn reset(&mut self) {
        unsafe { (self.api.reset_stream)(self.recognizer, self.stream) };
        self.emitted_token_cursor = 0;
        self.emitted_event_keys.clear();
    }

    fn current_events(&mut self, utterance_complete: bool) -> AiResult<Vec<AsrWordEvent>> {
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
        let transcript_text = result.text.trim().to_string();
        let timestamps = result.timestamps.unwrap_or_default();
        let total = result.tokens.len().min(timestamps.len());
        let mut events = Vec::new();
        if total > self.emitted_token_cursor {
            // Keep a small overlap so a phrase split across the previous emission boundary is still detected.
            let overlap = 3usize.min(self.emitted_token_cursor);
            let start = self.emitted_token_cursor - overlap;
            events.extend(extract_deictic_events(
                &result.tokens[start..total],
                &timestamps[start..total],
                result.is_final,
            ));
            self.emitted_token_cursor = total;
        }
        if utterance_complete && !transcript_text.is_empty() {
            let start_ms = timestamps
                .first()
                .map(|ts| (ts * 1000.0).max(0.0) as u64)
                .unwrap_or(0);
            let end_ms = timestamps
                .get(total.saturating_sub(1))
                .map(|ts| ((ts + 0.2) * 1000.0).max(0.0) as u64)
                .unwrap_or(start_ms + 200);
            events.push(AsrWordEvent {
                text: transcript_text,
                kind: "transcript".into(),
                start_ms,
                end_ms,
                is_final: true,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
            });
        }
        Ok(events
            .into_iter()
            .filter(|event| {
                self.emitted_event_keys.insert((
                    event.kind.clone(),
                    event.text.clone(),
                    event.start_ms,
                    event.end_ms,
                ))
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
                    start_sample: i64::from(sys.start),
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

pub fn sam_resized_dimensions(width: u32, height: u32, longest_side: u32) -> (u32, u32) {
    if width == 0 || height == 0 || longest_side == 0 {
        return (0, 0);
    }
    let longest = width.max(height) as f32;
    let scale = longest_side as f32 / longest;
    (
        (width as f32 * scale).round().max(1.0) as u32,
        (height as f32 * scale).round().max(1.0) as u32,
    )
}

fn preprocess_sam_hwc(frame: ImageFrame<'_>, longest_side: u32) -> AiResult<(u32, u32, Vec<f32>)> {
    frame.validate()?;
    let (out_width, out_height) = sam_resized_dimensions(frame.width, frame.height, longest_side);
    if out_width == 0 || out_height == 0 {
        return Err(AiError::InvalidConfig(
            "MobileSAM longest_side must be positive".into(),
        ));
    }
    let mut out = vec![0.0f32; out_width as usize * out_height as usize * 3];
    for y in 0..out_height as usize {
        let src_y = ((y as f32 + 0.5) * frame.height as f32 / out_height as f32 - 0.5)
            .clamp(0.0, frame.height.saturating_sub(1) as f32);
        for x in 0..out_width as usize {
            let src_x = ((x as f32 + 0.5) * frame.width as f32 / out_width as f32 - 0.5)
                .clamp(0.0, frame.width.saturating_sub(1) as f32);
            let dst = (y * out_width as usize + x) * 3;
            let (r, g, b) = sample_bilinear_clamped(frame, src_x, src_y);
            out[dst] = r;
            out[dst + 1] = g;
            out[dst + 2] = b;
        }
    }
    Ok((out_width, out_height, out))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MobileSamConfig {
    pub encoder_path: PathBuf,
    pub decoder_path: PathBuf,
    /// SAM's longest-side resize before the exported encoder pads to its square ViT input.
    pub longest_side: u32,
}

impl Default for MobileSamConfig {
    fn default() -> Self {
        Self {
            encoder_path: PathBuf::from("mobile_sam_image_encoder.onnx"),
            decoder_path: PathBuf::from("sam_mask_decoder_single.onnx"),
            longest_side: 1024,
        }
    }
}

pub struct SamImageEmbedding {
    shape: Vec<i64>,
    data: Vec<f32>,
    original_width: u32,
    original_height: u32,
    resized_width: u32,
    resized_height: u32,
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
        let (resized_width, resized_height, pixels) =
            preprocess_sam_hwc(frame, self.config.longest_side)?;
        let input =
            Tensor::from_array((vec![resized_height as i64, resized_width as i64, 3], pixels))?;
        let outputs = self.encoder.run(ort::inputs![input])?;
        let (shape, data) = outputs[0].try_extract_tensor::<f32>()?;
        Ok(SamImageEmbedding {
            shape: shape.to_vec(),
            data: data.to_vec(),
            original_width: frame.width,
            original_height: frame.height,
            resized_width,
            resized_height,
        })
    }

    pub fn segment_point(
        &mut self,
        embedding: &SamImageEmbedding,
        point: PointPrompt,
    ) -> AiResult<SegmentationMask> {
        let scale_x = embedding.resized_width as f32 / embedding.original_width.max(1) as f32;
        let scale_y = embedding.resized_height as f32 / embedding.original_height.max(1) as f32;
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

#[derive(Debug, Clone, Copy, PartialEq)]
struct LetterboxTransform {
    scale: f32,
    pad_x: f32,
    pad_y: f32,
    input_width: u32,
    input_height: u32,
}

fn round_up_to_multiple(value: u32, multiple: u32) -> u32 {
    if multiple == 0 {
        return value;
    }
    value.div_ceil(multiple) * multiple
}

fn omniparser_letterbox(
    frame_width: u32,
    frame_height: u32,
    long_side_scale: f32,
    min_long_side: u32,
    max_long_side: u32,
) -> Option<LetterboxTransform> {
    if frame_width == 0 || frame_height == 0 || min_long_side == 0 || max_long_side == 0 {
        return None;
    }
    let long_side = frame_width.max(frame_height) as f32;
    let target_long = (long_side * long_side_scale.max(0.01))
        .round()
        .clamp(min_long_side as f32, max_long_side as f32);
    let scale = target_long / long_side;
    let resized_width = (frame_width as f32 * scale).round().max(1.0) as u32;
    let resized_height = (frame_height as f32 * scale).round().max(1.0) as u32;
    let input_width = round_up_to_multiple(resized_width, 32);
    let input_height = round_up_to_multiple(resized_height, 32);
    Some(LetterboxTransform {
        scale,
        pad_x: (input_width.saturating_sub(resized_width)) as f32 * 0.5,
        pad_y: (input_height.saturating_sub(resized_height)) as f32 * 0.5,
        input_width,
        input_height,
    })
}

fn preprocess_omniparser_letterbox(
    frame: ImageFrame<'_>,
    transform: LetterboxTransform,
) -> AiResult<Vec<f32>> {
    frame.validate()?;
    let width = transform.input_width as usize;
    let height = transform.input_height as usize;
    let plane = width * height;
    let mut out = vec![114.0 / 255.0; 3 * plane];
    for y in 0..height {
        for x in 0..width {
            let resized_x = x as f32 - transform.pad_x;
            let resized_y = y as f32 - transform.pad_y;
            let src_x = resized_x / transform.scale;
            let src_y = resized_y / transform.scale;
            if src_x < 0.0
                || src_y < 0.0
                || src_x > frame.width.saturating_sub(1) as f32
                || src_y > frame.height.saturating_sub(1) as f32
            {
                continue;
            }
            let dst = y * width + x;
            let (r, g, b) = sample_bilinear_clamped(frame, src_x, src_y);
            for (channel, value) in [r, g, b].into_iter().enumerate() {
                out[channel * plane + dst] = value / 255.0;
            }
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct RawDetection {
    score: f32,
    x1: f32,
    y1: f32,
    x2: f32,
    y2: f32,
}

fn sigmoid(value: f32) -> f32 {
    1.0 / (1.0 + (-value).exp())
}

fn decode_omniparser_stride(
    cls_shape: &[i64],
    cls: &[f32],
    box_shape: &[i64],
    boxes: &[f32],
    stride: f32,
    threshold: f32,
    transform: LetterboxTransform,
) -> Vec<RawDetection> {
    if cls_shape.len() != 4 || box_shape.len() != 4 {
        return Vec::new();
    }
    let height = usize::try_from(cls_shape[2]).unwrap_or(0);
    let width = usize::try_from(cls_shape[3]).unwrap_or(0);
    if height == 0 || width == 0 || box_shape[1] != 4 {
        return Vec::new();
    }
    let cells = height * width;
    if cls.len() < cells || boxes.len() < cells * 4 {
        return Vec::new();
    }
    let mut out = Vec::new();
    for y in 0..height {
        for x in 0..width {
            let cell = y * width + x;
            let score = sigmoid(cls[cell]);
            if score < threshold {
                continue;
            }
            let l = boxes[cell] * stride;
            let t = boxes[cells + cell] * stride;
            let r = boxes[cells * 2 + cell] * stride;
            let b = boxes[cells * 3 + cell] * stride;
            let cx = x as f32 + 0.5;
            let cy = y as f32 + 0.5;
            let x1 = (cx * stride - l - transform.pad_x) / transform.scale;
            let y1 = (cy * stride - t - transform.pad_y) / transform.scale;
            let x2 = (cx * stride + r - transform.pad_x) / transform.scale;
            let y2 = (cy * stride + b - transform.pad_y) / transform.scale;
            if x2 > x1 && y2 > y1 {
                out.push(RawDetection {
                    score,
                    x1,
                    y1,
                    x2,
                    y2,
                });
            }
        }
    }
    out
}

fn detection_iou(a: RawDetection, b: RawDetection) -> f32 {
    let x1 = a.x1.max(b.x1);
    let y1 = a.y1.max(b.y1);
    let x2 = a.x2.min(b.x2);
    let y2 = a.y2.min(b.y2);
    let intersection = (x2 - x1).max(0.0) * (y2 - y1).max(0.0);
    if intersection <= 0.0 {
        return 0.0;
    }
    let area_a = (a.x2 - a.x1).max(0.0) * (a.y2 - a.y1).max(0.0);
    let area_b = (b.x2 - b.x1).max(0.0) * (b.y2 - b.y1).max(0.0);
    intersection / (area_a + area_b - intersection).max(f32::EPSILON)
}

fn nms_detections(
    mut detections: Vec<RawDetection>,
    iou_threshold: f32,
    max_boxes: usize,
) -> Vec<RawDetection> {
    detections.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut kept: Vec<RawDetection> = Vec::new();
    'outer: for detection in detections {
        for existing in &kept {
            if detection_iou(detection, *existing) > iou_threshold {
                continue 'outer;
            }
        }
        kept.push(detection);
        if kept.len() >= max_boxes {
            break;
        }
    }
    kept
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
    pub long_side_scale: f32,
    pub min_long_side: u32,
    pub max_long_side: u32,
    pub nms_iou: f32,
    pub max_boxes: usize,
}

impl Default for OmniParserConfig {
    fn default() -> Self {
        Self {
            model_path: PathBuf::from("omniparser_icon_detect.onnx"),
            input_width: 1024,
            input_height: 1024,
            normalization: ImageNormalization::zero_to_one(),
            score_threshold: 0.05,
            long_side_scale: 0.6667,
            min_long_side: 640,
            max_long_side: 2560,
            nms_iou: 0.1,
            max_boxes: 300,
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
        let transform = omniparser_letterbox(
            frame.width,
            frame.height,
            self.config.long_side_scale,
            self.config.min_long_side,
            self.config.max_long_side,
        )
        .ok_or_else(|| AiError::InvalidInput("empty OmniParser input frame".into()))?;
        let pixels = preprocess_omniparser_letterbox(frame, transform)?;
        let input = Tensor::from_array((
            vec![
                1_i64,
                3,
                transform.input_height as i64,
                transform.input_width as i64,
            ],
            pixels,
        ))?;
        let outputs = self.session.run(ort::inputs![input])?;
        if outputs.len() >= 6 {
            let mut detections = Vec::new();
            for (index, stride) in [(0usize, 8.0f32), (2, 16.0), (4, 32.0)] {
                let (cls_shape, cls) = outputs[index].try_extract_tensor::<f32>()?;
                let (box_shape, boxes) = outputs[index + 1].try_extract_tensor::<f32>()?;
                detections.extend(decode_omniparser_stride(
                    cls_shape,
                    cls,
                    box_shape,
                    boxes,
                    stride,
                    self.config.score_threshold,
                    transform,
                ));
            }
            return Ok(
                nms_detections(detections, self.config.nms_iou, self.config.max_boxes)
                    .into_iter()
                    .map(|detection| DesktopElement {
                        label: "interactable_region".into(),
                        score: detection.score,
                        x: detection.x1.max(0.0),
                        y: detection.y1.max(0.0),
                        width: (detection.x2 - detection.x1).max(0.0),
                        height: (detection.y2 - detection.y1).max(0.0),
                    })
                    .collect(),
            );
        }

        // Compatibility path for older detector exports with postprocessing baked into the graph.
        let scale_x = frame.width as f32 / transform.input_width as f32;
        let scale_y = frame.height as f32 / transform.input_height as f32;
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
    fn sam_resize_preserves_aspect_ratio() {
        assert_eq!(sam_resized_dimensions(1920, 1080, 1024), (1024, 576));
        assert_eq!(sam_resized_dimensions(640, 1280, 1024), (512, 1024));
    }

    #[test]
    fn omniparser_stride_decoder_applies_sigmoid_ltrb_and_inverse_letterbox() {
        let transform = LetterboxTransform {
            scale: 0.5,
            pad_x: 0.0,
            pad_y: 8.0,
            input_width: 64,
            input_height: 64,
        };
        let cls_shape = [1, 1, 8, 8];
        let box_shape = [1, 4, 8, 8];
        let mut cls = vec![-20.0f32; 64];
        cls[2 * 8 + 3] = 20.0;
        let mut boxes = vec![0.0f32; 4 * 64];
        let cell = 2 * 8 + 3;
        boxes[cell] = 1.0;
        boxes[64 + cell] = 1.0;
        boxes[128 + cell] = 1.0;
        boxes[192 + cell] = 1.0;
        let detections =
            decode_omniparser_stride(&cls_shape, &cls, &box_shape, &boxes, 8.0, 0.5, transform);
        assert_eq!(detections.len(), 1);
        let detection = detections[0];
        assert!((detection.x1 - 40.0).abs() < 0.01);
        assert!((detection.y1 - 8.0).abs() < 0.01);
        assert!((detection.x2 - 72.0).abs() < 0.01);
        assert!((detection.y2 - 40.0).abs() < 0.01);
    }

    #[test]
    fn nms_keeps_highest_scoring_non_overlapping_box() {
        let a = RawDetection {
            score: 0.9,
            x1: 0.0,
            y1: 0.0,
            x2: 10.0,
            y2: 10.0,
        };
        let duplicate = RawDetection {
            score: 0.8,
            x1: 1.0,
            y1: 1.0,
            x2: 11.0,
            y2: 11.0,
        };
        let separate = RawDetection {
            score: 0.7,
            x1: 30.0,
            y1: 30.0,
            x2: 40.0,
            y2: 40.0,
        };
        let kept = nms_detections(vec![duplicate, separate, a], 0.1, 10);
        assert_eq!(kept.len(), 2);
        assert_eq!(kept[0].score, 0.9);
    }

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
        assert_eq!(events[1].end_ms, 500);
        assert!(is_deictic_word("中间那个"));
        assert!(is_deictic_word("that one"));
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
            raw_eye_x_norm: 0.0,
            raw_eye_y_norm: 0.0,
        });
        timeline.push_gaze(GazeSample {
            ts_ms: 180,
            x_norm: 0.8,
            y_norm: 0.9,
            confidence: 0.9,
            sigma_px: 20.0,
            raw_eye_x_norm: 0.0,
            raw_eye_y_norm: 0.0,
        });
        let binding = timeline
            .resolve_word(&AsrWordEvent {
                text: "这个".into(),
                kind: "deictic".into(),
                start_ms: 330,
                end_ms: 380,
                is_final: true,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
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
                kind: "deictic".into(),
                start_ms: 330,
                end_ms: 380,
                is_final: true,
                emitted_ts_ms: None,
                end_to_emit_ms: None,
                vad_end_to_emit_ms: None,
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
    fn openseeface_landmark_decoder_untransposes_heatmap_coordinates() {
        let config = OpenSeeFaceConfig::default();
        let plane = config.heatmap_size * config.heatmap_size;
        let mut data = vec![0.0f32; config.landmark_count * 3 * plane];
        for landmark in 0..config.landmark_count {
            data[landmark * plane] = 0.1;
        }
        let landmark = 36;
        let row = 10usize;
        let column = 20usize;
        let index = row * config.heatmap_size + column;
        data[landmark * plane + index] = 0.95;
        data[(config.landmark_count + landmark) * plane + index] = 0.5;
        data[(config.landmark_count * 2 + landmark) * plane + index] = 0.5;

        let decoded = decode_openseeface_landmarks(&data, &config).unwrap();
        let point = decoded.points[landmark];
        let expected_x = 223.0 * column as f32 / 27.0 / 224.0;
        let expected_y = 223.0 * row as f32 / 27.0 / 224.0;
        assert!((point.x_norm - expected_x).abs() < 1e-5);
        assert!((point.y_norm - expected_y).abs() < 1e-5);
    }

    #[test]
    fn openseeface_gaze_decoder_reads_split_heatmaps_and_unflips_left_x() {
        let mut data = vec![0.5f32; 2 * 3 * 8 * 8];
        for eye in 0..2 {
            data[eye * 3 * 8 * 8..(eye + 1) * 3 * 8 * 8].fill(0.0);
        }
        let row = 3usize;
        let column = 4usize;
        let index = row * 8 + column;
        for eye in 0..2 {
            let base = eye * 3 * 8 * 8;
            data[base + index] = 0.9;
            data[base + 64 + index] = 0.5;
            data[base + 128 + index] = 0.5;
        }
        let decoded = decode_openseeface_gaze(&data).unwrap();
        let model_x = 32.0 * row as f32 / 8.0;
        let model_y = 32.0 * column as f32 / 8.0;
        assert!((decoded.right_x_norm - model_x / 32.0).abs() < 1e-5);
        assert!((decoded.right_y_norm - model_y / 32.0).abs() < 1e-5);
        assert!((decoded.left_x_norm - (32.0 - model_x) / 32.0).abs() < 1e-5);
        assert!((decoded.left_y_norm - model_y / 32.0).abs() < 1e-5);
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
