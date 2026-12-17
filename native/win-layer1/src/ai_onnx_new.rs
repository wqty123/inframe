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
