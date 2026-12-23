//! Local multimodal AI host for Inframe OS Layer 1.
//!
//! The module deliberately uses dynamic runtime loading: production deployments provide
//! `onnxruntime.dll` (with the DirectML EP) and `sherpa-onnx-c-api.dll` beside the daemon.
//! `OnnxRuntimeHost` is shared by MobileSAM and OmniParser sessions instead of
//! constructing one ONNX Runtime environment per model.

use ort::environment::Environment;
use ort::ep::DirectML;
use ort::session::Session;
use serde::{Deserialize, Serialize};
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
    pub(crate) environment: Environment,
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
        // Ordered EP chain (issue #107): DirectML first, CPU second in the SAME
        // environment. The old code retried ort::init_from + build(CPU) after a
        // DirectML failure, but the global ORT environment can only be created once,
        // so the fallback always failed and vision AI died with it. With both
        // providers registered, ORT falls back per-node when DirectML cannot init.
        let environment = builder
            .with_execution_providers([directml.build(), ort::ep::CPU::default().build()])
            .build()
            .map_err(|err| {
                tracing::warn!(error = %err, "ONNX Runtime environment creation failed (DirectML -> CPU chain)");
                AiError::from(err)
            })?;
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
        // DirectML stability contract (issue #89 P1, Microsoft DirectML EP docs):
        // memory pattern optimization and parallel execution mode must be OFF or
        // the EP can corrupt/misorder inference on some drivers.
        let mut builder = builder
            .with_memory_pattern(false)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
        builder = builder
            .with_parallel_execution(false)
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
    pub(crate) fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Rgb8 => 3,
            Self::Bgra8 => 4,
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
    pub(crate) fn validate(&self) -> AiResult<()> {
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

    pub(crate) fn validate(&self) -> AiResult<()> {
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
    // Resizing uses the fast_image_resize crate (issue #66: no hand-rolled resampling);
    // only the channel order + mean/std normalization loop remains local.
    let resized = resize_frame_fast(frame, input_width, input_height)?;
    let bpp = frame.format.bytes_per_pixel();
    let mut out = vec![0.0f32; 3 * input_height as usize * input_width as usize];
    let plane = input_width as usize * input_height as usize;
    for dst in 0..plane {
        let px = &resized[dst * bpp..dst * bpp + bpp];
        let (r, g, b) = match frame.format {
            PixelFormat::Rgb8 => (px[0], px[1], px[2]),
            // Bgra/Bgrx memory order is B,G,R first.
            _ => (px[2], px[1], px[0]),
        };
        for (channel, value) in [r, g, b].into_iter().enumerate() {
            out[channel * plane + dst] =
                (value as f32 / 255.0 - normalization.mean[channel]) / normalization.std[channel];
        }
    }
    Ok(out)
}

// ---------------------------------------------------------------------------
// Generic frame plumbing shared by vision preprocessing (moved out of the
// deleted hand-rolled gaze module per issue #65).
// ---------------------------------------------------------------------------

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

/// Resize a frame with the fast_image_resize crate (bilinear convolution filter).
/// The output keeps the source pixel format and channel count.
pub fn resize_frame_fast(
    frame: ImageFrame<'_>,
    out_width: u32,
    out_height: u32,
) -> AiResult<Vec<u8>> {
    use fast_image_resize::images::{Image, ImageRef};
    use fast_image_resize::{PixelType, ResizeAlg, ResizeOptions};

    frame.validate()?;
    if out_width == 0 || out_height == 0 {
        return Err(AiError::InvalidConfig(
            "resize target dimensions must be nonzero".into(),
        ));
    }
    // Equal-size fast path (issue #107): skip the resampler entirely when the
    // requested output already matches the source (e.g. 1024px capture vs MobileSAM
    // longest_side=1024), avoiding a full identity resample of the frame.
    if out_width == frame.width && out_height == frame.height {
        return Ok(frame.pixels.to_vec());
    }
    let pixel_type = match frame.format.bytes_per_pixel() {
        3 => PixelType::U8x3,
        4 => PixelType::U8x4,
        other => {
            return Err(AiError::InvalidInput(format!(
                "unsupported frame channel count for resize: {other}"
            )))
        }
    };
    // The Resizer (and its thread-local scratch) is reused across calls (issue #107)
    // instead of allocating a fresh resizer per inference.
    thread_local! {
        static FRAME_RESIZER: std::cell::RefCell<fast_image_resize::Resizer> =
            std::cell::RefCell::new(fast_image_resize::Resizer::new());
    }
    let options = ResizeOptions::new().resize_alg(ResizeAlg::Convolution(
        fast_image_resize::FilterType::Bilinear,
    ));
    // Borrowed source view (issue #89 P1): from_vec_u8 copied the entire frame —
    // 33MB per 4K BGRA capture, per inference. ImageRef keeps the source
    // zero-copy; only the (much smaller) output is allocated. A rare misaligned
    // capture buffer falls back to one owned copy rather than failing inference.
    let aligned = ImageRef::new(frame.width, frame.height, frame.pixels, pixel_type).is_ok();
    if aligned {
        let src = ImageRef::new(frame.width, frame.height, frame.pixels, pixel_type)
            .map_err(|err| AiError::InvalidInput(format!("resize source image invalid: {err}")))?;
        let mut dst = Image::new(out_width, out_height, pixel_type);
        FRAME_RESIZER
            .with(|resizer| resizer.borrow_mut().resize(&src, &mut dst, &options))
            .map_err(|err| AiError::InvalidInput(format!("fast resize failed: {err}")))?;
        return Ok(dst.into_vec());
    }
    let src = Image::from_vec_u8(
        frame.width,
        frame.height,
        frame.pixels.to_vec(),
        pixel_type,
    )
    .map_err(|err| AiError::InvalidInput(format!("resize source image invalid: {err}")))?;
    let mut dst = Image::new(out_width, out_height, pixel_type);
    FRAME_RESIZER
        .with(|resizer| resizer.borrow_mut().resize(&src, &mut dst, &options))
        .map_err(|err| AiError::InvalidInput(format!("fast resize failed: {err}")))?;
    Ok(dst.into_vec())
}
