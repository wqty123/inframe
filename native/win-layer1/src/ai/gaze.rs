//! P2-1 — OpenSeeFace gaze pipeline (preprocess → [`ModelHost`] → postprocess).
//!
//! ## Adapter contract
//! - Input: one webcam frame ([`FrameView`], `BGRA8` or `RGB8`) + `ts_ms`.
//! - Preprocess: RGB conversion → [`FitMode`] fit (letterbox by default) →
//!   bilinear resize → per-channel normalization → `NCHW` `f32`
//!   `[1, 3, input_height, input_width]` tensor (see [`super::transform`]).
//! - Host model: [`MODEL_GAZE`] (see [`super::host::builtin_specs`]) returning
//!   `gaze` `[1, 2]`, `confidence` `[1]`, and optionally `uncertainty` `[1]` and
//!   `landmarks` `[1, 68, 3]` (xyz triples in model-input canvas pixels).
//! - Postprocess: `gaze_bipolar` maps `[-1, 1]` → `[0, 1]`; coordinates are
//!   clamped to `[0, 1]`. `confidence` is optional-logit; samples below
//!   `min_confidence` are rejected (`Ok(None)`), NaN/±inf anywhere is an error.
//!   `sigma_px` grows with model uncertainty and frame-to-frame landmark
//!   jitter: `sigma = clamp(base + gain * max(u_model, u_jitter), min, max)`.
//!
//! The output [`ExternalGazeSample`] matches the runtime's normalized gaze
//! sample contract (`ExternalGazeStreamAdapter.pushSample`); use
//! [`ExternalGazeSample::to_runtime_json`] for the camelCase IPC shape.

use serde::Serialize;

use super::error::AiError;
use super::frame::FrameView;
use super::host::{ModelHost, MODEL_GAZE};
use super::tensor::{Inputs, Outputs, Tensor};
use super::transform::{preprocess_nchw, ChannelNorm, FitMode, LetterboxTransform, MAX_MODEL_INPUT_DIM};

/// Configuration of the OpenSeeFace gaze adapter.
#[derive(Debug, Clone, PartialEq)]
pub struct GazeConfig {
    /// Host model id (default [`MODEL_GAZE`]).
    pub model_id: String,
    /// Model input tensor name.
    pub input_name: String,
    /// Model input canvas width in pixels (224 for OpenSeeFace).
    pub input_width: u32,
    /// Model input canvas height in pixels.
    pub input_height: u32,
    /// Fit mode used to map the frame onto the canvas.
    pub fit: FitMode,
    /// Per-channel normalization applied after `v / 255`.
    pub norm: ChannelNorm,
    /// Output tensor name for the 2-D gaze estimate.
    pub gaze_output: String,
    /// Output tensor name for the face/gaze confidence scalar.
    pub confidence_output: String,
    /// `true` when the confidence output is a logit (sigmoid applied).
    pub confidence_is_logit: bool,
    /// `true` when gaze outputs are bipolar `[-1, 1]` (mapped to `[0, 1]`);
    /// `false` when they are already normalized `[0, 1]`.
    pub gaze_bipolar: bool,
    /// Optional scalar uncertainty output in `[0, 1]` (`>= 0`, clamped to 1).
    pub uncertainty_output: Option<String>,
    /// Optional landmark output (`x, y, z` triples in model-input canvas pixels).
    pub landmarks_output: Option<String>,
    /// Minimum confidence; samples below it are rejected fail-closed.
    pub min_confidence: f32,
    /// Base sigma in screen pixels when uncertainty is zero.
    pub base_sigma_px: f32,
    /// Additional sigma in screen pixels at maximum uncertainty.
    pub sigma_gain_px: f32,
    /// Lower sigma clamp in pixels.
    pub min_sigma_px: f32,
    /// Upper sigma clamp in pixels.
    pub max_sigma_px: f32,
    /// Normalized per-landmark RMS displacement mapped to uncertainty `1.0`.
    pub jitter_full_scale: f32,
    /// Maximum number of landmarks accepted (guards against oversized outputs).
    pub max_landmarks: usize,
}

impl GazeConfig {
    /// Default OpenSeeFace adapter configuration (224×224 letterboxed RGB,
    /// half-range normalization, logit confidence, uncertainty + 68 landmarks).
    pub fn openseeface() -> Self {
        Self {
            model_id: MODEL_GAZE.to_string(),
            input_name: "input".to_string(),
            input_width: 224,
            input_height: 224,
            fit: FitMode::Letterbox,
            norm: ChannelNorm::HALF_RANGE,
            gaze_output: "gaze".to_string(),
            confidence_output: "confidence".to_string(),
            confidence_is_logit: true,
            gaze_bipolar: true,
            uncertainty_output: Some("uncertainty".to_string()),
            landmarks_output: Some("landmarks".to_string()),
            min_confidence: 0.65,
            base_sigma_px: 65.0,
            sigma_gain_px: 180.0,
            min_sigma_px: 20.0,
            max_sigma_px: 400.0,
            jitter_full_scale: 0.02,
            max_landmarks: 68,
        }
    }

    /// Validates all configuration invariants.
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |detail: String| AiError::invalid("gaze.config", detail);
        if self.model_id.trim().is_empty() {
            return Err(bad("model_id must not be empty".into()));
        }
        for (label, name) in [
            ("input_name", &self.input_name),
            ("gaze_output", &self.gaze_output),
            ("confidence_output", &self.confidence_output),
        ] {
            if name.trim().is_empty() {
                return Err(bad(format!("{label} must not be empty")));
            }
        }
        for (label, opt) in [
            ("uncertainty_output", &self.uncertainty_output),
            ("landmarks_output", &self.landmarks_output),
        ] {
            if let Some(name) = opt {
                if name.trim().is_empty() {
                    return Err(bad(format!("{label} must not be an empty name")));
                }
            }
        }
        if self.input_width == 0
            || self.input_height == 0
            || self.input_width > MAX_MODEL_INPUT_DIM
            || self.input_height > MAX_MODEL_INPUT_DIM
        {
            return Err(bad(format!(
                "input dims {}x{} out of range 1..={MAX_MODEL_INPUT_DIM}",
                self.input_width, self.input_height
            )));
        }
        self.norm.validate()?;
        if !self.min_confidence.is_finite() || !(0.0..=1.0).contains(&self.min_confidence) {
            return Err(bad(format!(
                "min_confidence {} must be within [0, 1]",
                self.min_confidence
            )));
        }
        for (label, v) in [
            ("base_sigma_px", self.base_sigma_px),
            ("sigma_gain_px", self.sigma_gain_px),
            ("min_sigma_px", self.min_sigma_px),
            ("max_sigma_px", self.max_sigma_px),
        ] {
            if !v.is_finite() || v < 0.0 {
                return Err(bad(format!("{label} {v} must be finite and >= 0")));
            }
        }
        if self.min_sigma_px > self.max_sigma_px {
            return Err(bad("min_sigma_px must be <= max_sigma_px".into()));
        }
        if self.base_sigma_px < self.min_sigma_px || self.base_sigma_px > self.max_sigma_px {
            return Err(bad("base_sigma_px must lie within [min_sigma_px, max_sigma_px]".into()));
        }
        if !self.jitter_full_scale.is_finite() || self.jitter_full_scale <= 0.0 {
            return Err(bad("jitter_full_scale must be finite and > 0".into()));
        }
        if self.max_landmarks == 0 || self.max_landmarks > 512 {
            return Err(bad("max_landmarks must be within 1..=512".into()));
        }
        Ok(())
    }
}

/// Standardized normalized gaze sample (screen-space), serialized in the
/// canonical `snake_case` form; see [`Self::to_runtime_json`] for the shape
/// consumed by `@inframe/runtime`'s `ExternalGazeStreamAdapter`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ExternalGazeSample {
    /// Frame timestamp in milliseconds.
    pub ts_ms: u64,
    /// Normalized screen X in `[0, 1]`.
    pub x_norm: f32,
    /// Normalized screen Y in `[0, 1]`.
    pub y_norm: f32,
    /// Confidence in `[0, 1]` (always `>= min_confidence` for emitted samples).
    pub confidence: f32,
    /// Estimated 1-sigma spatial uncertainty in screen pixels.
    pub sigma_px: f32,
}

impl ExternalGazeSample {
    /// Checks the runtime invariants (`pushSample` rejects non-finite values
    /// and out-of-range coordinates).
    pub fn is_valid(&self) -> bool {
        self.x_norm.is_finite()
            && self.y_norm.is_finite()
            && self.confidence.is_finite()
            && self.sigma_px.is_finite()
            && (0.0..=1.0).contains(&self.x_norm)
            && (0.0..=1.0).contains(&self.y_norm)
            && (0.0..=1.0).contains(&self.confidence)
            && self.sigma_px >= 0.0
    }

    /// Converts to the runtime's `ExternalGazeSample` JSON shape
    /// (`{ tsMs, xNorm, yNorm, confidence, sourceSigmaPx }`).
    pub fn to_runtime_json(&self) -> serde_json::Value {
        serde_json::json!({
            "tsMs": self.ts_ms,
            "xNorm": self.x_norm,
            "yNorm": self.y_norm,
            "confidence": self.confidence,
            "sourceSigmaPx": self.sigma_px,
        })
    }
}

/// Stateful gaze pipeline: preprocessing, host invocation and fail-closed
/// post-processing. Holds the previous frame's landmarks for jitter-based sigma.
#[derive(Debug, Clone)]
pub struct GazePipeline {
    config: GazeConfig,
    prev_landmarks: Option<Vec<[f32; 2]>>,
    prev_source: Option<(u32, u32)>,
}

impl GazePipeline {
    /// Creates a pipeline after validating `config`.
    pub fn new(config: GazeConfig) -> Result<Self, AiError> {
        config.validate()?;
        Ok(Self {
            config,
            prev_landmarks: None,
            prev_source: None,
        })
    }

    /// The validated configuration.
    pub fn config(&self) -> &GazeConfig {
        &self.config
    }

    /// Clears temporal state (call when the webcam stream restarts or the face
    /// is lost for a long period).
    pub fn reset(&mut self) {
        self.prev_landmarks = None;
        self.prev_source = None;
    }

    /// Preprocesses `frame` into the `NCHW` model input tensor and its transform.
    pub fn preprocess(
        &self,
        frame: &FrameView<'_>,
    ) -> Result<(Tensor, LetterboxTransform), AiError> {
        preprocess_nchw(
            frame,
            self.config.input_width,
            self.config.input_height,
            self.config.fit,
            &self.config.norm,
        )
    }

    /// Runs the full pipeline for one frame.
    ///
    /// Returns `Ok(None)` when the model ran successfully but the sample was
    /// rejected fail-closed (confidence below `min_confidence`). Returns `Err`
    /// for malformed frames, host failures, missing/ill-typed outputs, NaN/±inf
    /// values or invalid landmark counts.
    pub fn infer(
        &mut self,
        host: &dyn ModelHost,
        frame: &FrameView<'_>,
        ts_ms: u64,
    ) -> Result<Option<ExternalGazeSample>, AiError> {
        let (tensor, transform) = self.preprocess(frame)?;
        let mut inputs = Inputs::new();
        inputs.push(self.config.input_name.clone(), tensor);
        let outputs = host.run(&self.config.model_id, inputs)?;
        let model_id = self.config.model_id.as_str();

        // --- gaze xy -------------------------------------------------------
        let (gaze_shape, gaze) = outputs.require_f32(model_id, &self.config.gaze_output)?;
        if gaze.len() != 2 || gaze_shape.last() != Some(&2) {
            return Err(AiError::ShapeMismatch {
                tensor: self.config.gaze_output.clone(),
                expected: "[..., 2] f32".to_string(),
                got: gaze_shape.to_vec(),
            });
        }
        for (i, v) in gaze.iter().enumerate() {
            if !v.is_finite() {
                return Err(AiError::non_finite(
                    "gaze.postprocess",
                    format!("{}[{i}] is {v}", self.config.gaze_output),
                ));
            }
        }

        // --- confidence ----------------------------------------------------
        let confidence = self.decode_confidence(&outputs)?;

        // --- fail-closed confidence gate -------------------------------------
        // Checked before the optional outputs are consumed: a rejected frame is
        // not worth parsing further and must not seed jitter for the next one.
        if confidence < self.config.min_confidence {
            self.prev_landmarks = None;
            self.prev_source = None;
            return Ok(None);
        }

        // --- optional uncertainty -------------------------------------------
        let mut u_model = 0.0f32;
        if let Some(name) = &self.config.uncertainty_output {
            let (shape, data) = outputs.require_f32(model_id, name)?;
            if data.len() != 1 {
                return Err(AiError::ShapeMismatch {
                    tensor: name.clone(),
                    expected: "1 f32 element".to_string(),
                    got: shape.to_vec(),
                });
            }
            let v = data[0];
            if !v.is_finite() {
                return Err(AiError::non_finite(
                    "gaze.postprocess",
                    format!("{name} is {v}"),
                ));
            }
            if v < 0.0 {
                return Err(AiError::bad_output(
                    model_id,
                    format!("{name} must be >= 0, got {v}"),
                ));
            }
            u_model = v.min(1.0);
        }

        // --- optional landmarks → jitter uncertainty -------------------------
        let landmarks = match &self.config.landmarks_output {
            Some(name) => {
                let (_, data) = outputs.require_f32(model_id, name)?;
                Some(self.decode_landmarks(data, &transform)?)
            }
            None => None,
        };
        let u_jitter = self.update_jitter(landmarks.as_deref(), &transform);

        let uncertainty = u_model.max(u_jitter);

        let sigma_raw = self.config.base_sigma_px + self.config.sigma_gain_px * uncertainty;
        let sigma_px = sigma_raw.clamp(self.config.min_sigma_px, self.config.max_sigma_px);
        if !sigma_px.is_finite() {
            return Err(AiError::non_finite("gaze.postprocess", "sigma_px is not finite"));
        }

        let x_norm = map_gaze_axis(gaze[0], self.config.gaze_bipolar).clamp(0.0, 1.0);
        let y_norm = map_gaze_axis(gaze[1], self.config.gaze_bipolar).clamp(0.0, 1.0);

        let sample = ExternalGazeSample {
            ts_ms,
            x_norm,
            y_norm,
            confidence: confidence.clamp(0.0, 1.0),
            sigma_px,
        };
        if !sample.is_valid() {
            return Err(AiError::non_finite(
                "gaze.postprocess",
                "assembled sample violates range invariants",
            ));
        }
        Ok(Some(sample))
    }

    fn decode_confidence(&self, outputs: &Outputs) -> Result<f32, AiError> {
        let model_id = self.config.model_id.as_str();
        let name = &self.config.confidence_output;
        let (shape, data) = outputs.require_f32(model_id, name)?;
        if data.len() != 1 {
            return Err(AiError::ShapeMismatch {
                tensor: name.clone(),
                expected: "1 f32 element".to_string(),
                got: shape.to_vec(),
            });
        }
        let raw = data[0];
        if !raw.is_finite() {
            return Err(AiError::non_finite(
                "gaze.postprocess",
                format!("{name} is {raw}"),
            ));
        }
        let confidence = if self.config.confidence_is_logit {
            sigmoid(raw)
        } else {
            raw.clamp(0.0, 1.0)
        };
        Ok(confidence.clamp(0.0, 1.0))
    }

    fn decode_landmarks(
        &self,
        data: &[f32],
        transform: &LetterboxTransform,
    ) -> Result<Vec<[f32; 2]>, AiError> {
        let model_id = self.config.model_id.as_str();
        if data.len() % 3 != 0 {
            return Err(AiError::bad_output(
                model_id,
                format!(
                    "landmarks tensor has {} elements; expected a multiple of 3 (x,y,z triples)",
                    data.len()
                ),
            ));
        }
        let count = data.len() / 3;
        if count == 0 || count > self.config.max_landmarks {
            return Err(AiError::bad_output(
                model_id,
                format!(
                    "landmark count {count} out of accepted range 1..={}",
                    self.config.max_landmarks
                ),
            ));
        }
        for (i, v) in data.iter().enumerate() {
            if !v.is_finite() {
                return Err(AiError::non_finite(
                    "gaze.postprocess",
                    format!("landmark element {i} is {v}"),
                ));
            }
        }
        let mut pts = Vec::with_capacity(count);
        for i in 0..count {
            let mx = data[i * 3];
            let my = data[i * 3 + 1];
            let (nx, ny) = transform.inverse_normalized(mx, my);
            pts.push([nx, ny]);
        }
        Ok(pts)
    }

    /// Compares `current` landmarks (source-normalized) with the previous frame
    /// and maps the RMS displacement to an uncertainty in `[0, 1]`. Updates the
    /// stored landmarks. Frames with different source sizes or landmark counts
    /// reset the comparison (uncertainty 0).
    fn update_jitter(
        &mut self,
        current: Option<&[[f32; 2]]>,
        transform: &LetterboxTransform,
    ) -> f32 {
        let Some(cur) = current else {
            self.prev_landmarks = None;
            self.prev_source = None;
            return 0.0;
        };
        let src = (transform.src_width, transform.src_height);
        let mut u = 0.0f32;
        if let Some(prev) = &self.prev_landmarks {
            if prev.len() == cur.len() && self.prev_source == Some(src) {
                let mut sum_sq = 0.0f64;
                for (a, b) in prev.iter().zip(cur.iter()) {
                    let dx = (a[0] - b[0]) as f64;
                    let dy = (a[1] - b[1]) as f64;
                    sum_sq += dx * dx + dy * dy;
                }
                let rms = (sum_sq / cur.len() as f64).sqrt() as f32;
                u = (rms / self.config.jitter_full_scale).clamp(0.0, 1.0);
            }
        }
        self.prev_landmarks = Some(cur.to_vec());
        self.prev_source = Some(src);
        u
    }
}

/// Stateful gaze stream wrapper that enforces strictly increasing timestamps
/// (mirroring the runtime `ExternalGazeStreamAdapter.pushSample` contract).
#[derive(Debug, Clone)]
pub struct GazeStream {
    pipeline: GazePipeline,
    last_ts_ms: Option<u64>,
}

impl GazeStream {
    /// Wraps a validated gaze pipeline.
    pub fn new(config: GazeConfig) -> Result<Self, AiError> {
        Ok(Self {
            pipeline: GazePipeline::new(config)?,
            last_ts_ms: None,
        })
    }

    /// Borrows the underlying pipeline.
    pub fn pipeline(&self) -> &GazePipeline {
        &self.pipeline
    }

    /// Timestamp of the most recently emitted sample.
    pub fn last_ts_ms(&self) -> Option<u64> {
        self.last_ts_ms
    }

    /// Resets temporal state and the timestamp guard.
    pub fn reset(&mut self) {
        self.pipeline.reset();
        self.last_ts_ms = None;
    }

    /// Pushes one frame. Non-monotonic timestamps (`ts_ms <= last emitted ts`)
    /// fail closed with [`AiError::InvalidInput`].
    pub fn push(
        &mut self,
        host: &dyn ModelHost,
        frame: &FrameView<'_>,
        ts_ms: u64,
    ) -> Result<Option<ExternalGazeSample>, AiError> {
        if let Some(last) = self.last_ts_ms {
            if ts_ms <= last {
                return Err(AiError::invalid(
                    "gaze.stream",
                    format!("timestamp {ts_ms} ms is not greater than last emitted {last} ms"),
                ));
            }
        }
        let sample = self.pipeline.infer(host, frame, ts_ms)?;
        if sample.is_some() {
            self.last_ts_ms = Some(ts_ms);
        }
        Ok(sample)
    }
}

#[inline]
fn map_gaze_axis(v: f32, bipolar: bool) -> f32 {
    if bipolar {
        (v + 1.0) * 0.5
    } else {
        v
    }
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::frame::PixelFormat;
    use crate::ai::host::{outputs_from_f32, FakeModelHost};

    fn solid_rgb(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        rgb.iter().copied().cycle().take((w * h * 3) as usize).collect()
    }

    fn solid_frame(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        solid_rgb(w, h, rgb)
    }

    /// Minimal config: 4x4 canvas, no optional outputs, probability confidence.
    fn tiny_config() -> GazeConfig {
        let mut cfg = GazeConfig::openseeface();
        cfg.input_width = 4;
        cfg.input_height = 4;
        cfg.uncertainty_output = None;
        cfg.landmarks_output = None;
        cfg
    }

    fn gaze_outputs(gx: f32, gy: f32, conf_logit: f32) -> Outputs {
        outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![gx, gy]),
            ("confidence", vec![1], vec![conf_logit]),
        ])
    }

    #[test]
    fn default_config_and_tiny_config_validate() {
        assert!(GazeConfig::openseeface().validate().is_ok());
        assert!(tiny_config().validate().is_ok());
    }

    #[test]
    fn config_validation_rejects_bad_values() {
        let mut cfg = GazeConfig::openseeface();
        cfg.min_confidence = 1.5;
        assert!(matches!(cfg.validate(), Err(AiError::InvalidInput { .. })));
        let mut cfg = GazeConfig::openseeface();
        cfg.input_width = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = GazeConfig::openseeface();
        cfg.min_sigma_px = 100.0;
        cfg.max_sigma_px = 50.0;
        assert!(cfg.validate().is_err());
        let mut cfg = GazeConfig::openseeface();
        cfg.base_sigma_px = 500.0; // above max 400
        assert!(cfg.validate().is_err());
        let mut cfg = GazeConfig::openseeface();
        cfg.jitter_full_scale = 0.0;
        assert!(cfg.validate().is_err());
        let mut cfg = GazeConfig::openseeface();
        cfg.model_id = String::new();
        assert!(cfg.validate().is_err());
        assert!(GazePipeline::new(cfg).is_err());
    }

    #[test]
    fn preprocessing_letterboxes_and_normalizes_before_host_call() {
        // 8x4 source → 4x4 canvas: scale 0.5 → 4x2 content, pad_top = 1.
        let data = solid_frame(8, 4, [255, 128, 0]);
        let frame = FrameView::new(8, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.norm = ChannelNorm::HALF_RANGE;
        cfg.gaze_bipolar = false;
        cfg.confidence_is_logit = false;
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.25, 0.75]),
            ("confidence", vec![1], vec![0.9]),
        ]));
        let sample = pipe.infer(&host, &frame, 10).unwrap().unwrap();
        assert_eq!((sample.x_norm, sample.y_norm), (0.25, 0.75));

        let calls = host.calls();
        assert_eq!(calls.len(), 1);
        assert_eq!(calls[0].model_id, MODEL_GAZE);
        let input = calls[0].inputs.get("input").expect("input tensor");
        assert_eq!(input.shape(), &[1, 3, 4, 4]);
        let f = input.as_f32().unwrap();
        let plane = 16;
        // R channel: 255 -> +1.0, G: 128 -> ~0.00392, B: 0 -> -1.0
        assert_eq!(f[0], -1.0); // row 0 is letterbox padding (black) -> -1
        assert_eq!(f[4], 1.0); // R row 1 content
        assert_eq!(f[12], -1.0); // row 3 padding
        assert_eq!(f[plane + 4], (128.0 / 255.0 - 0.5) / 0.5);
        assert_eq!(f[2 * plane + 4], -1.0);
        // Row 2 content also filled.
        assert_eq!(f[8], 1.0);
    }

    #[test]
    fn fake_host_end_to_end_with_uncertainty() {
        let data = solid_frame(4, 4, [10, 20, 30]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.uncertainty_output = Some("uncertainty".into());
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.2, -0.4]),
            ("confidence", vec![1], vec![2.0]),
            ("uncertainty", vec![1], vec![0.5]),
        ]));
        let sample = pipe.infer(&host, &frame, 1234).unwrap().unwrap();
        assert_eq!(sample.ts_ms, 1234);
        assert!((sample.x_norm - 0.6).abs() < 1e-6);
        assert!((sample.y_norm - 0.3).abs() < 1e-6);
        let expected_conf = 1.0 / (1.0 + (-2.0f32).exp());
        assert!((sample.confidence - expected_conf).abs() < 1e-6);
        // sigma = 65 + 180 * 0.5 = 155
        assert!((sample.sigma_px - 155.0).abs() < 1e-4);
        assert!(sample.is_valid());
        assert_eq!(host.pending(MODEL_GAZE), 0);

        let json = sample.to_runtime_json();
        assert_eq!(json["tsMs"], 1234);
        assert!((json["xNorm"].as_f64().unwrap() - 0.6).abs() < 1e-5);
        assert!((json["yNorm"].as_f64().unwrap() - 0.3).abs() < 1e-5);
        assert!(json["sourceSigmaPx"].as_f64().unwrap() > 154.9);
        assert!(json.get("confidence").is_some());
    }

    #[test]
    fn out_of_range_gaze_and_confidence_are_clamped() {
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut pipe = GazePipeline::new(tiny_config()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_GAZE, gaze_outputs(5.0, -9.0, 50.0));
        let s = pipe.infer(&host, &frame, 1).unwrap().unwrap();
        assert_eq!((s.x_norm, s.y_norm), (1.0, 0.0));
        assert!(s.confidence <= 1.0 && s.confidence > 0.999);
        host.push_outputs(MODEL_GAZE, gaze_outputs(-100.0, 100.0, -50.0));
        // Low confidence after clamping the logit -> rejected.
        assert!(pipe.infer(&host, &frame, 2).unwrap().is_none());

        // Probability mode: out-of-range probability is clamped too.
        let mut cfg = tiny_config();
        cfg.confidence_is_logit = false;
        cfg.gaze_bipolar = false;
        cfg.min_confidence = 0.1;
        let mut pipe = GazePipeline::new(cfg).unwrap();
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![-0.25, 1.5]),
            ("confidence", vec![1], vec![1.2]),
        ]));
        let s = pipe.infer(&host, &frame, 3).unwrap().unwrap();
        assert_eq!((s.x_norm, s.y_norm), (0.0, 1.0));
        assert_eq!(s.confidence, 1.0);
    }

    #[test]
    fn nan_and_inf_outputs_are_rejected() {
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.uncertainty_output = Some("uncertainty".into());
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();

        // NaN gaze.
        host.push_outputs(MODEL_GAZE, gaze_outputs(f32::NAN, 0.0, 2.0));
        assert!(matches!(
            pipe.infer(&host, &frame, 1),
            Err(AiError::NonFiniteValue { .. })
        ));
        // Inf gaze.
        host.push_outputs(MODEL_GAZE, gaze_outputs(0.0, f32::INFINITY, 2.0));
        assert!(matches!(
            pipe.infer(&host, &frame, 2),
            Err(AiError::NonFiniteValue { .. })
        ));
        // NaN confidence.
        host.push_outputs(MODEL_GAZE, gaze_outputs(0.0, 0.0, f32::NAN));
        assert!(matches!(
            pipe.infer(&host, &frame, 3),
            Err(AiError::NonFiniteValue { .. })
        ));
        // NaN uncertainty.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("uncertainty", vec![1], vec![f32::NAN]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 4),
            Err(AiError::NonFiniteValue { .. })
        ));
        // Negative uncertainty is invalid model output.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("uncertainty", vec![1], vec![-0.1]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 5),
            Err(AiError::InvalidModelOutput { .. })
        ));
    }

    #[test]
    fn low_confidence_fails_closed_and_missing_outputs_error() {
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut pipe = GazePipeline::new(tiny_config()).unwrap();
        let host = FakeModelHost::new();
        // sigmoid(-3) ~= 0.047 < 0.65
        host.push_outputs(MODEL_GAZE, gaze_outputs(0.0, 0.0, -3.0));
        assert!(pipe.infer(&host, &frame, 1).unwrap().is_none());

        // Missing confidence tensor.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![("gaze", vec![1, 2], vec![0.0, 0.0])]));
        assert!(matches!(
            pipe.infer(&host, &frame, 2),
            Err(AiError::MissingOutput { .. })
        ));
        // Wrong gaze shape.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 3], vec![0.0, 0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 3),
            Err(AiError::ShapeMismatch { .. })
        ));
        // Wrong confidence shape.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![2], vec![2.0, 2.0]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 4),
            Err(AiError::ShapeMismatch { .. })
        ));
        // No scripted response -> host error propagates.
        assert!(matches!(
            pipe.infer(&host, &frame, 5),
            Err(AiError::Backend { .. })
        ));
    }

    #[test]
    fn landmark_jitter_drives_sigma_and_is_bounded() {
        let data = solid_frame(8, 8, [0, 0, 0]);
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        // 8x8 canvas: scale = min(8/8, 8/8) = 1 → identity transform.
        let mut cfg = tiny_config();
        cfg.input_width = 8;
        cfg.input_height = 8;
        cfg.gaze_bipolar = false;
        cfg.confidence_is_logit = false;
        cfg.landmarks_output = Some("landmarks".into());
        cfg.base_sigma_px = 50.0;
        cfg.sigma_gain_px = 100.0;
        cfg.min_sigma_px = 10.0;
        cfg.max_sigma_px = 120.0;
        cfg.jitter_full_scale = 0.1;
        cfg.min_confidence = 0.5;
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();

        let make = |shift: f32| {
            outputs_from_f32(vec![
                ("gaze", vec![1, 2], vec![0.0, 0.0]),
                ("confidence", vec![1], vec![0.9]),
                ("landmarks", vec![1, 3, 3], vec![
                    2.0 + shift, 2.0, 0.0,
                    6.0 + shift, 2.0, 0.0,
                    4.0 + shift, 6.0, 0.0,
                ]),
            ])
        };

        // First frame: no previous landmarks -> uncertainty 0 -> base sigma.
        host.push_outputs(MODEL_GAZE, make(0.0));
        let s1 = pipe.infer(&host, &frame, 1).unwrap().unwrap();
        assert!((s1.sigma_px - 50.0).abs() < 1e-4);

        // Second frame identical landmarks -> still base sigma.
        host.push_outputs(MODEL_GAZE, make(0.0));
        let s2 = pipe.infer(&host, &frame, 2).unwrap().unwrap();
        assert!((s2.sigma_px - 50.0).abs() < 1e-4);

        // Shift every landmark by +0.8 px = 0.1 normalized -> u_jitter = 0.1/0.1 = 1.0.
        // Raw sigma would be 50 + 100 = 150, saturating at max_sigma_px = 120.
        host.push_outputs(MODEL_GAZE, make(0.8));
        let s3 = pipe.infer(&host, &frame, 3).unwrap().unwrap();
        assert!((s3.sigma_px - 120.0).abs() < 1e-3);

        // Huge jitter also stays at max_sigma_px.
        host.push_outputs(MODEL_GAZE, make(-4.0));
        let s4 = pipe.infer(&host, &frame, 4).unwrap().unwrap();
        assert!((s4.sigma_px - 120.0).abs() < 1e-4);

        // A rejected low-confidence frame resets jitter state.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![0.1]),
        ]));
        assert!(pipe.infer(&host, &frame, 5).unwrap().is_none());
        // After reset, the next frame has no baseline -> base sigma again.
        host.push_outputs(MODEL_GAZE, make(0.0));
        let s6 = pipe.infer(&host, &frame, 6).unwrap().unwrap();
        assert!((s6.sigma_px - 50.0).abs() < 1e-4);
    }

    #[test]
    fn uncertainty_and_jitter_take_the_maximum() {
        let data = solid_frame(8, 8, [0, 0, 0]);
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.input_width = 8;
        cfg.input_height = 8;
        cfg.landmarks_output = Some("landmarks".into());
        cfg.uncertainty_output = Some("uncertainty".into());
        cfg.base_sigma_px = 50.0;
        cfg.sigma_gain_px = 100.0;
        cfg.min_sigma_px = 10.0;
        cfg.max_sigma_px = 300.0;
        cfg.jitter_full_scale = 0.1;
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();
        let make = |shift: f32, u: f32| {
            outputs_from_f32(vec![
                ("gaze", vec![1, 2], vec![0.0, 0.0]),
                ("confidence", vec![1], vec![2.0]),
                ("uncertainty", vec![1], vec![u]),
                ("landmarks", vec![1, 2, 3], vec![2.0 + shift, 2.0, 0.0, 6.0 + shift, 2.0, 0.0]),
            ])
        };
        host.push_outputs(MODEL_GAZE, make(0.0, 0.2));
        let s1 = pipe.infer(&host, &frame, 1).unwrap().unwrap();
        assert!((s1.sigma_px - 70.0).abs() < 1e-3); // 50 + 100*0.2
        // Jitter 0.1 -> u=1.0 dominates model uncertainty 0.2.
        host.push_outputs(MODEL_GAZE, make(0.8, 0.2));
        let s2 = pipe.infer(&host, &frame, 2).unwrap().unwrap();
        assert!((s2.sigma_px - 150.0).abs() < 1e-2);
        // Model uncertainty 0.9 dominates zero jitter (landmarks unchanged from step 2).
        host.push_outputs(MODEL_GAZE, make(0.8, 0.9));
        let s3 = pipe.infer(&host, &frame, 3).unwrap().unwrap();
        assert!((s3.sigma_px - 140.0).abs() < 1e-1);
    }

    #[test]
    fn malformed_landmarks_are_rejected() {
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.landmarks_output = Some("landmarks".into());
        let mut pipe = GazePipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();

        // 5 elements is not a multiple of 3.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("landmarks", vec![5], vec![0.0; 5]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 1),
            Err(AiError::InvalidModelOutput { .. })
        ));

        // 69 landmarks exceed max_landmarks (default 68).
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("landmarks", vec![69, 3], vec![0.0; 207]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 2),
            Err(AiError::InvalidModelOutput { .. })
        ));

        // Empty landmarks tensor.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("landmarks", vec![0], vec![]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 3),
            Err(AiError::InvalidModelOutput { .. })
        ));

        // Infinite landmark coordinate.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.0, 0.0]),
            ("confidence", vec![1], vec![2.0]),
            ("landmarks", vec![1, 3], vec![0.0, f32::NEG_INFINITY, 0.0]),
        ]));
        assert!(matches!(
            pipe.infer(&host, &frame, 4),
            Err(AiError::NonFiniteValue { .. })
        ));
    }

    #[test]
    fn malformed_frame_fails_before_host_call() {
        let data = vec![0u8; 10];
        assert!(FrameView::new(4, 4, PixelFormat::Bgra8, &data).is_err());
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut pipe = GazePipeline::new(tiny_config()).unwrap();
        let host = FakeModelHost::new();
        // No scripted response and the frame is valid: error must come from host.run.
        assert!(matches!(
            pipe.infer(&host, &frame, 1),
            Err(AiError::Backend { .. })
        ));
        assert_eq!(host.call_count(MODEL_GAZE), 1);
    }

    #[test]
    fn gaze_stream_enforces_monotonic_timestamps() {
        let data = solid_frame(4, 4, [0, 0, 0]);
        let frame = FrameView::new(4, 4, PixelFormat::Rgb8, &data).unwrap();
        let mut cfg = tiny_config();
        cfg.gaze_bipolar = false;
        cfg.confidence_is_logit = false;
        let mut stream = GazeStream::new(cfg).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.5, 0.5]),
            ("confidence", vec![1], vec![0.9]),
        ]));
        let s = stream.push(&host, &frame, 100).unwrap().unwrap();
        assert_eq!(s.ts_ms, 100);
        assert_eq!(stream.last_ts_ms(), Some(100));
        // Duplicate and backwards timestamps fail closed without calling the host.
        let calls_before = host.call_count(MODEL_GAZE);
        assert!(matches!(
            stream.push(&host, &frame, 100),
            Err(AiError::InvalidInput { .. })
        ));
        assert!(matches!(
            stream.push(&host, &frame, 90),
            Err(AiError::InvalidInput { .. })
        ));
        assert_eq!(host.call_count(MODEL_GAZE), calls_before);
        // A rejected (low-confidence) sample does not advance the timestamp guard.
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.5, 0.5]),
            ("confidence", vec![1], vec![0.1]),
        ]));
        assert!(stream.push(&host, &frame, 105).unwrap().is_none());
        assert_eq!(stream.last_ts_ms(), Some(100));
        host.push_outputs(MODEL_GAZE, outputs_from_f32(vec![
            ("gaze", vec![1, 2], vec![0.5, 0.5]),
            ("confidence", vec![1], vec![0.9]),
        ]));
        assert!(stream.push(&host, &frame, 105).unwrap().is_some());
        assert_eq!(stream.last_ts_ms(), Some(105));
        stream.reset();
        assert_eq!(stream.last_ts_ms(), None);
    }

    #[test]
    fn external_sample_validity_flags_non_finite() {
        let bad = ExternalGazeSample {
            ts_ms: 1,
            x_norm: f32::NAN,
            y_norm: 0.5,
            confidence: 0.9,
            sigma_px: 10.0,
        };
        assert!(!bad.is_valid());
        let bad = ExternalGazeSample {
            ts_ms: 1,
            x_norm: 0.5,
            y_norm: 1.2,
            confidence: 0.9,
            sigma_px: 10.0,
        };
        assert!(!bad.is_valid());
        let good = ExternalGazeSample {
            ts_ms: 1,
            x_norm: 0.0,
            y_norm: 1.0,
            confidence: 0.65,
            sigma_px: 0.0,
        };
        assert!(good.is_valid());
    }
}
