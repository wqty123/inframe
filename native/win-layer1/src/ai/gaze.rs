use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use super::onnx::*;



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

pub(crate) fn solve_3x3(mut a: [[f64; 3]; 3], mut b: [f64; 3]) -> Option<[f64; 3]> {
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
    pub(crate) landmark_session: Session,
    pub(crate) gaze_session: Session,
    pub(crate) config: OpenSeeFaceConfig,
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
    pub(crate) session: Session,
    pub(crate) config: OpenSeeFaceDetectionConfig,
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

pub(crate) fn logit_clamped(value: f32, factor: f32) -> f32 {
    let p = value.clamp(0.000_000_1, 0.999_999_9);
    (p / (1.0 - p)).ln() / factor
}

pub(crate) fn decode_openseeface_landmarks(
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

pub(crate) fn frame_rgb_at(frame: ImageFrame<'_>, x: usize, y: usize) -> (u8, u8, u8) {
    let bpp = frame.format.bytes_per_pixel();
    let offset = (y.min(frame.height as usize - 1) * frame.width as usize
        + x.min(frame.width as usize - 1))
        * bpp;
    frame.format.rgb_at(frame.pixels, offset)
}

pub(crate) fn sample_bilinear_clamped(frame: ImageFrame<'_>, x: f32, y: f32) -> (f32, f32, f32) {
    let x = x.clamp(0.0, frame.width.saturating_sub(1) as f32);
    let y = y.clamp(0.0, frame.height.saturating_sub(1) as f32);
    sample_bilinear(frame, x, y)
}

pub(crate) fn sample_bilinear(frame: ImageFrame<'_>, x: f32, y: f32) -> (f32, f32, f32) {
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
pub(crate) struct EyeCropTransform {
    pub(crate) center_x: f32,
    pub(crate) center_y: f32,
    pub(crate) radius_x: f32,
    pub(crate) radius_y: f32,
    pub(crate) sin: f32,
    pub(crate) cos: f32,
    pub(crate) distance: f32,
    pub(crate) flip: bool,
}

impl EyeCropTransform {
    /// Project a pupil position in crop pixel coordinates `[0,32]` back into frame pixels.
    pub(crate) fn pupil_to_frame(&self, crop_x: f32, crop_y: f32) -> (f32, f32) {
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
    pub(crate) fn normalized_pupil_feature(&self, crop_x: f32, crop_y: f32) -> (f32, f32) {
        let (frame_x, frame_y) = self.pupil_to_frame(crop_x, crop_y);
        (
            (frame_x - self.center_x) / self.distance,
            (frame_y - self.center_y) / self.distance,
        )
    }
}

pub(crate) fn eye_crop_transform(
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

pub(crate) fn prepare_openseeface_eye(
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

pub(crate) fn decode_openseeface_gaze(data: &[f32]) -> AiResult<EyeGazeFeatures> {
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
