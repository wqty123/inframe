//! Local multimodal AI host for Newtype OS Layer 1.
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
use std::time::{SystemTime, UNIX_EPOCH};

pub const ONNXRUNTIME_DLL_ENV: &str = "NEWTYPE_ONNXRUNTIME_DLL";
pub const SHERPA_LIBRARY_ENV: &str = "NEWTYPE_SHERPA_ONNX_LIBRARY";
/// Directory that may override where the offline ONNX graph-optimization cache
/// is written (issue #149 proposal 26). Defaults to the model's own directory,
/// then the OS temp directory when that directory is not writable.
pub const ONNX_OPTIMIZED_CACHE_DIR_ENV: &str = "NEWTYPE_ONNX_OPTIMIZED_CACHE_DIR";

pub fn onnx_runtime_config_from_env() -> OnnxRuntimeConfig {
    OnnxRuntimeConfig {
        library_path: std::env::var_os(ONNXRUNTIME_DLL_ENV).map(PathBuf::from),
        device_id: std::env::var("NEWTYPE_DIRECTML_DEVICE_ID")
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
    /// Runtime identity (ORT build + DirectML backend + device) used to key the
    /// offline graph-optimization cache (issue #149 proposal 26).
    ort_identity: String,
    dml_identity: String,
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
        let ort_identity = ort_runtime_identity();
        let dml_identity =
            directml_runtime_identity(config.library_path.as_deref(), config.device_id);
        Ok(Self {
            environment,
            ort_identity,
            dml_identity,
        })
    }

    pub fn create_session(&self, model_path: impl AsRef<Path>) -> AiResult<Session> {
        let model_path = model_path.as_ref();
        if !model_path.is_file() {
            return Err(AiError::InvalidConfig(format!(
                "ONNX model does not exist: {}",
                model_path.display()
            )));
        }
        let intra_threads = onnx_intra_threads();
        if let Some(cache_path) = self.optimized_model_cache_path(model_path) {
            // A previously written offline-optimized model is loaded directly. ORT
            // re-optimizes it cheaply (most passes become no-ops) instead of running
            // graph optimization over the full original graph again.
            if cache_path.is_file() {
                match create_session_builder(&self.environment, &cache_path, intra_threads, None) {
                    Ok(session) => {
                        tracing::debug!(
                            model = %model_path.display(),
                            cache = %cache_path.display(),
                            "loaded optimized ONNX model from graph-optimization cache"
                        );
                        return Ok(session);
                    }
                    Err(error) => {
                        tracing::warn!(
                            model = %model_path.display(),
                            cache = %cache_path.display(),
                            error = %error,
                            "ONNX graph-optimization cache is unusable; rebuilding it"
                        );
                        let _ = std::fs::remove_file(&cache_path);
                    }
                }
            }
            // Ask ORT to serialize the optimized graph to the cache path. If that
            // directory is not writable (or ORT refuses the path), fall through to a
            // plain session over the original model: the cache is never required.
            match create_session_builder(
                &self.environment,
                model_path,
                intra_threads,
                Some(&cache_path),
            ) {
                Ok(session) => return Ok(session),
                Err(error) => {
                    tracing::warn!(
                        model = %model_path.display(),
                        cache = %cache_path.display(),
                        error = %error,
                        "ONNX graph-optimization cache is not writable; continuing without it"
                    );
                    let _ = std::fs::remove_file(&cache_path);
                }
            }
        }
        create_session_builder(&self.environment, model_path, intra_threads, None)
    }

    /// Cache path for the ORT offline-optimized copy of `model_path`, or `None` when
    /// no writable cache directory is available (safe degrade).
    fn optimized_model_cache_path(&self, model_path: &Path) -> Option<PathBuf> {
        optimized_model_cache_path_for(model_path, &self.ort_identity, &self.dml_identity)
    }
}

fn onnx_intra_threads() -> usize {
    let cap = recommended_ort_intra_op_threads(
        std::thread::available_parallelism()
            .map(|n| n.get())
            .unwrap_or(4),
    );
    std::env::var("NEWTYPE_ONNX_INTRA_THREADS")
        .ok()
        .and_then(|value| value.parse::<usize>().ok())
        .filter(|threads| *threads > 0)
        .unwrap_or(2)
        .min(cap)
}

/// Build a session from `model_path`, optionally serializing ORT's optimized graph
/// to `optimized_model_path` (issue #149 proposal 26). All stability settings are
/// shared by the cache-hit, cache-write and plain original-model paths.
fn create_session_builder(
    environment: &Environment,
    model_path: &Path,
    intra_threads: usize,
    optimized_model_path: Option<&Path>,
) -> AiResult<Session> {
    let builder = Session::builder(environment)?;
    let builder = builder
        .with_intra_threads(intra_threads)
        .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
    let builder = builder
        .with_inter_threads(1)
        .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
    let builder = builder
        .with_intra_op_spinning(false)
        .map_err(|err| AiError::OnnxRuntime(err.to_string()))?;
    let builder = builder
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
    let mut builder = match optimized_model_path {
        Some(path) => builder
            .with_optimized_model_path(path)
            .map_err(|err| AiError::OnnxRuntime(err.to_string()))?,
        None => builder,
    };
    builder.commit_from_file(model_path).map_err(AiError::from)
}

fn ort_runtime_identity() -> String {
    let build_info = std::panic::catch_unwind(|| ort::info().to_string())
        .unwrap_or_else(|_| String::from("unavailable"));
    // NCHWc/ISA-specific passes are valid only for the same CPU family as well.
    let cpu = std::env::var("PROCESSOR_IDENTIFIER").unwrap_or_default();
    format!(
        "ort-api={};ort-build={build_info};cpu={cpu}",
        ort::MINOR_VERSION
    )
}

/// Identity of the DirectML runtime that will partition the graph. DirectML is
/// versioned separately from ORT, so fingerprint the DLL (size + mtime) wherever it
/// can be found next to the ORT DLL, the executable, or in System32.
fn directml_runtime_identity(library_path: Option<&Path>, device_id: Option<i32>) -> String {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Some(parent) = library_path.and_then(Path::parent) {
        if !parent.as_os_str().is_empty() {
            candidates.push(parent.join("DirectML.dll"));
        }
    }
    if let Ok(executable) = std::env::current_exe() {
        if let Some(parent) = executable.parent() {
            candidates.push(parent.join("DirectML.dll"));
        }
    }
    if let Some(root) = std::env::var_os("SystemRoot") {
        candidates.push(PathBuf::from(root).join("System32").join("DirectML.dll"));
    }
    let directml_dll = candidates
        .iter()
        .find_map(|path| file_identity(path))
        .unwrap_or_else(|| String::from("unavailable"));
    let device = device_id
        .map(|id| id.to_string())
        .unwrap_or_else(|| String::from("auto"));
    format!("directml-dll={directml_dll};device={device}")
}

fn file_identity(path: &Path) -> Option<String> {
    let metadata = std::fs::metadata(path).ok()?;
    if !metadata.is_file() {
        return None;
    }
    Some(format!(
        "{}:{}",
        metadata.len(),
        system_time_nanos(metadata.modified().ok())
    ))
}

fn system_time_nanos(time: Option<SystemTime>) -> u128 {
    time.and_then(|value| value.duration_since(UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0)
}

/// Deterministic file name of ORT's offline graph-optimization cache. The key covers
/// the model identity (name, byte size, mtime) and the runtime identity (ORT build +
/// DirectML version/device), so neither a re-generated model nor an upgraded runtime
/// can reuse a stale optimized graph.
pub(crate) fn optimized_model_cache_file_name(
    model_file_name: &str,
    model_size: u64,
    model_modified_nanos: u128,
    ort_identity: &str,
    dml_identity: &str,
) -> String {
    use std::fmt::Write as _;

    let mut material = String::from("newtype-onnx-graph-optimization-cache-v1\n");
    let _ = writeln!(material, "{}:{model_file_name}", model_file_name.len());
    let _ = writeln!(material, "size:{model_size}");
    let _ = writeln!(material, "mtime:{model_modified_nanos}");
    let _ = writeln!(material, "ort:{}:{ort_identity}", ort_identity.len());
    let _ = writeln!(material, "dml:{}:{dml_identity}", dml_identity.len());
    let hash = fnv1a_64(material.as_bytes());
    let stem: String = Path::new(model_file_name)
        .file_stem()
        .map(|stem| stem.to_string_lossy().chars().take(48).collect())
        .unwrap_or_default();
    let stem = if stem.is_empty() {
        String::from("model")
    } else {
        stem
    };
    format!("{stem}-{hash:016x}.opt.onnx")
}

fn fnv1a_64(bytes: &[u8]) -> u64 {
    let mut hash = 0xcbf2_9ce4_8422_2325u64;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

fn optimized_model_cache_path_for(
    model_path: &Path,
    ort_identity: &str,
    dml_identity: &str,
) -> Option<PathBuf> {
    let metadata = std::fs::metadata(model_path).ok()?;
    let model_file_name = model_path.file_name()?.to_string_lossy().into_owned();
    let file_name = optimized_model_cache_file_name(
        &model_file_name,
        metadata.len(),
        system_time_nanos(metadata.modified().ok()),
        ort_identity,
        dml_identity,
    );
    let directory = optimized_cache_dir_candidates(model_path)
        .into_iter()
        .find(|directory| directory_is_writable(directory))?;
    Some(directory.join(file_name))
}

fn optimized_cache_dir_candidates(model_path: &Path) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    if let Some(directory) = std::env::var_os(ONNX_OPTIMIZED_CACHE_DIR_ENV) {
        if !directory.is_empty() {
            candidates.push(PathBuf::from(directory));
        }
    }
    // The model's own directory keeps relative external-data references valid.
    let parent = model_path.parent().unwrap_or_else(|| Path::new(""));
    candidates.push(if parent.as_os_str().is_empty() {
        PathBuf::from(".")
    } else {
        parent.to_path_buf()
    });
    candidates.push(std::env::temp_dir().join("newtype-onnx-optimized-cache"));
    candidates
}

/// Best-effort writability probe. A failed probe simply means "no cache".
fn directory_is_writable(directory: &Path) -> bool {
    if std::fs::create_dir_all(directory).is_err() {
        return false;
    }
    static PROBE_ID: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let probe = directory.join(format!(
        ".newtype-onnx-write-probe-{}-{}",
        std::process::id(),
        PROBE_ID.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    match std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&probe)
    {
        Ok(file) => {
            drop(file);
            let _ = std::fs::remove_file(&probe);
            true
        }
        Err(_) => false,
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

/// Precomputed per-channel normalization LUT for 8-bit source values
/// (issue #149 proposal 26): `(value / 255 - mean[c]) / std[c]`.
/// Replaces three scalar divisions per pixel with array lookups.
pub(crate) fn normalization_lut(normalization: &ImageNormalization) -> [[f32; 256]; 3] {
    let mut lut = [[0.0f32; 256]; 3];
    for channel in 0..3 {
        let mean = normalization.mean[channel];
        let std = normalization.std[channel];
        for (value, slot) in lut[channel].iter_mut().enumerate() {
            *slot = (value as f32 / 255.0 - mean) / std;
        }
    }
    lut
}

/// Zero-to-one lookup shared by the OmniParser letterbox (padding is gray 114).
pub(crate) const BYTE_TO_UNIT_LUT: [f32; 256] = {
    let mut lut = [0.0f32; 256];
    let mut value = 0usize;
    while value < 256 {
        lut[value] = value as f32 / 255.0;
        value += 1;
    }
    lut
};

thread_local! {
    /// Reusable NCHW float scratch buffer (issue #149 proposal 26). Use
    /// [`with_reusable_nchw_buffer`] with [`preprocess_image_nchw_into`] and
    /// [`fill_letterbox_nchw`] to avoid a fresh `Vec<f32>` per inference.
    static NCHW_BUFFER: std::cell::RefCell<Vec<f32>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Run `f` with the calling thread's reusable NCHW float buffer. The buffer is
/// cleared before the call and retains its allocation for the next call.
pub fn with_reusable_nchw_buffer<R>(f: impl FnOnce(&mut Vec<f32>) -> R) -> R {
    NCHW_BUFFER.with(|cell| {
        let mut buffer = cell.borrow_mut();
        buffer.clear();
        f(&mut buffer)
    })
}

/// Bilinear NCHW float32 preprocessing. Color order, resize behavior, and normalization
/// are explicit because OpenSeeFace/MobileSAM/OmniParser exports do not share one convention.
pub fn preprocess_image_nchw(
    frame: ImageFrame<'_>,
    input_width: u32,
    input_height: u32,
    normalization: ImageNormalization,
) -> AiResult<Vec<f32>> {
    let mut out = Vec::new();
    preprocess_image_nchw_into(frame, input_width, input_height, normalization, &mut out)?;
    Ok(out)
}

/// Same as [`preprocess_image_nchw`], but writes into a caller-owned/reused buffer.
/// `out` keeps its capacity between calls (see [`with_reusable_nchw_buffer`]).
pub fn preprocess_image_nchw_into(
    frame: ImageFrame<'_>,
    input_width: u32,
    input_height: u32,
    normalization: ImageNormalization,
    out: &mut Vec<f32>,
) -> AiResult<()> {
    frame.validate()?;
    normalization.validate()?;
    if input_width == 0 || input_height == 0 {
        return Err(AiError::InvalidConfig(
            "model input dimensions must be nonzero".into(),
        ));
    }
    // Resizing uses the fast_image_resize crate (issue #66: no hand-rolled resampling);
    // only the channel order + LUT normalization loop remains local.
    let resized = resize_frame_fast(frame, input_width, input_height)?;
    let bpp = frame.format.bytes_per_pixel();
    let plane = input_width as usize * input_height as usize;
    let lut = normalization_lut(&normalization);
    out.clear();
    out.resize(3 * plane, 0.0);
    for dst in 0..plane {
        let px = &resized[dst * bpp..dst * bpp + bpp];
        let (r, g, b) = match frame.format {
            PixelFormat::Rgb8 => (px[0], px[1], px[2]),
            // Bgra/Bgrx memory order is B,G,R first.
            _ => (px[2], px[1], px[0]),
        };
        out[dst] = lut[0][r as usize];
        out[plane + dst] = lut[1][g as usize];
        out[2 * plane + dst] = lut[2][b as usize];
    }
    Ok(())
}

/// Blit resized RGB/BGRA pixels into the zero-to-one NCHW letterbox with gray-114
/// padding (issue #149 proposal 26). The resize itself and the letterbox geometry
/// stay in `vision.rs`; this helper only uses the precomputed byte-to-float LUT and a
/// reusable output buffer.
pub(crate) fn fill_letterbox_nchw(
    content: &[u8],
    format: PixelFormat,
    resized_width: u32,
    resized_height: u32,
    input_width: u32,
    input_height: u32,
    pad_left: i32,
    pad_top: i32,
    out: &mut Vec<f32>,
) -> AiResult<()> {
    let bpp = format.bytes_per_pixel();
    let expected = resized_width as usize * resized_height as usize * bpp;
    if content.len() < expected {
        return Err(AiError::InvalidInput(format!(
            "letterbox content requires {expected} bytes, got {}",
            content.len()
        )));
    }
    let width = input_width as usize;
    let height = input_height as usize;
    let plane = width * height;
    out.clear();
    out.resize(3 * plane, BYTE_TO_UNIT_LUT[114]);
    let rw = resized_width as i32;
    let rh = resized_height as i32;
    for ry in 0..rh {
        let dst_y = ry + pad_top;
        if dst_y < 0 || dst_y >= height as i32 {
            continue;
        }
        for rx in 0..rw {
            let dst_x = rx + pad_left;
            if dst_x < 0 || dst_x >= width as i32 {
                continue;
            }
            let src_idx = (ry * rw + rx) as usize * bpp;
            let px = &content[src_idx..src_idx + bpp];
            let (r, g, b) = match format {
                PixelFormat::Rgb8 => (px[0], px[1], px[2]),
                _ => (px[2], px[1], px[0]),
            };
            let dst = (dst_y as usize) * width + dst_x as usize;
            out[dst] = BYTE_TO_UNIT_LUT[r as usize];
            out[plane + dst] = BYTE_TO_UNIT_LUT[g as usize];
            out[2 * plane + dst] = BYTE_TO_UNIT_LUT[b as usize];
        }
    }
    Ok(())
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalization_lut_matches_float_reference() {
        for normalization in [
            ImageNormalization::zero_to_one(),
            ImageNormalization::imagenet(),
        ] {
            let lut = normalization_lut(&normalization);
            for channel in 0..3 {
                for value in 0..=255u8 {
                    let reference = (value as f32 / 255.0 - normalization.mean[channel])
                        / normalization.std[channel];
                    assert!(
                        (lut[channel][value as usize] - reference).abs() < 1e-6,
                        "channel {channel} value {value}"
                    );
                }
            }
        }
        for value in 0..=255u8 {
            assert!((BYTE_TO_UNIT_LUT[value as usize] - value as f32 / 255.0).abs() < 1e-6);
        }
        assert_eq!(BYTE_TO_UNIT_LUT[114], 114.0f32 / 255.0);
    }

    #[test]
    fn preprocess_image_nchw_matches_float_reference() {
        let pixels = [255u8, 0, 0, 0, 255, 0, 0, 0, 255, 17, 99, 201];
        let frame = ImageFrame {
            width: 2,
            height: 2,
            format: PixelFormat::Rgb8,
            pixels: &pixels,
        };
        let normalization = ImageNormalization::imagenet();
        let actual = preprocess_image_nchw(frame, 2, 2, normalization).unwrap();
        assert_eq!(actual.len(), 3 * 4);
        for (dst, pixel) in pixels.chunks_exact(3).enumerate() {
            for channel in 0..3 {
                let expected = (pixel[channel] as f32 / 255.0 - normalization.mean[channel])
                    / normalization.std[channel];
                assert_eq!(actual[channel * 4 + dst], expected);
            }
        }
    }

    #[test]
    fn reusable_nchw_buffer_is_reused_across_sizes() {
        let pixels: Vec<u8> = (0..8 * 8 * 3).map(|index| (index % 251) as u8).collect();
        let frame = ImageFrame {
            width: 8,
            height: 8,
            format: PixelFormat::Rgb8,
            pixels: &pixels,
        };
        let normalization = ImageNormalization::imagenet();
        let mut first_pointer = 0usize;
        let mut first_capacity = 0usize;
        with_reusable_nchw_buffer(|buffer| {
            preprocess_image_nchw_into(frame, 8, 8, normalization, buffer).unwrap();
            assert_eq!(buffer.len(), 3 * 8 * 8);
            first_pointer = buffer.as_ptr() as usize;
            first_capacity = buffer.capacity();
            preprocess_image_nchw_into(frame, 4, 4, normalization, buffer).unwrap();
            assert_eq!(buffer.len(), 3 * 4 * 4);
            assert_eq!(buffer.as_ptr() as usize, first_pointer);
            assert_eq!(buffer.capacity(), first_capacity);
        });
        with_reusable_nchw_buffer(|buffer| {
            assert!(buffer.is_empty());
            preprocess_image_nchw_into(frame, 4, 4, normalization, buffer).unwrap();
            assert_eq!(buffer.as_ptr() as usize, first_pointer);
            assert_eq!(buffer.capacity(), first_capacity);
            preprocess_image_nchw_into(frame, 16, 16, normalization, buffer).unwrap();
            assert_eq!(buffer.len(), 3 * 16 * 16);
            assert!(buffer.capacity() >= 3 * 16 * 16);
        });
    }

    #[test]
    fn letterbox_lut_fills_padding_and_keeps_nchw_order() {
        let content = [10u8, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
        let mut out = Vec::new();
        fill_letterbox_nchw(&content, PixelFormat::Rgb8, 2, 2, 4, 4, 1, 1, &mut out).unwrap();
        assert_eq!(out.len(), 3 * 16);
        assert_eq!(out[0], BYTE_TO_UNIT_LUT[114]);
        assert_eq!(out[15], BYTE_TO_UNIT_LUT[114]);
        let dst = 4 + 1;
        assert_eq!(out[dst], 10.0 / 255.0);
        assert_eq!(out[16 + dst], 20.0 / 255.0);
        assert_eq!(out[32 + dst], 30.0 / 255.0);
        let dst = 1 * 4 + 2;
        assert_eq!(out[dst], 40.0 / 255.0);
        assert_eq!(out[16 + dst], 50.0 / 255.0);
        assert_eq!(out[32 + dst], 60.0 / 255.0);
        let dst = 2 * 4 + 2;
        assert_eq!(out[dst], 100.0 / 255.0);
        assert_eq!(out[16 + dst], 110.0 / 255.0);
        assert_eq!(out[32 + dst], 120.0 / 255.0);
        assert_eq!(out[16], BYTE_TO_UNIT_LUT[114]);
    }

    #[test]
    fn letterbox_bgra_swaps_to_rgb_planes() {
        let content = [30u8, 20, 10, 255];
        let mut out = Vec::new();
        fill_letterbox_nchw(&content, PixelFormat::Bgra8, 1, 1, 1, 1, 0, 0, &mut out).unwrap();
        assert_eq!(out.len(), 3);
        assert_eq!(out[0], 10.0 / 255.0);
        assert_eq!(out[1], 20.0 / 255.0);
        assert_eq!(out[2], 30.0 / 255.0);
    }

    #[test]
    fn optimized_model_cache_key_is_deterministic_and_versioned() {
        let base = optimized_model_cache_file_name(
            "demo.onnx",
            1024,
            42,
            "ort-1.20;cpu=x",
            "dml-1.15",
        );
        assert_eq!(
            base,
            optimized_model_cache_file_name(
                "demo.onnx",
                1024,
                42,
                "ort-1.20;cpu=x",
                "dml-1.15",
            )
        );
        assert!(base.starts_with("demo-"));
        assert!(base.ends_with(".opt.onnx"));
        assert!(!base.contains('/') && !base.contains('\\'));
        assert_ne!(
            base,
            optimized_model_cache_file_name(
                "demo.onnx",
                1025,
                42,
                "ort-1.20;cpu=x",
                "dml-1.15",
            )
        );
        assert_ne!(
            base,
            optimized_model_cache_file_name(
                "demo.onnx",
                1024,
                43,
                "ort-1.20;cpu=x",
                "dml-1.15",
            )
        );
        assert_ne!(
            base,
            optimized_model_cache_file_name(
                "demo.onnx",
                1024,
                42,
                "ort-1.21;cpu=x",
                "dml-1.15",
            )
        );
        assert_ne!(
            base,
            optimized_model_cache_file_name(
                "demo.onnx",
                1024,
                42,
                "ort-1.20;cpu=x",
                "dml-1.16",
            )
        );
        assert_ne!(
            base,
            optimized_model_cache_file_name(
                "other.onnx",
                1024,
                42,
                "ort-1.20;cpu=x",
                "dml-1.15",
            )
        );
    }

    #[test]
    fn cache_directory_check_degrades_safely() {
        let temp = tempfile::tempdir().unwrap();
        assert!(directory_is_writable(temp.path()));
        let blocker = temp.path().join("not-a-directory");
        std::fs::write(&blocker, b"x").unwrap();
        assert!(!directory_is_writable(&blocker));
        assert!(!directory_is_writable(&blocker.join("cache")));
    }

    #[test]
    fn cache_path_is_derived_from_model_metadata() {
        let temp = tempfile::tempdir().unwrap();
        let model = temp.path().join("demo.onnx");
        std::fs::write(&model, b"model bytes").unwrap();
        let path = optimized_model_cache_path_for(&model, "ort-test", "dml-test")
            .expect("cache path");
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        assert!(name.starts_with("demo-"));
        assert!(name.ends_with(".opt.onnx"));
        assert_eq!(
            path,
            optimized_model_cache_path_for(&model, "ort-test", "dml-test").unwrap()
        );
        assert_ne!(
            path,
            optimized_model_cache_path_for(&model, "ort-test-2", "dml-test").unwrap()
        );
        assert!(optimized_model_cache_path_for(
            &temp.path().join("missing.onnx"),
            "ort-test",
            "dml-test"
        )
        .is_none());
    }

    #[test]
    fn p25_anti_jitter_cache_invalidation_and_ort_thread_cap() {
        assert_eq!(recommended_ort_intra_op_threads(1), 1);
        assert_eq!(recommended_ort_intra_op_threads(2), 1);
        assert_eq!(recommended_ort_intra_op_threads(16), 14);
        assert_eq!(recommended_ort_intra_op_threads(20), 18);
        assert!(!fastsam_s_enabled_default());
        assert_eq!(MOBILESAM_DWELL_PREFETCH_MS, 250);

        let prev: Vec<u64> = (0..20).collect();
        // Blinking cursor: 2/20 = 10% <= 15% and small luma shift <= 8 -> keep cached embedding.
        let mut cursor_blink = prev.clone();
        cursor_blink[0] = 999;
        cursor_blink[1] = 888;
        assert!(!should_invalidate_roi_embedding(&prev, &cursor_blink, 200.0, 205.0));

        // 3/20 = 15% exact boundary -> still valid (strict >15%).
        let mut at_boundary = cursor_blink.clone();
        at_boundary[2] = 777;
        assert!(!should_invalidate_roi_embedding(&prev, &at_boundary, 200.0, 208.0));

        // 4/20 = 20% > 15% -> invalidate!
        let mut past_tile_threshold = at_boundary.clone();
        past_tile_threshold[3] = 666;
        assert!(should_invalidate_roi_embedding(&prev, &past_tile_threshold, 200.0, 200.0));

        // Center 1/2 mean luma shift > 8/255 -> invalidate even with 0 tile hash change.
        assert!(should_invalidate_roi_embedding(&prev, &prev, 200.0, 208.1));
        assert!(should_invalidate_roi_embedding(&prev, &prev, 200.0, 191.5));

        // Non-finite luma fails safe to invalidate.
        assert!(should_invalidate_roi_embedding(&prev, &prev, f32::NAN, 200.0));
        // Length mismatch always invalidates.
        assert!(should_invalidate_roi_embedding(&prev, &prev[..10], 200.0, 200.0));
    }
}

// ---- #374 P-2.5: MobileSAM anti-jitter embedding cache & ORT CPU policy ----

/// Dwell duration before prefetching ROI MobileSAM encoder (avoids saccade misfires).
pub const MOBILESAM_DWELL_PREFETCH_MS: u64 = 250;
/// Percentage of ROI tiles whose hash must change before invalidating a 4 MB embedding.
pub const ROI_EMBEDDING_INVALIDATE_TILE_PERCENT: usize = 15;
/// Center 1/2 ROI mean luminance delta (on 0..=255 scale) that forces invalidation.
pub const ROI_EMBEDDING_INVALIDATE_LUMA_DELTA: f32 = 8.0;
/// Minimum free system RAM (MB) required before enabling optional FastSAM-s.
pub const FASTSAM_MIN_AVAILABLE_RAM_MB: u64 = 1200;

/// Cancellation limitation documented for callers (Refs #374):
/// ONNX Runtime `RunOptions::terminate()` only takes effect **between operators**;
/// it does NOT guarantee instantaneous interruption of a single large operator on CPU.
pub const ORT_TERMINATE_SCOPE_NOTE: &str =
    "RunOptions::terminate() only checks between operators and does not abort mid-operator";

/// Recommended ORT intra-op thread count (`<= cores - 2`, minimum 1) so background
/// segmentation never starves the foreground UI or push-to-talk ASR thread.
pub fn recommended_ort_intra_op_threads(logical_cores: usize) -> usize {
    logical_cores.saturating_sub(2).max(1)
}

/// T2d `FastSAM-s` remains disabled by default until `eval/seg-bench/` passes on
/// this host (downsampled to 512, photo/texture tiles only).
pub const fn fastsam_s_enabled_default() -> bool {
    false
}

/// Anti-jitter cache invalidation rule for MobileSAM ROI embeddings:
/// invalidates ONLY when `>15%` of ROI tile hashes changed OR the center `1/2`
/// region mean luminance shifted by `> 8.0 / 255.0`. Small cursor blinks and
/// hover highlights leave the cached embedding intact.
pub fn should_invalidate_roi_embedding(
    prev_tile_hashes: &[u64],
    next_tile_hashes: &[u64],
    prev_center_mean_luma: f32,
    next_center_mean_luma: f32,
) -> bool {
    if prev_tile_hashes.is_empty() || prev_tile_hashes.len() != next_tile_hashes.len() {
        return true;
    }
    if !prev_center_mean_luma.is_finite() || !next_center_mean_luma.is_finite() {
        return true;
    }
    if (next_center_mean_luma - prev_center_mean_luma).abs() > ROI_EMBEDDING_INVALIDATE_LUMA_DELTA {
        return true;
    }
    let changed = prev_tile_hashes
        .iter()
        .zip(next_tile_hashes.iter())
        .filter(|(a, b)| a != b)
        .count();
    changed * 100 > prev_tile_hashes.len() * ROI_EMBEDDING_INVALIDATE_TILE_PERCENT
}
