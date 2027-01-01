use ort::session::Session;
use ort::value::Tensor;
use serde::{Deserialize, Serialize};
use std::ffi::{c_char, c_int, CString};
use std::path::PathBuf;
use super::onnx::*;
use super::asr::*;
use crate::marching_squares::MaskContour;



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

/// Tight foreground bounding box in normalized `[0,1]` low-resolution mask
/// coordinates: the inclusive pixel extent of every value `>= threshold`,
/// expanded to pixel borders (`min_x / width`, `(max_x + 1) / width`, ...).
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TightBbox {
    pub min_x: f32,
    pub min_y: f32,
    pub max_x: f32,
    pub max_y: f32,
}

/// One closed ring extracted in 256×256 low-resolution mask space.
/// `points` is a flattened `[x0,y0,x1,y1,...]` list normalized to `[0,1]` of the
/// low-resolution mask; closed rings repeat their first vertex at the end.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedContour {
    pub points: Vec<f32>,
    /// Enclosed area in low-resolution mask pixels².
    pub area_pixels: u32,
}

/// Low-resolution MobileSAM mask with contours extracted directly in 256×256
/// mask space (issue #149 Proposal 25). The legacy full-resolution
/// `SegmentationMask` path upsamples 256×256 to the original frame (33.2 MB of
/// f32 on a 4K frame) and thresholds ~8.3M interpolated values per click; this
/// struct lets a caller skip that: threshold here, crop to the tight foreground
/// bbox, extract subpixel marching-squares contours and project only the contour
/// vertices to the screen with [`SegmentationMaskLowRes::screen_contours`].
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SegmentationMaskLowRes {
    /// Low-resolution mask width (typically 256).
    pub width: u32,
    pub height: u32,
    /// Row-major confidence values in low-resolution mask space.
    pub probabilities: Vec<f32>,
    pub predicted_iou: f32,
    /// Threshold the contours and bbox were extracted at (`value >= threshold`).
    pub threshold: f32,
    pub original_width: u32,
    pub original_height: u32,
    pub resized_width: u32,
    pub resized_height: u32,
    /// Screen-space origin of ROI-local masks; zero for full-frame masks.
    #[serde(default)]
    pub origin_x: i32,
    #[serde(default)]
    pub origin_y: i32,
    /// Normalized tight foreground bbox of the low-res mask.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tight_bbox: Option<TightBbox>,
    /// Contour rings in normalized low-res mask coordinates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub contours: Vec<NormalizedContour>,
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

/// #374 P-2.5 production cache for MobileSAM ROI embeddings (anti-jitter):
/// reuses the cached ~4 MB embedding unless `>15%` of ROI tile hashes changed
/// or the center `1/2` region luminance shifted by `> 8.0 / 255.0`.
#[derive(Default)]
pub struct RoiEmbeddingCache {
    cached: Option<(Vec<u64>, f32, SamImageEmbedding)>,
}

impl RoiEmbeddingCache {
    pub fn new() -> Self {
        Self { cached: None }
    }

    pub fn get_if_valid(&self, tile_hashes: &[u64], center_mean_luma: f32) -> Option<&SamImageEmbedding> {
        let (prev_hashes, prev_luma, emb) = self.cached.as_ref()?;
        if should_invalidate_roi_embedding(prev_hashes, tile_hashes, *prev_luma, center_mean_luma) {
            return None;
        }
        Some(emb)
    }

    pub fn store(&mut self, tile_hashes: Vec<u64>, center_mean_luma: f32, embedding: SamImageEmbedding) {
        self.cached = Some((tile_hashes, center_mean_luma, embedding));
    }

    pub fn clear(&mut self) {
        self.cached = None;
    }
}

#[cfg(test)]
mod roi_cache_tests {
    use super::*;

    #[test]
    fn roi_embedding_cache_reuses_on_minor_jitter_and_invalidates_on_real_change() {
        let mut cache = RoiEmbeddingCache::new();
        let hashes: Vec<u64> = (0..20).collect();
        let emb = SamImageEmbedding {
            shape: vec![1, 256, 64, 64],
            data: vec![0.0; 16],
            original_width: 512,
            original_height: 512,
            resized_width: 1024,
            resized_height: 1024,
        };
        cache.store(hashes.clone(), 128.0, emb);

        // 1/20 = 5% tile change & +3.0 luma -> cache HIT!
        let mut jitter = hashes.clone();
        jitter[0] = 9999;
        assert!(cache.get_if_valid(&jitter, 131.0).is_some());

        // +9.0 luma shift -> cache MISS!
        assert!(cache.get_if_valid(&jitter, 137.0).is_none());

        // 4/20 = 20% tile change -> cache MISS!
        let mut big = hashes;
        for slot in &mut big[0..4] {
            *slot = 7777;
        }
        assert!(cache.get_if_valid(&big, 128.0).is_none());
    }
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

    /// Full-resolution segmentation mask (slow path): bilinear-upsamples the
    /// 256×256 decoder mask to the original frame (33.2 MB of f32 on a 4K frame
    /// and ~8.3M bilinear samples per click). Callers that only need the halo
    /// contour should use [`MobileSam::segment_point_low_res`] instead.
    pub fn segment_point(
        &mut self,
        embedding: &SamImageEmbedding,
        point: PointPrompt,
    ) -> AiResult<SegmentationMask> {
        let (selected, mask_width, mask_height, best_iou) =
            self.decode_point_mask(embedding, point)?;
        let probabilities = resize_mask_bilinear(
            &selected,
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

    /// Low-resolution contour fast path (issue #149 Proposal 25).
    ///
    /// Runs the same decoder as [`MobileSam::segment_point`] but thresholds the
    /// 256×256 mask directly, crops to its tight foreground bbox, extracts
    /// subpixel marching-squares contours in low-res space and returns them
    /// normalized to `[0,1]`. [`SegmentationMaskLowRes::screen_contours`] maps
    /// those rings through the letterbox inverse into the exact `MaskContour`
    /// wire shape used by the protocol. No full-frame f32 mask is ever
    /// allocated: on a 4K frame the legacy path allocates 33.2 MB and
    /// interpolates ~8.3M pixels per click.
    pub fn segment_point_low_res(
        &mut self,
        embedding: &SamImageEmbedding,
        point: PointPrompt,
        threshold: f32,
    ) -> AiResult<SegmentationMaskLowRes> {
        let (selected, mask_width, mask_height, best_iou) =
            self.decode_point_mask(embedding, point)?;
        let (tight_bbox, contours) =
            extract_low_res_contours(&selected, mask_width, mask_height, threshold);
        Ok(SegmentationMaskLowRes {
            width: mask_width as u32,
            height: mask_height as u32,
            probabilities: selected,
            predicted_iou: best_iou,
            threshold,
            original_width: embedding.original_width,
            original_height: embedding.original_height,
            resized_width: embedding.resized_width,
            resized_height: embedding.resized_height,
            origin_x: 0,
            origin_y: 0,
            tight_bbox,
            contours,
        })
    }

    /// Runs the MobileSAM point decoder and returns the selected low-res mask
    /// (already sliced from the multi-mask decoder output), its two mask
    /// dimensions and the best predicted IoU.
    fn decode_point_mask(
        &mut self,
        embedding: &SamImageEmbedding,
        point: PointPrompt,
    ) -> AiResult<(Vec<f32>, usize, usize, f32)> {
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
        let (mask_shape, mask_data) = outputs[0].try_extract_tensor::<f32>()?;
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
        // Clone only the selected mask (issue #149): `to_owned()` on the whole
        // tensor copied all `mask_count` candidate masks (~1MB for 4×256² f32).
        let selected = mask_data[best_index * stride..(best_index + 1) * stride].to_vec();
        Ok((selected, mask_width, mask_height, best_iou))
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
/// edge gradients so the optical contour hugs the real shape. This is the
/// explicit full-resolution slow path (33.2 MB for a 4K frame); the low-res
/// contour fast path never calls it.
pub fn resize_mask_bilinear(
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

/// Legacy name for [`resize_mask_bilinear`]. The implementation has been
/// bilinear since issue #86; the old name is kept so existing callers and the
/// `mask_resize_preserves_nearest_values` test compile unchanged.
pub fn resize_mask_nearest(
    input: &[f32],
    width: usize,
    height: usize,
    out_width: u32,
    out_height: u32,
) -> Vec<f32> {
    resize_mask_bilinear(input, width, height, out_width, out_height)
}

/// Letterbox inverse for the SAM low-resolution mask: low-res mask space to
/// resized (letterboxed) encoder frame to original screen frame. This is the
/// inverse of the forward prompt mapping in `MobileSam::segment_point`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) struct LowResMaskMapping {
    pub(crate) low_res_width: u32,
    pub(crate) low_res_height: u32,
    pub(crate) resized_width: u32,
    pub(crate) resized_height: u32,
    pub(crate) original_width: u32,
    pub(crate) original_height: u32,
}

impl LowResMaskMapping {
    pub(crate) fn from_mask(mask: &SegmentationMaskLowRes) -> Self {
        Self {
            low_res_width: mask.width.max(1),
            low_res_height: mask.height.max(1),
            resized_width: mask.resized_width,
            resized_height: mask.resized_height,
            original_width: mask.original_width,
            original_height: mask.original_height,
        }
    }

    /// Maps a low-res mask lattice point back to screen coordinates and clips
    /// it to the original frame. Contours of a mask touching the frame edge
    /// land half a low-res pixel outside it, so the clip is load-bearing.
    pub(crate) fn screen_point(&self, x: f32, y: f32) -> (f32, f32) {
        let resized_x = x * (self.resized_width as f32 / self.low_res_width as f32);
        let resized_y = y * (self.resized_height as f32 / self.low_res_height as f32);
        let scale_x =
            (self.resized_width as f32 / self.original_width.max(1) as f32).max(f32::EPSILON);
        let scale_y =
            (self.resized_height as f32 / self.original_height.max(1) as f32).max(f32::EPSILON);
        (
            (resized_x / scale_x).clamp(0.0, self.original_width as f32),
            (resized_y / scale_y).clamp(0.0, self.original_height as f32),
        )
    }
}

impl SegmentationMaskLowRes {
    /// Projects the normalized low-res rings back through the letterbox inverse
    /// into screen-space [`MaskContour`]s, the exact wire shape expected by
    /// `layer1.ai.segment` / `layer1.ai.segmentShared` (`points`, `areaPixels`,
    /// optional `svgPath`). Vertices are boundary-clipped to the original
    /// frame, simplified at screen scale (RDP epsilon 1.2 px, same as
    /// `marching_squares::extract_contours`) and given a smooth closed cubic
    /// path (Catmull-Rom to Bezier via kurbo).
    pub fn screen_contours(&self) -> Vec<MaskContour> {
        let mapping = LowResMaskMapping::from_mask(self);
        let width = self.width.max(1) as f32;
        let height = self.height.max(1) as f32;
        let offset_x = self.origin_x as f32;
        let offset_y = self.origin_y as f32;
        let mut out = Vec::new();
        for contour in &self.contours {
            let ring: Vec<(f32, f32)> = contour
                .points
                .chunks_exact(2)
                .map(|p| {
                    let (sx, sy) = mapping.screen_point(p[0] * width, p[1] * height);
                    (sx + offset_x, sy + offset_y)
                })
                .collect();
            if ring.len() < 4 {
                continue;
            }
            let closed = (ring[0].0 - ring[ring.len() - 1].0).abs() < 0.01
                && (ring[0].1 - ring[ring.len() - 1].1).abs() < 0.01;
            let simplified = if closed {
                simplify_closed_ring(&ring)
            } else {
                rdp_simplify(&ring, 1.2)
            };
            let mut points = Vec::with_capacity(simplified.len() * 2);
            let mut area = 0.0f32;
            for i in 0..simplified.len() {
                let (x0, y0) = simplified[i];
                let (x1, y1) = simplified[(i + 1) % simplified.len()];
                area += x0 * y1 - x1 * y0;
                points.push(x0);
                points.push(y0);
            }
            let area_pixels = (area.abs() / 2.0).round() as u32;
            if area_pixels < 8 {
                continue;
            }
            let svg_path = smooth_svg_path(&points);
            out.push(MaskContour {
                points,
                area_pixels,
                svg_path,
            });
        }
        out
    }
}

/// Thresholds a low-res MobileSAM mask in its own 256x256 space, finds the
/// tight foreground bbox, and extracts subpixel marching-squares contour rings
/// (only over the 1px-expanded bbox, never the full frame). Normalized vertex
/// coordinates are `low_res_lattice / mask_dimension`.
fn extract_low_res_contours(
    values: &[f32],
    width: usize,
    height: usize,
    threshold: f32,
) -> (Option<TightBbox>, Vec<NormalizedContour>) {
    if width < 2 || height < 2 || values.len() < width * height {
        return (None, Vec::new());
    }
    let mut bounds: Option<(usize, usize, usize, usize)> = None;
    for y in 0..height {
        for x in 0..width {
            if values[y * width + x] >= threshold {
                bounds = Some(match bounds {
                    None => (x, y, x, y),
                    Some((min_x, min_y, max_x, max_y)) => (
                        min_x.min(x),
                        min_y.min(y),
                        max_x.max(x),
                        max_y.max(y),
                    ),
                });
            }
        }
    }
    let Some((min_x, min_y, max_x, max_y)) = bounds else {
        return (None, Vec::new());
    };
    let tight = TightBbox {
        min_x: min_x as f32 / width as f32,
        min_y: min_y as f32 / height as f32,
        max_x: (max_x + 1) as f32 / width as f32,
        max_y: (max_y + 1) as f32 / height as f32,
    };

    let inside = |x: isize, y: isize| -> bool {
        x >= 0
            && y >= 0
            && x < width as isize
            && y < height as isize
            && values[y as usize * width + x as usize] >= threshold
    };
    let value_at = |x: isize, y: isize| -> Option<f32> {
        if x < 0 || y < 0 || x >= width as isize || y >= height as isize {
            None
        } else {
            Some(values[y as usize * width + x as usize])
        }
    };
    // Subpixel crossing on a lattice edge (pixel centers sit on integer
    // coordinates, like marching_squares.rs). Linear interpolation of the
    // threshold crossing yields fractional vertices instead of a stair-step.
    let crossing = |ax: isize, ay: isize, bx: isize, by: isize| -> (f32, f32) {
        let t = match (value_at(ax, ay), value_at(bx, by)) {
            (Some(a), Some(b)) => {
                let span = b - a;
                if span.abs() <= f32::EPSILON {
                    0.5
                } else {
                    ((threshold - a) / span).clamp(0.0, 1.0)
                }
            }
            // Out-of-frame neighbours are outside; place the virtual crossing
            // at the edge midpoint so clipping trims it at the frame boundary.
            _ => 0.5,
        };
        (
            ax as f32 + (bx - ax) as f32 * t,
            ay as f32 + (by - ay) as f32 * t,
        )
    };

    let mut segments: Vec<((f32, f32), (f32, f32))> = Vec::new();
    for cy in (min_y as isize - 1)..=(max_y as isize) {
        for cx in (min_x as isize - 1)..=(max_x as isize) {
            let tl = inside(cx, cy);
            let tr = inside(cx + 1, cy);
            let br = inside(cx + 1, cy + 1);
            let bl = inside(cx, cy + 1);
            let case = (tl as u8) << 3 | (tr as u8) << 2 | (br as u8) << 1 | bl as u8;
            if case == 0 || case == 15 {
                continue;
            }
            let top = || crossing(cx, cy, cx + 1, cy);
            let right = || crossing(cx + 1, cy, cx + 1, cy + 1);
            let bottom = || crossing(cx, cy + 1, cx + 1, cy + 1);
            let left = || crossing(cx, cy, cx, cy + 1);
            match case {
                1 | 14 => segments.push((left(), bottom())),
                2 | 13 => segments.push((bottom(), right())),
                3 | 12 => segments.push((left(), right())),
                4 | 11 => segments.push((top(), right())),
                6 | 9 => segments.push((top(), bottom())),
                7 | 8 => segments.push((left(), top())),
                5 => {
                    segments.push((left(), top()));
                    segments.push((bottom(), right()));
                }
                10 => {
                    segments.push((top(), right()));
                    segments.push((left(), bottom()));
                }
                _ => {}
            }
        }
    }

    // Chain segments into closed rings by endpoint adjacency (same hash join as
    // marching_squares::extract_contours, issue #94).
    let mut polylines: Vec<Vec<(f32, f32)>> = Vec::new();
    let mut used = vec![false; segments.len()];
    let quantize =
        |p: (f32, f32)| ((p.0 * 1024.0).round() as i64, (p.1 * 1024.0).round() as i64);
    let mut endpoints: std::collections::HashMap<(i64, i64), Vec<usize>> =
        std::collections::HashMap::new();
    for (index, segment) in segments.iter().enumerate() {
        endpoints.entry(quantize(segment.0)).or_default().push(index);
        endpoints.entry(quantize(segment.1)).or_default().push(index);
    }
    for start in 0..segments.len() {
        if used[start] {
            continue;
        }
        used[start] = true;
        let mut chain = vec![segments[start].0, segments[start].1];
        loop {
            let tail = *chain.last().unwrap();
            if quantize(tail) == quantize(chain[0]) {
                break;
            }
            let tail_key = quantize(tail);
            let mut found = false;
            if let Some(candidates) = endpoints.get(&tail_key) {
                for &next in candidates {
                    if used[next] {
                        continue;
                    }
                    let (a, b) = segments[next];
                    if quantize(a) == tail_key {
                        chain.push(b);
                    } else {
                        chain.push(a);
                    }
                    used[next] = true;
                    found = true;
                    break;
                }
            }
            if !found {
                break;
            }
        }
        if chain.len() >= 4 {
            polylines.push(chain);
        }
    }

    let mut contours = Vec::new();
    for chain in polylines {
        let mut area = 0.0f32;
        for i in 0..chain.len() {
            let (x0, y0) = chain[i];
            let (x1, y1) = chain[(i + 1) % chain.len()];
            area += x0 * y1 - x1 * y0;
        }
        let area_pixels = (area.abs() / 2.0).round() as u32;
        if area_pixels == 0 {
            continue;
        }
        let mut points = Vec::with_capacity(chain.len() * 2);
        for (x, y) in &chain {
            points.push(*x / width as f32);
            points.push(*y / height as f32);
        }
        contours.push(NormalizedContour {
            points,
            area_pixels,
        });
    }
    (Some(tight), contours)
}

/// Closed-ring RDP (issue #94): rotate to the vertex farthest from the centroid
/// so the chord is a stable extremal anchor, simplify, then keep the closure.
/// Mirrors the ring logic in `marching_squares::extract_contours`.
fn simplify_closed_ring(points: &[(f32, f32)]) -> Vec<(f32, f32)> {
    let ring = &points[..points.len() - 1];
    if ring.len() < 3 {
        return points.to_vec();
    }
    let cx = ring.iter().map(|p| p.0).sum::<f32>() / ring.len() as f32;
    let cy = ring.iter().map(|p| p.1).sum::<f32>() / ring.len() as f32;
    let anchor = ring
        .iter()
        .enumerate()
        .max_by(|(_, a), (_, b)| {
            let da = (a.0 - cx).powi(2) + (a.1 - cy).powi(2);
            let db = (b.0 - cx).powi(2) + (b.1 - cy).powi(2);
            da.partial_cmp(&db).unwrap_or(std::cmp::Ordering::Equal)
        })
        .map(|(index, _)| index)
        .unwrap_or(0);
    let mut rotated: Vec<(f32, f32)> = ring[anchor..].to_vec();
    rotated.extend_from_slice(&ring[..anchor]);
    rotated.push(rotated[0]);
    rdp_simplify(&rotated, 1.2)
}

/// Ramer-Douglas-Peucker simplification (same epsilon as the full-res path).
fn rdp_simplify(points: &[(f32, f32)], epsilon: f32) -> Vec<(f32, f32)> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let first = points[0];
    let last = points[points.len() - 1];
    let mut max_dist = 0f32;
    let mut max_idx = 0usize;
    for (i, p) in points.iter().enumerate().skip(1).take(points.len() - 2) {
        let d = point_line_distance(*p, first, last);
        if d > max_dist {
            max_dist = d;
            max_idx = i;
        }
    }
    if max_dist > epsilon {
        let mut left = rdp_simplify(&points[..=max_idx], epsilon);
        let right = rdp_simplify(&points[max_idx..], epsilon);
        left.pop();
        left.extend(right);
        left
    } else {
        vec![first, last]
    }
}

fn point_line_distance(p: (f32, f32), a: (f32, f32), b: (f32, f32)) -> f32 {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let len = (dx * dx + dy * dy).sqrt();
    if len < f32::EPSILON {
        return ((p.0 - a.0).powi(2) + (p.1 - a.1).powi(2)).sqrt();
    }
    ((p.1 - a.1) * dx - (p.0 - a.0) * dy).abs() / len
}

/// Rounds a screen-space coordinate to 1/1000 px so SVG path strings stay compact
/// while staying well below the point coordinates f32 precision.
fn round_coord(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Builds an optional SVG path string for a simplified contour using a closed
/// Catmull-Rom spline converted to cubic Béziers (kurbo `BezPath`). The curve
/// interpolates every `points` vertex, so the smooth path and the polygon describe
/// the same ring; the polygon stays the canonical wire representation.
fn smooth_svg_path(points: &[f32]) -> Option<String> {
    use kurbo::{BezPath, Point};
    let n = points.len() / 2;
    if n < 3 {
        return None;
    }
    let pt = |i: usize| -> Point {
        Point::new(
            round_coord(points[i * 2] as f64),
            round_coord(points[i * 2 + 1] as f64),
        )
    };
    let closed = (points[0] - points[(n - 1) * 2]).abs() < 0.01
        && (points[1] - points[(n - 1) * 2 + 1]).abs() < 0.01;
    let mut path = BezPath::new();
    if closed {
        let ring = n - 1; // the last vertex repeats the first
        if ring < 3 {
            return None;
        }
        path.move_to(pt(0));
        for i in 0..ring {
            let p0 = pt(i);
            let p1 = pt((i + 1) % ring);
            let prev = pt((i + ring - 1) % ring);
            let next = pt((i + 2) % ring);
            let c1 = Point::new(
                round_coord(p0.x + (p1.x - prev.x) / 6.0),
                round_coord(p0.y + (p1.y - prev.y) / 6.0),
            );
            let c2 = Point::new(
                round_coord(p1.x - (next.x - p0.x) / 6.0),
                round_coord(p1.y - (next.y - p0.y) / 6.0),
            );
            path.curve_to(c1, c2, p1);
        }
        path.close_path();
    } else {
        // Border-clipped contours are open; clamp the endpoint neighbours.
        path.move_to(pt(0));
        for i in 0..n - 1 {
            let p0 = pt(i);
            let p1 = pt(i + 1);
            let prev = pt(i.saturating_sub(1));
            let next = pt((i + 2).min(n - 1));
            let c1 = Point::new(
                round_coord(p0.x + (p1.x - prev.x) / 6.0),
                round_coord(p0.y + (p1.y - prev.y) / 6.0),
            );
            let c2 = Point::new(
                round_coord(p1.x - (next.x - p0.x) / 6.0),
                round_coord(p1.y - (next.y - p0.y) / 6.0),
            );
            path.curve_to(c1, c2, p1);
        }
    }
    Some(path.to_svg())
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

/// Allocating convenience wrapper; `detect()` uses the reusable-buffer path.
#[allow(dead_code)]
pub(crate) fn preprocess_omniparser_letterbox(
    frame: ImageFrame<'_>,
    transform: LetterboxTransform,
) -> AiResult<Vec<f32>> {
    let mut out = Vec::new();
    preprocess_omniparser_letterbox_into(frame, transform, &mut out)?;
    Ok(out)
}

/// Writes the LUT-normalized OmniParser NCHW letterbox into a caller-owned
/// buffer. `detect()` calls this inside `onnx::with_reusable_nchw_buffer` so
/// the thread-local ~12 MB f32 scratch allocation is reused per inference
/// (issue #149 proposal 26) instead of allocating a fresh `Vec<f32>` each call.
pub(crate) fn preprocess_omniparser_letterbox_into(
    frame: ImageFrame<'_>,
    transform: LetterboxTransform,
    out: &mut Vec<f32>,
) -> AiResult<()> {
    frame.validate()?;
    // fast_image_resize performs the content resampling once (issue #66); the
    // channel reorder, zero-to-one LUT normalization and gray-114 letterbox
    // padding now happen in onnx::fill_letterbox_nchw (issue #149 proposal 26).
    let resized_width = (frame.width as f32 * transform.scale).round().max(1.0) as u32;
    let resized_height = (frame.height as f32 * transform.scale).round().max(1.0) as u32;
    let content = resize_frame_fast(frame, resized_width, resized_height)?;
    let pad_left = transform.pad_x.round() as i32;
    let pad_top = transform.pad_y.round() as i32;
    fill_letterbox_nchw(
        &content,
        frame.format,
        resized_width,
        resized_height,
        transform.input_width,
        transform.input_height,
        pad_left,
        pad_top,
        out,
    )?;
    Ok(())
}

#[cfg(test)]
mod low_res_contour_tests {
    use super::*;

    fn rect_values(
        width: usize,
        height: usize,
        x0: usize,
        y0: usize,
        x1: usize,
        y1: usize,
    ) -> Vec<f32> {
        let mut values = vec![0.0f32; width * height];
        for y in y0..y1 {
            for x in x0..x1 {
                values[y * width + x] = 1.0;
            }
        }
        values
    }

    fn low_res_mask(values: Vec<f32>) -> SegmentationMaskLowRes {
        let (tight_bbox, contours) = extract_low_res_contours(&values, 256, 256, 0.5);
        SegmentationMaskLowRes {
            width: 256,
            height: 256,
            probabilities: values,
            predicted_iou: 0.9,
            threshold: 0.5,
            original_width: 1920,
            original_height: 1080,
            resized_width: 1024,
            resized_height: 576,
            origin_x: 0,
            origin_y: 0,
            tight_bbox,
            contours,
        }
    }

    fn bounds_of(points: &[f32]) -> (f32, f32, f32, f32) {
        let mut min_x = f32::MAX;
        let mut min_y = f32::MAX;
        let mut max_x = f32::MIN;
        let mut max_y = f32::MIN;
        for p in points.chunks_exact(2) {
            min_x = min_x.min(p[0]);
            max_x = max_x.max(p[0]);
            min_y = min_y.min(p[1]);
            max_y = max_y.max(p[1]);
        }
        (min_x, min_y, max_x, max_y)
    }

    #[test]
    fn low_res_contour_extracts_subpixel_rectangle_in_256_space() {
        let mask = low_res_mask(rect_values(256, 256, 64, 32, 192, 224));
        let bbox = mask.tight_bbox.expect("tight bbox");
        assert_eq!(
            bbox,
            TightBbox {
                min_x: 0.25,
                min_y: 0.125,
                max_x: 0.75,
                max_y: 0.875,
            }
        );
        assert_eq!(mask.contours.len(), 1, "expected one ring, got {}", mask.contours.len());
        let contour = &mask.contours[0];
        assert!(contour.points.len() >= 8);
        let (min_x, min_y, max_x, max_y) = bounds_of(&contour.points);
        // Normalized -> 256x256 lattice coordinates. A filled pixel spans
        // [center-0.5, center+0.5], so the ring runs 63.5..191.5 / 31.5..223.5.
        assert!((min_x * 256.0 - 63.5).abs() < 0.02, "min_x={}", min_x * 256.0);
        assert!((max_x * 256.0 - 191.5).abs() < 0.02, "max_x={}", max_x * 256.0);
        assert!((min_y * 256.0 - 31.5).abs() < 0.02, "min_y={}", min_y * 256.0);
        assert!((max_y * 256.0 - 223.5).abs() < 0.02, "max_y={}", max_y * 256.0);
        // 128 x 192 low-res pixels enclosed.
        assert_eq!(contour.area_pixels, 24576);
    }

    #[test]
    fn low_res_contour_interpolates_subpixel_threshold_crossings() {
        let mut values = vec![0.0f32; 256 * 256];
        for y in 0..256 {
            for x in 0..256 {
                values[y * 256 + x] = x as f32;
            }
        }
        // Inside is x >= 101 (100 < 100.25 <= 101). Linear interpolation between
        // pixel centers 100 and 101 puts the crossing at exactly x=100.25.
        let (_, contours) = extract_low_res_contours(&values, 256, 256, 100.25);
        assert_eq!(contours.len(), 1);
        let mut crossings = 0;
        for p in contours[0].points.chunks_exact(2) {
            let x = p[0] * 256.0;
            if x < 101.0 {
                assert!((x - 100.25).abs() < 2e-3, "expected 100.25, got {x}");
                crossings += 1;
            }
        }
        assert!(crossings >= 2, "no interpolated left-edge vertices: {crossings}");
        // Virtual out-of-frame crossing stays at the edge midpoint (255.5).
        assert!(contours[0]
            .points
            .chunks_exact(2)
            .any(|p| (p[0] * 256.0 - 255.5).abs() < 0.01));
    }

    #[test]
    fn low_res_letterbox_inverse_maps_vertices_to_screen_space() {
        let mapping = LowResMaskMapping {
            low_res_width: 256,
            low_res_height: 256,
            resized_width: 1024,
            resized_height: 576,
            original_width: 1920,
            original_height: 1080,
        };
        let (x, y) = mapping.screen_point(128.0, 128.0);
        assert!((x - 960.0).abs() < 1e-3 && (y - 540.0).abs() < 1e-3, "center=({x},{y})");
        let (x, y) = mapping.screen_point(64.0, 32.0);
        // 64 * (1024 / 256) = 256 letterbox px; 256 / (1024 / 1920) = 480.
        assert!((x - 480.0).abs() < 1e-3, "x={x}");
        // 32 * (576 / 256) = 72 letterbox px; 72 / (576 / 1080) = 135.
        assert!((y - 135.0).abs() < 1e-3, "y={y}");

        let mask = low_res_mask(rect_values(256, 256, 64, 32, 192, 224));
        let contours = mask.screen_contours();
        assert_eq!(contours.len(), 1);
        let (min_x, min_y, max_x, max_y) = bounds_of(&contours[0].points);
        assert!((min_x - 476.25).abs() < 0.1, "min_x={min_x}");
        assert!((max_x - 1436.25).abs() < 0.1, "max_x={max_x}");
        assert!((min_y - 132.890625).abs() < 0.1, "min_y={min_y}");
        assert!((max_y - 942.890625).abs() < 0.1, "max_y={max_y}");

        // Portrait frames letterbox by height instead of width.
        let portrait = LowResMaskMapping {
            resized_width: 576,
            resized_height: 1024,
            original_width: 1080,
            original_height: 1920,
            ..mapping
        };
        let (x, y) = portrait.screen_point(128.0, 128.0);
        assert!((x - 540.0).abs() < 1e-3 && (y - 960.0).abs() < 1e-3, "center=({x},{y})");
    }

    #[test]
    fn low_res_contours_clip_to_frame_boundary() {
        let mapping = LowResMaskMapping {
            low_res_width: 256,
            low_res_height: 256,
            resized_width: 1024,
            resized_height: 576,
            original_width: 1920,
            original_height: 1080,
        };
        assert_eq!(mapping.screen_point(-4.0, -4.0), (0.0, 0.0));
        assert_eq!(mapping.screen_point(300.0, 300.0), (1920.0, 1080.0));

        // Full-foreground mask: raw ring vertices at -0.5 and 255.5 low-res px
        // land outside the frame on the top/left and must clip to 0.
        let mask = low_res_mask(vec![1.0f32; 256 * 256]);
        let contours = mask.screen_contours();
        assert_eq!(contours.len(), 1);
        let (min_x, min_y, max_x, max_y) = bounds_of(&contours[0].points);
        assert_eq!(min_x, 0.0);
        assert_eq!(min_y, 0.0);
        assert!(max_x <= 1920.0 && max_y <= 1080.0);
        for p in contours[0].points.chunks_exact(2) {
            assert!((0.0..=1920.0).contains(&p[0]), "x out of frame: {}", p[0]);
            assert!((0.0..=1080.0).contains(&p[1]), "y out of frame: {}", p[1]);
        }

        // Left/top-touching strip keeps its right boundary while clipped at 0.
        let strip = low_res_mask(rect_values(256, 256, 0, 64, 128, 192));
        let contours = strip.screen_contours();
        assert!(!contours.is_empty());
        for contour in &contours {
            for p in contour.points.chunks_exact(2) {
                assert!((0.0..=1920.0).contains(&p[0]));
                assert!((0.0..=1080.0).contains(&p[1]));
            }
        }
    }

    #[test]
    fn low_res_screen_contours_match_protocol_shape_and_smooth_path() {
        let mask = low_res_mask(rect_values(256, 256, 64, 32, 192, 224));
        let contours = mask.screen_contours();
        assert_eq!(contours.len(), 1);
        let contour = &contours[0];
        assert!(contour.area_pixels > 700_000, "area={}", contour.area_pixels);
        assert!(contour.points.len() >= 8);
        let svg = contour.svg_path.as_deref().expect("smooth path present");
        assert!(svg.starts_with('M'), "svg: {svg}");
        assert!(svg.contains('C'), "expected cubic segments: {svg}");
        assert!(svg.ends_with('Z'), "expected closed path: {svg}");
        let parsed = kurbo::BezPath::from_svg(svg).expect("valid SVG path");
        let curves = parsed
            .elements()
            .iter()
            .filter(|el| matches!(el, kurbo::PathEl::CurveTo(..)))
            .count();
        assert!(curves >= 3, "expected smooth cubic ring, got {curves}: {svg}");

        // Same camelCase wire shape as marching_squares::MaskContour.
        let json = serde_json::to_value(contour).expect("contour serializes");
        assert!(json.get("areaPixels").is_some());
        assert!(json.get("svgPath").is_some());
        let decoded: MaskContour = serde_json::from_value(json).expect("protocol contour");
        assert_eq!(&decoded, contour);
        let mask_json = serde_json::to_value(&mask).expect("low-res mask serializes");
        assert!(mask_json.get("predictedIou").is_some());
        assert!(mask_json.get("tightBbox").is_some());
        assert!(mask_json.get("originalWidth").is_some());
        assert!(mask_json.get("probabilities").is_some());
    }

    #[test]
    fn empty_low_res_mask_has_no_bbox_contours_or_screen_path() {
        let mask = low_res_mask(vec![0.0f32; 256 * 256]);
        assert!(mask.tight_bbox.is_none());
        assert!(mask.contours.is_empty());
        assert!(mask.screen_contours().is_empty());
    }

    #[test]
    fn omniparser_letterbox_lut_matches_reused_buffer_and_pads_gray_114() {
        let frame = ImageFrame {
            width: 4,
            height: 2,
            format: PixelFormat::Bgra8,
            pixels: &[
                0, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 255, 255, 255, 255,
                0, 0, 0, 255, 0, 0, 255, 255, 0, 255, 0, 255, 255, 255, 255, 255,
            ],
        };
        let transform = omniparser_letterbox(4, 2, 1.0, 32, 32).expect("letterbox");
        let owned = preprocess_omniparser_letterbox(frame, transform).expect("owned letterbox");
        let mut reused = vec![7.0f32; 3];
        preprocess_omniparser_letterbox_into(frame, transform, &mut reused)
            .expect("into letterbox");
        assert_eq!(owned, reused);
        let width = transform.input_width as usize;
        let plane = width * transform.input_height as usize;
        assert_eq!(owned[0], 114.0 / 255.0);
        // Row 8 is the first content row: BGRA (0,0,0) -> 0; then red, green, white.
        let row = 8 * width;
        assert_eq!(owned[row], 0.0);
        // Resampling blends the source pixels, so each channel only needs a
        // clearly non-zero bar in its own NCHW plane (R, G, B order).
        assert!(owned[row..row + width].iter().any(|v| *v > 0.5));
        assert!(owned[plane + row..plane + row + width]
            .iter()
            .any(|v| *v > 0.5));
        assert!(owned[2 * plane + row..2 * plane + row + width]
            .iter()
            .any(|v| *v > 0.5));
    }

    #[test]
    fn resize_mask_bilinear_is_the_renamed_legacy_api() {
        let source = [0.0f32, 1.0, 0.5, 0.25];
        assert_eq!(
            resize_mask_bilinear(&source, 2, 2, 4, 4),
            resize_mask_nearest(&source, 2, 2, 4, 4)
        );
        assert_eq!(resize_mask_bilinear(&source, 2, 2, 4, 4)[1], 0.25);
    }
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
        let outputs = with_reusable_nchw_buffer(|pixels| -> AiResult<_> {
            preprocess_omniparser_letterbox_into(frame, transform, pixels)?;
            let input = ort::value::TensorRef::from_array_view((
                vec![
                    1_i64,
                    3,
                    transform.input_height as i64,
                    transform.input_width as i64,
                ],
                pixels.as_slice(),
            ))?;
            Ok(self.session.run(ort::inputs![input])?)
        })?;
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
