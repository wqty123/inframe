use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_int, CString};
use std::path::PathBuf;
use super::onnx::*;
use super::asr::*;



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
    pub(crate) api: &'static SherpaApi,
    pub(crate) detector: *const SysVoiceActivityDetector,
    pub(crate) sample_rate: i32,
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

    pub(crate) fn drain_segments(&mut self) -> Vec<VadSpeechSegment> {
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

pub(crate) fn preprocess_sam_hwc(frame: ImageFrame<'_>, longest_side: u32) -> AiResult<(u32, u32, Vec<f32>)> {
    frame.validate()?;
    let (out_width, out_height) = sam_resized_dimensions(frame.width, frame.height, longest_side);
    if out_width == 0 || out_height == 0 {
        return Err(AiError::InvalidConfig(
            "MobileSAM longest_side must be positive".into(),
        ));
    }
    // fast_image_resize does the resampling (issue #66); this loop only reorders
    // channels into HWC rgb float triplets. Equal-size fast path (issue #107): a
    // 1024px capture against longest_side=1024 used to run an identity resample
    // (~33MB of extra buffers) for zero pixel change.
    let resized_storage;
    let resized: &[u8] = if out_width == frame.width && out_height == frame.height {
        frame.pixels
    } else {
        resized_storage = resize_frame_fast(frame, out_width, out_height)?;
        &resized_storage
    };
    let bpp = frame.format.bytes_per_pixel();
    let mut out = vec![0.0f32; out_width as usize * out_height as usize * 3];
    for px in 0..(out_width as usize * out_height as usize) {
        let src = &resized[px * bpp..px * bpp + bpp];
        let (r, g, b) = match frame.format {
            PixelFormat::Rgb8 => (src[0], src[1], src[2]),
            _ => (src[2], src[1], src[0]),
        };
        out[px * 3] = r as f32;
        out[px * 3 + 1] = g as f32;
        out[px * 3 + 2] = b as f32;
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

#[derive(Clone)]
pub struct SamImageEmbedding {
    pub(crate) shape: Vec<i64>,
    pub(crate) data: Vec<f32>,
    pub(crate) original_width: u32,
    pub(crate) original_height: u32,
    pub(crate) resized_width: u32,
    pub(crate) resized_height: u32,
}

/// MobileSAM image encoder + prompt decoder hosted on the shared DirectML runtime.
pub struct MobileSam {
    pub(crate) encoder: Session,
    pub(crate) decoder: Session,
    pub(crate) config: MobileSamConfig,
    /// Reused all-zero low-res mask prompt (issue #107): allocating and zeroing
    /// 256KB on every point decode was pure overhead; the tensor only needs to be
    /// borrowed for the decoder run.
    pub(crate) zero_mask_input: Vec<f32>,
}

impl MobileSam {
    pub fn create(runtime: &OnnxRuntimeHost, config: MobileSamConfig) -> AiResult<Self> {
        let encoder = runtime.create_session(&config.encoder_path)?;
        let decoder = runtime.create_session(&config.decoder_path)?;
        Ok(Self {
            encoder,
            decoder,
            config,
            zero_mask_input: vec![0.0f32; 256 * 256],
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
        // Zero-copy binding (issue #86): cloning the [1,256,64,64] embedding cost
        // ~4MB of memory bandwidth per decode for zero benefit — the tensor only
        // needs to borrow the cached data for the duration of the decoder run.
        let embedding_tensor = ort::value::TensorRef::from_array_view((
            embedding.shape.clone(),
            embedding.data.as_slice(),
        ))?;
        let point_coords = Tensor::from_array((
            vec![1_i64, 1, 2],
            vec![point.x * scale_x, point.y * scale_y],
        ))?;
        let point_labels = Tensor::from_array((vec![1_i64, 1], vec![1.0f32]))?;
        let MobileSam { decoder, zero_mask_input, .. } = self;
        let mask_input = ort::value::TensorRef::from_array_view((
            vec![1_i64, 1, 256, 256],
            zero_mask_input.as_slice(),
        ))?;
        let has_mask_input = Tensor::from_array((vec![1_i64], vec![0.0f32]))?;
        let original_size = Tensor::from_array((
            vec![2_i64],
            vec![
                embedding.original_height as f32,
                embedding.original_width as f32,
            ],
        ))?;
        let outputs = decoder.run(ort::inputs![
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

pub(crate) fn decode_mask_shape(shape: &[i64], len: usize) -> AiResult<(usize, usize, usize, usize)> {
    // Parse by tensor rank (issue #107): filtering out dims equal to 1 conflated a
    // real single-channel mask with a missing axis and mis-read [1, 1, 256, 256].
    let positive = |value: i64| -> AiResult<usize> {
        usize::try_from(value)
            .ok()
            .filter(|dim| *dim > 0)
            .ok_or_else(|| AiError::ModelOutput(format!("invalid MobileSAM mask shape {shape:?}")))
    };
    let (width, height, count) = match shape {
        [batch, channels, h, w] => {
            let _ = positive(*batch)?;
            (positive(*w)?, positive(*h)?, positive(*channels)?)
        }
        [channels, h, w] => (positive(*w)?, positive(*h)?, positive(*channels)?),
        [h, w] => (positive(*w)?, positive(*h)?, 1usize),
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

/// Bilinear f32 mask resampling (issue #86): nearest-neighbor upscaling turned
/// 256x256 SAM masks into 4x4 stair-stepped jaggies; bilinear keeps sub-pixel
/// edge gradients so the optical contour hugs the real shape.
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
    let sample = |x: isize, y: isize| -> f32 {
        let cx = x.clamp(0, width as isize - 1) as usize;
        let cy = y.clamp(0, height as isize - 1) as usize;
        input.get(cy * width + cx).copied().unwrap_or(0.0)
    };
    let scale_x = width as f32 / out_width as f32;
    let scale_y = height as f32 / out_height as f32;
    for y in 0..out_height {
        // Center-aligned sampling: output pixel centers map back into source
        // space half a texel shifted, matching standard bilinear resize.
        let src_y = (y as f32 + 0.5) * scale_y - 0.5;
        let y0 = src_y.floor() as isize;
        let fy = src_y - y0 as f32;
        for x in 0..out_width {
            let src_x = (x as f32 + 0.5) * scale_x - 0.5;
            let x0 = src_x.floor() as isize;
            let fx = src_x - x0 as f32;
            let top = sample(x0, y0) * (1.0 - fx) + sample(x0 + 1, y0) * fx;
            let bottom = sample(x0, y0 + 1) * (1.0 - fx) + sample(x0 + 1, y0 + 1) * fx;
            out[y * out_width + x] = top * (1.0 - fy) + bottom * fy;
        }
    }
    out
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct LetterboxTransform {
    pub(crate) scale: f32,
    pub(crate) pad_x: f32,
    pub(crate) pad_y: f32,
    pub(crate) input_width: u32,
    pub(crate) input_height: u32,
}

pub(crate) fn round_up_to_multiple(value: u32, multiple: u32) -> u32 {
    if multiple == 0 {
        return value;
    }
    value.div_ceil(multiple) * multiple
}

pub(crate) fn omniparser_letterbox(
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

pub(crate) fn preprocess_omniparser_letterbox(
    frame: ImageFrame<'_>,
    transform: LetterboxTransform,
) -> AiResult<Vec<f32>> {
    frame.validate()?;
    let width = transform.input_width as usize;
    let height = transform.input_height as usize;
    let plane = width * height;
    // fast_image_resize performs the content resampling once (issue #66); the loop
    // below only blits resized pixels into the padded letterbox with normalization.
    let resized_width = (frame.width as f32 * transform.scale).round().max(1.0) as u32;
    let resized_height = (frame.height as f32 * transform.scale).round().max(1.0) as u32;
    let content = resize_frame_fast(frame, resized_width, resized_height)?;
    let bpp = frame.format.bytes_per_pixel();
    let pad_left = transform.pad_x.round() as i32;
    let pad_top = transform.pad_y.round() as i32;
    let rw = resized_width as i32;
    let rh = resized_height as i32;
    let mut out = vec![114.0f32 / 255.0; 3 * plane];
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
            let (r, g, b) = match frame.format {
                PixelFormat::Rgb8 => (px[0], px[1], px[2]),
                _ => (px[2], px[1], px[0]),
            };
            let dst = (dst_y as usize) * width + dst_x as usize;
            out[dst] = r as f32 / 255.0;
            out[plane + dst] = g as f32 / 255.0;
            out[2 * plane + dst] = b as f32 / 255.0;
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct RawDetection {
    pub(crate) score: f32,
    pub(crate) x1: f32,
    pub(crate) y1: f32,
    pub(crate) x2: f32,
    pub(crate) y2: f32,
}

pub(crate) fn sigmoid(value: f32) -> f32 {
    1.0 / (1.0 + (-value).exp())
}

pub(crate) fn decode_omniparser_stride(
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
    // Logit-space pre-pruning (issue #107): skip the exp()/sigmoid for every cell
    // whose raw logit cannot reach the score threshold. Only surviving cells pay
    // for sigmoid and box decoding.
    let logit_threshold = if threshold <= 0.0 {
        f32::NEG_INFINITY
    } else if threshold >= 1.0 {
        f32::INFINITY
    } else {
        (threshold / (1.0 - threshold)).ln()
    };
    let mut out = Vec::new();
    for y in 0..height {
        for x in 0..width {
            let cell = y * width + x;
            let logit = cls[cell];
            if logit.is_nan() || logit < logit_threshold {
                continue;
            }
            let score = sigmoid(logit);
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

pub(crate) fn detection_iou(a: RawDetection, b: RawDetection) -> f32 {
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

pub(crate) fn nms_detections(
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
    pub(crate) session: Session,
    pub(crate) config: OmniParserConfig,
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
                    .map(|detection| {
                        // Clamp BOTH edges before deriving width/height (issue #86):
                        // clamping only x1 while keeping the unclamped width pushed
                        // the right edge |x1| pixels too far right.
                        let fw = frame.width as f32;
                        let fh = frame.height as f32;
                        let x1 = detection.x1.clamp(0.0, fw);
                        let y1 = detection.y1.clamp(0.0, fh);
                        let x2 = detection.x2.clamp(0.0, fw);
                        let y2 = detection.y2.clamp(0.0, fh);
                        DesktopElement {
                            label: "interactable_region".into(),
                            score: detection.score,
                            x: x1,
                            y: y1,
                            width: (x2 - x1).max(0.0),
                            height: (y2 - y1).max(0.0),
                        }
                    })
                    .collect(),
            );
        }

        // Compatibility path for older detector exports with postprocessing baked
        // into the graph. Output coordinates live in letterbox input space: the
        // uniform scale plus gray padding must be INVERTED ((c - pad) / scale) —
        // the naive input_width/frame.width ratio drifts with the aspect ratio and
        // offsets every detection on 16:9 desktops and tall PDF columns (issue #86).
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
            let mut detections = parse_separate_detections(
                boxes,
                scores,
                &labels,
                transform,
                self.config.score_threshold,
            )?;
            clamp_detections_to_frame(&mut detections, frame);
            return Ok(detections);
        }
        if outputs.len() == 0 {
            return Err(AiError::ModelOutput(
                "OmniParser returned no outputs".into(),
            ));
        }
        let (_shape, rows) = outputs[0].try_extract_tensor::<f32>()?;
        let mut detections = parse_row_detections(rows, transform, self.config.score_threshold)?;
        clamp_detections_to_frame(&mut detections, frame);
        Ok(detections)
    }
}

/// Upper-bound clamp for baked-postprocess exports (issue #107): unlike the stride
/// branch, the compatibility parsers only clamped at zero, letting coordinates beyond
/// the captured frame inflate detection boxes.
fn clamp_detections_to_frame(detections: &mut [DesktopElement], frame: ImageFrame<'_>) {
    let frame_width = frame.width as f32;
    let frame_height = frame.height as f32;
    for detection in detections {
        let x1 = detection.x.clamp(0.0, frame_width);
        let y1 = detection.y.clamp(0.0, frame_height);
        let x2 = (detection.x + detection.width).clamp(0.0, frame_width);
        let y2 = (detection.y + detection.height).clamp(0.0, frame_height);
        detection.x = x1;
        detection.y = y1;
        detection.width = (x2 - x1).max(0.0);
        detection.height = (y2 - y1).max(0.0);
    }
}

pub(crate) fn parse_separate_detections(
    boxes: &[f32],
    scores: &[f32],
    labels: &[f32],
    transform: LetterboxTransform,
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
        // Letterbox inverse projection (issue #86): subtract padding BEFORE
        // dividing by the uniform scale, then clamp both edges before deriving
        // width/height.
        let xa = (boxes[box_start] - transform.pad_x) / transform.scale;
        let ya = (boxes[box_start + 1] - transform.pad_y) / transform.scale;
        let xb = (boxes[box_start + 2] - transform.pad_x) / transform.scale;
        let yb = (boxes[box_start + 3] - transform.pad_y) / transform.scale;
        let x1 = xa.min(xb).max(0.0);
        let y1 = ya.min(yb).max(0.0);
        let x2 = xa.max(xb).max(0.0);
        let y2 = ya.max(yb).max(0.0);
        out.push(DesktopElement {
            label: labels
                .get(index)
                .map(|label| format!("class_{}", *label as i64))
                .unwrap_or_else(|| "element".into()),
            score,
            x: x1,
            y: y1,
            width: (x2 - x1).max(0.0),
            height: (y2 - y1).max(0.0),
        });
    }
    Ok(out)
}

pub(crate) fn parse_row_detections(
    rows: &[f32],
    transform: LetterboxTransform,
    threshold: f32,
) -> AiResult<Vec<DesktopElement>> {
    let mut out = Vec::new();
    for row in rows.as_chunks::<6>().0 {
        let score = row[4];
        if score < threshold {
            continue;
        }
        // Letterbox inverse projection (issue #86) — see parse_separate_detections.
        let xa = (row[0] - transform.pad_x) / transform.scale;
        let ya = (row[1] - transform.pad_y) / transform.scale;
        let xb = (row[2] - transform.pad_x) / transform.scale;
        let yb = (row[3] - transform.pad_y) / transform.scale;
        let x1 = xa.min(xb).max(0.0);
        let y1 = ya.min(yb).max(0.0);
        let x2 = xa.max(xb).max(0.0);
        let y2 = ya.max(yb).max(0.0);
        out.push(DesktopElement {
            label: format!("class_{}", row[5] as i64),
            score,
            x: x1,
            y: y1,
            width: (x2 - x1).max(0.0),
            height: (y2 - y1).max(0.0),
        });
    }
    Ok(out)
}
