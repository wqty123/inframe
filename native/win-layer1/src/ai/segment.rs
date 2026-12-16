//! P2-3 (part 1) — MobileSAM prompt-driven segmentation pipeline.
//!
//! ## Adapter contract
//! - **Encoder** [`MODEL_SEGMENT_ENCODER`]: RGB frame → `NCHW` `f32`
//!   `[1, 3, S, S]` (`S = encoder_input_size`, letterboxed by default with
//!   half-range normalization) → `image_embeddings`.
//! - **Decoder** [`MODEL_SEGMENT_DECODER`]: `image_embeddings` + `point_coords`
//!   `[1, N, 2]` (points mapped into the `S×S` canvas) + `point_labels`
//!   `[1, N]` (`1.0` foreground, `0.0` background) → `masks`
//!   `[1, K, MH, MW]` logits and (optionally) `iou_predictions` `[1, K]` logits.
//! - **Post-processing** (this module): sigmoid/`mask_threshold` binarization,
//!   multimask selection (highest predicted IoU among eligible masks, or
//!   largest area when no IoU output is configured; ties → lowest index),
//!   nearest-neighbour mapping of the low-resolution mask back onto the source
//!   pixel grid through the inverse letterbox transform, 4-connected component
//!   labeling, prompt-component selection, bounding box, row-major
//!   [`MaskRle`], simplified outer-boundary polygon and mean-probability score.
//!
//! ## Fail-closed behaviour
//! Empty/oversized prompt sets, non-finite or out-of-bounds prompts, malformed
//! tensors, non-finite logits, masks whose foreground area is below
//! `min_area_px`, and masks that vanish when mapped back into the source image
//! all return a typed [`AiError`] instead of an empty or partial result.
//!
//! ## Status
//! Pre/post-processing and the host contract are complete and unit-tested with
//! [`FakeModelHost`](super::FakeModelHost); exporting the MobileSAM ViT-T
//! encoder/decoder weights to ONNX graphs matching this contract and running
//! them on DirectML is the deferred model-wiring step.

use serde::Serialize;

use super::elements::PixelRect;
use super::error::AiError;
use super::frame::FrameView;
use super::host::{ModelHost, MODEL_SEGMENT_DECODER, MODEL_SEGMENT_ENCODER};
use super::tensor::{Inputs, Outputs, Tensor};
use super::transform::{
    preprocess_nchw, ChannelNorm, FitMode, LetterboxTransform, MAX_MODEL_INPUT_DIM,
};

/// Configuration of the MobileSAM segmentation pipeline.
#[derive(Debug, Clone, PartialEq)]
pub struct SegmentationConfig {
    /// Encoder host model id (default [`MODEL_SEGMENT_ENCODER`]).
    pub encoder_model_id: String,
    /// Decoder host model id (default [`MODEL_SEGMENT_DECODER`]).
    pub decoder_model_id: String,
    /// Encoder image input tensor name.
    pub image_input_name: String,
    /// Square encoder input canvas size in pixels (1024 for MobileSAM ViT-T).
    pub encoder_input_size: u32,
    /// Fit mode mapping source pixels onto the encoder canvas.
    pub fit: FitMode,
    /// Normalization applied to the encoder input.
    pub norm: ChannelNorm,
    /// Decoder input tensor name for the encoder embedding.
    pub embedding_input_name: String,
    /// Encoder output tensor name carrying the image embedding.
    pub embedding_output_name: String,
    /// Decoder input tensor name for point coordinates.
    pub point_coords_input_name: String,
    /// Decoder input tensor name for point labels.
    pub point_labels_input_name: String,
    /// Decoder output tensor name for mask logits.
    pub masks_output_name: String,
    /// Optional decoder output tensor name for predicted IoU logits.
    pub iou_output_name: Option<String>,
    /// Probability threshold in `(0, 1)` applied to sigmoid(mask logit).
    pub mask_threshold: f32,
    /// Minimum foreground pixels for a candidate mask to be eligible.
    pub min_area_px: u32,
    /// Maximum number of multimask candidates `K` accepted from the decoder.
    pub max_masks_per_prompt: usize,
    /// Maximum number of point prompts per decoder query.
    pub max_prompts: usize,
}

impl SegmentationConfig {
    /// Defaults for the MobileSAM encoder/decoder adapter contract.
    pub fn mobilesam() -> Self {
        Self {
            encoder_model_id: MODEL_SEGMENT_ENCODER.to_string(),
            decoder_model_id: MODEL_SEGMENT_DECODER.to_string(),
            image_input_name: "image".to_string(),
            encoder_input_size: 1024,
            fit: FitMode::Letterbox,
            norm: ChannelNorm::HALF_RANGE,
            embedding_input_name: "image_embeddings".to_string(),
            embedding_output_name: "image_embeddings".to_string(),
            point_coords_input_name: "point_coords".to_string(),
            point_labels_input_name: "point_labels".to_string(),
            masks_output_name: "masks".to_string(),
            iou_output_name: Some("iou_predictions".to_string()),
            mask_threshold: 0.5,
            min_area_px: 1,
            max_masks_per_prompt: 3,
            max_prompts: 8,
        }
    }

    /// Validates configuration invariants.
    pub fn validate(&self) -> Result<(), AiError> {
        let bad = |detail: String| AiError::invalid("segment.config", detail);
        for (label, name) in [
            ("encoder_model_id", &self.encoder_model_id),
            ("decoder_model_id", &self.decoder_model_id),
            ("image_input_name", &self.image_input_name),
            ("embedding_input_name", &self.embedding_input_name),
            ("embedding_output_name", &self.embedding_output_name),
            ("point_coords_input_name", &self.point_coords_input_name),
            ("point_labels_input_name", &self.point_labels_input_name),
            ("masks_output_name", &self.masks_output_name),
        ] {
            if name.trim().is_empty() {
                return Err(bad(format!("{label} must not be empty")));
            }
        }
        if let Some(name) = &self.iou_output_name {
            if name.trim().is_empty() {
                return Err(bad("iou_output_name must not be an empty name".into()));
            }
        }
        if self.encoder_input_size == 0 || self.encoder_input_size > MAX_MODEL_INPUT_DIM {
            return Err(bad(format!(
                "encoder_input_size {} out of range 1..={MAX_MODEL_INPUT_DIM}",
                self.encoder_input_size
            )));
        }
        self.norm.validate()?;
        if !self.mask_threshold.is_finite() || self.mask_threshold <= 0.0 || self.mask_threshold >= 1.0 {
            return Err(bad(format!(
                "mask_threshold {} must be within (0, 1)",
                self.mask_threshold
            )));
        }
        if self.min_area_px == 0 {
            return Err(bad("min_area_px must be >= 1".into()));
        }
        if self.max_masks_per_prompt == 0 || self.max_masks_per_prompt > 16 {
            return Err(bad("max_masks_per_prompt must be within 1..=16".into()));
        }
        if self.max_prompts == 0 || self.max_prompts > 64 {
            return Err(bad("max_prompts must be within 1..=64".into()));
        }
        Ok(())
    }
}

/// A point prompt in source-image pixel coordinates.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct PointPrompt {
    /// X coordinate in source pixels (`0..=source_width`).
    pub x: f32,
    /// Y coordinate in source pixels (`0..=source_height`).
    pub y: f32,
    /// `true` = foreground (include) point, `false` = background (exclude) point.
    pub foreground: bool,
}

impl PointPrompt {
    /// Foreground ("segment this") point prompt.
    pub fn foreground(x: f32, y: f32) -> Self {
        Self { x, y, foreground: true }
    }

    /// Background ("exclude this") point prompt.
    pub fn background(x: f32, y: f32) -> Self {
        Self { x, y, foreground: false }
    }
}

/// Encoder result reusable across multiple prompt queries on the same frame.
#[derive(Debug, Clone)]
pub struct ImageEmbedding {
    encoder_outputs: Outputs,
    src_width: u32,
    src_height: u32,
    transform: LetterboxTransform,
}

impl ImageEmbedding {
    /// Source frame width in pixels.
    pub fn src_width(&self) -> u32 {
        self.src_width
    }

    /// Source frame height in pixels.
    pub fn src_height(&self) -> u32 {
        self.src_height
    }

    /// Source→canvas transform used during encoding.
    pub fn transform(&self) -> &LetterboxTransform {
        &self.transform
    }

    /// Raw encoder outputs as returned by the host.
    pub fn encoder_outputs(&self) -> &Outputs {
        &self.encoder_outputs
    }
}

/// Row-major run-length encoding of a binary mask.
///
/// `runs` alternates between `first_value` and `!first_value`, starting with
/// `first_value`; `runs.iter().sum::<u32>() == width * height`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MaskRle {
    /// Mask width in pixels.
    pub width: u32,
    /// Mask height in pixels.
    pub height: u32,
    /// Value of the first run.
    pub first_value: bool,
    /// Run lengths in row-major order.
    pub runs: Vec<u32>,
}

impl MaskRle {
    /// Encodes a row-major `width * height` bit grid.
    pub fn from_bits(bits: &[bool], width: u32, height: u32) -> Result<Self, AiError> {
        let expected = (width as usize)
            .checked_mul(height as usize)
            .filter(|_| width > 0 && height > 0)
            .ok_or_else(|| AiError::invalid("segment.rle", format!("invalid mask dims {width}x{height}")))?;
        if bits.len() != expected {
            return Err(AiError::invalid(
                "segment.rle",
                format!("bit grid length {} does not match {width}x{height}={expected}", bits.len()),
            ));
        }
        let first_value = bits[0];
        let mut runs: Vec<u32> = Vec::new();
        let mut current = first_value;
        let mut len: u32 = 0;
        for &b in bits {
            if b == current {
                len += 1;
            } else {
                runs.push(len);
                current = b;
                len = 1;
            }
        }
        runs.push(len);
        Ok(Self {
            width,
            height,
            first_value,
            runs,
        })
    }

    /// Decodes back into a row-major bit grid of length `width * height`.
    pub fn decode(&self) -> Vec<bool> {
        let total = self.width as usize * self.height as usize;
        let mut out = Vec::with_capacity(total);
        let mut value = self.first_value;
        for &run in &self.runs {
            out.extend(std::iter::repeat(value).take(run as usize));
            value = !value;
        }
        out
    }

    /// Number of foreground pixels represented.
    pub fn foreground_pixels(&self) -> u32 {
        let mut value = self.first_value;
        let mut total = 0u32;
        for &run in &self.runs {
            if value {
                total = total.saturating_add(run);
            }
            value = !value;
        }
        total
    }
}

/// Result of one segmentation query (all coordinates in source pixels).
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SegmentationResult {
    /// Source frame width.
    pub source_width: u32,
    /// Source frame height.
    pub source_height: u32,
    /// Number of point prompts in the query.
    pub prompt_count: usize,
    /// Number of multimask candidates returned by the decoder.
    pub masks_considered: usize,
    /// Index of the selected candidate mask.
    pub mask_index: usize,
    /// Confidence score in `[0, 1]` (predicted IoU, or mean mask probability).
    pub score: f32,
    /// Foreground area of the selected component in source pixels.
    pub area_px: u32,
    /// Bounding box of the selected component in source pixels.
    pub box_px: PixelRect,
    /// Total number of 4-connected foreground components in the thresholded mask.
    pub components: u32,
    /// Simplified outer-boundary polygon of the selected component (source pixels).
    pub polygon: Vec<[f32; 2]>,
    /// Row-major RLE of the selected component at source resolution.
    pub mask_rle: MaskRle,
}

/// MobileSAM segmentation pipeline. See the module docs for the contract.
#[derive(Debug, Clone)]
pub struct SegmentationPipeline {
    config: SegmentationConfig,
}

impl SegmentationPipeline {
    /// Creates a pipeline after validating `config`.
    pub fn new(config: SegmentationConfig) -> Result<Self, AiError> {
        config.validate()?;
        Ok(Self { config })
    }

    /// The validated configuration.
    pub fn config(&self) -> &SegmentationConfig {
        &self.config
    }

    /// Runs the image encoder once for `frame`.
    pub fn encode(&self, host: &dyn ModelHost, frame: &FrameView<'_>) -> Result<ImageEmbedding, AiError> {
        let cfg = &self.config;
        let s = cfg.encoder_input_size;
        let (tensor, transform) = preprocess_nchw(frame, s, s, cfg.fit, &cfg.norm)?;
        let inputs = Inputs::new().with(cfg.image_input_name.clone(), tensor);
        let outputs = host.run(&cfg.encoder_model_id, inputs)?;
        let (_, embedding) = outputs.require_f32(&cfg.encoder_model_id, &cfg.embedding_output_name)?;
        for (i, v) in embedding.iter().enumerate() {
            if !v.is_finite() {
                return Err(AiError::non_finite(
                    "segment.encode",
                    format!("{}[{i}] is {v}", cfg.embedding_output_name),
                ));
            }
        }
        Ok(ImageEmbedding {
            encoder_outputs: outputs,
            src_width: frame.width(),
            src_height: frame.height(),
            transform,
        })
    }

    /// Convenience: encode `frame` and decode one prompt query immediately.
    pub fn segment(
        &self,
        host: &dyn ModelHost,
        frame: &FrameView<'_>,
        prompts: &[PointPrompt],
    ) -> Result<SegmentationResult, AiError> {
        let embedding = self.encode(host, frame)?;
        self.decode(host, &embedding, prompts)
    }

    /// Runs the prompt decoder against a previously computed [`ImageEmbedding`].
    pub fn decode(
        &self,
        host: &dyn ModelHost,
        embedding: &ImageEmbedding,
        prompts: &[PointPrompt],
    ) -> Result<SegmentationResult, AiError> {
        let cfg = &self.config;
        let model_id = cfg.decoder_model_id.as_str();

        // --- prompt validation ------------------------------------------------
        if prompts.is_empty() {
            return Err(AiError::invalid(
                "segment.prompts",
                "at least one point prompt is required",
            ));
        }
        if prompts.len() > cfg.max_prompts {
            return Err(AiError::TooManyPrompts {
                max: cfg.max_prompts,
                got: prompts.len(),
            });
        }
        let sw = embedding.src_width;
        let sh = embedding.src_height;
        let canvas = cfg.encoder_input_size as f32;
        let mut coords: Vec<f32> = Vec::with_capacity(prompts.len() * 2);
        let mut labels: Vec<f32> = Vec::with_capacity(prompts.len());
        for (index, p) in prompts.iter().enumerate() {
            if !p.x.is_finite() || !p.y.is_finite() {
                return Err(AiError::non_finite(
                    "segment.prompts",
                    format!("prompt #{index} is not finite ({}, {})", p.x, p.y),
                ));
            }
            if p.x < 0.0 || p.y < 0.0 || p.x > sw as f32 || p.y > sh as f32 {
                return Err(AiError::PromptOutOfBounds {
                    index,
                    x: p.x,
                    y: p.y,
                });
            }
            let (mx, my) = embedding.transform.forward(p.x, p.y);
            coords.push(mx.clamp(0.0, canvas));
            coords.push(my.clamp(0.0, canvas));
            labels.push(if p.foreground { 1.0 } else { 0.0 });
        }

        // --- decoder invocation ------------------------------------------------
        let embedding_tensor = embedding
            .encoder_outputs
            .require(&cfg.encoder_model_id, &cfg.embedding_output_name)?
            .clone();
        let inputs = Inputs::new()
            .with(cfg.embedding_input_name.clone(), embedding_tensor)
            .with(
                cfg.point_coords_input_name.clone(),
                Tensor::f32(vec![1, prompts.len(), 2], coords)?,
            )
            .with(
                cfg.point_labels_input_name.clone(),
                Tensor::f32(vec![1, prompts.len()], labels)?,
            );
        let outputs = host.run(model_id, inputs)?;

        // --- mask tensor validation -------------------------------------------
        let (mask_shape, mask_data) = outputs.require_f32(model_id, &cfg.masks_output_name)?;
        if mask_shape.len() != 4 {
            return Err(AiError::ShapeMismatch {
                tensor: cfg.masks_output_name.clone(),
                expected: "[1, K, MH, MW] f32".to_string(),
                got: mask_shape.to_vec(),
            });
        }
        let (batch, k, mh, mw) = (mask_shape[0], mask_shape[1], mask_shape[2], mask_shape[3]);
        if batch != 1 {
            return Err(AiError::ShapeMismatch {
                tensor: cfg.masks_output_name.clone(),
                expected: "[1, K, MH, MW] f32 (batch size 1)".to_string(),
                got: mask_shape.to_vec(),
            });
        }
        if k == 0 || mh == 0 || mw == 0 || k > cfg.max_masks_per_prompt {
            return Err(AiError::ShapeMismatch {
                tensor: cfg.masks_output_name.clone(),
                expected: format!(
                    "[1, K, MH, MW] f32 with 1 <= K <= {}, MH >= 1, MW >= 1",
                    cfg.max_masks_per_prompt
                ),
                got: mask_shape.to_vec(),
            });
        }
        for (i, v) in mask_data.iter().enumerate() {
            if !v.is_finite() {
                return Err(AiError::non_finite(
                    "segment.postprocess",
                    format!("{} element {i} is {v}", cfg.masks_output_name),
                ));
            }
        }

        // --- optional IoU prediction validation --------------------------------
        let mut iou_scores: Option<Vec<f32>> = None;
        if let Some(name) = &cfg.iou_output_name {
            let (iou_shape, iou_data) = outputs.require_f32(model_id, name)?;
            if iou_data.len() < k {
                return Err(AiError::ShapeMismatch {
                    tensor: name.clone(),
                    expected: format!("at least {k} f32 elements"),
                    got: iou_shape.to_vec(),
                });
            }
            let mut scores = Vec::with_capacity(k);
            for (i, &logit) in iou_data.iter().take(k).enumerate() {
                if !logit.is_finite() {
                    return Err(AiError::non_finite(
                        "segment.postprocess",
                        format!("{name}[{i}] is {logit}"),
                    ));
                }
                scores.push(sigmoid(logit));
            }
            iou_scores = Some(scores);
        }

        // --- binarize candidates at decoder resolution -------------------------
        // sigmoid(logit) >= t  <=>  logit >= ln(t / (1 - t)).
        let logit_threshold = (cfg.mask_threshold / (1.0 - cfg.mask_threshold)).ln();
        let plane = mh * mw;
        let mut areas = vec![0u32; k];
        for (m, area) in areas.iter_mut().enumerate() {
            let base = m * plane;
            let mut count = 0u32;
            for &logit in &mask_data[base..base + plane] {
                if logit >= logit_threshold {
                    count += 1;
                }
            }
            *area = count;
        }
        let eligible: Vec<usize> = (0..k)
            .filter(|&m| areas[m] >= cfg.min_area_px)
            .collect();
        if eligible.is_empty() {
            return Err(AiError::EmptyMask {
                detail: format!(
                    "none of the {k} candidate masks reached min_area_px={} (areas {:?})",
                    cfg.min_area_px, areas
                ),
            });
        }
        let mask_index = match &iou_scores {
            Some(scores) => *eligible
                .iter()
                .max_by(|&&a, &&b| scores[a].total_cmp(&scores[b]).then_with(|| b.cmp(&a)))
                .expect("eligible is non-empty"),
            None => *eligible
                .iter()
                .max_by(|&&a, &&b| areas[a].cmp(&areas[b]).then_with(|| b.cmp(&a)))
                .expect("eligible is non-empty"),
        };
        let score = match &iou_scores {
            Some(scores) => scores[mask_index],
            None => {
                let base = mask_index * plane;
                let sum: f64 = mask_data[base..base + plane]
                    .iter()
                    .map(|&l| sigmoid(l) as f64)
                    .sum();
                (sum / plane as f64) as f32
            }
        };
        if !score.is_finite() {
            return Err(AiError::non_finite("segment.postprocess", "score is not finite"));
        }
        let score = score.clamp(0.0, 1.0);

        // --- map the selected mask onto the source pixel grid -------------------
        let (sw_us, sh_us) = (sw as usize, sh as usize);
        let mut grid = vec![false; sw_us * sh_us];
        let chosen_base = mask_index * plane;
        let mh_f = mh as f32;
        let mw_f = mw as f32;
        for sy in 0..sh_us {
            for sx in 0..sw_us {
                let (mx, my) = embedding.transform.forward(sx as f32 + 0.5, sy as f32 + 0.5);
                if !embedding.transform.is_inside_content(mx, my) {
                    continue;
                }
                let col = (((mx / canvas) * mw_f).floor() as i64).clamp(0, mw as i64 - 1) as usize;
                let row = (((my / canvas) * mh_f).floor() as i64).clamp(0, mh as i64 - 1) as usize;
                if mask_data[chosen_base + row * mw + col] >= logit_threshold {
                    grid[sy * sw_us + sx] = true;
                }
            }
        }

        // --- connected components --------------------------------------------
        let comps = label_components(&grid, sw_us, sh_us);
        let total_fg: u32 = comps.areas.iter().sum();
        if comps.count == 0 || total_fg == 0 {
            return Err(AiError::EmptyMask {
                detail: format!(
                    "candidate mask #{mask_index} ({score:.3}) has no foreground pixels inside the source image after coordinate mapping"
                ),
            });
        }

        // Pick the component under the first foreground prompt, else the largest.
        let mut target: Option<u32> = None;
        if let Some(p) = prompts.iter().find(|p| p.foreground) {
            let px = (p.x.floor() as i64).clamp(0, sw as i64 - 1) as usize;
            let py = (p.y.floor() as i64).clamp(0, sh as i64 - 1) as usize;
            let label = comps.labels[py * sw_us + px];
            if label != 0 {
                target = Some(label);
            }
        }
        let target = target.unwrap_or_else(|| {
            let mut best = 1u32;
            for label in 2..=comps.count {
                if comps.areas[(label - 1) as usize] > comps.areas[(best - 1) as usize] {
                    best = label;
                }
            }
            best
        });

        let mut bits = vec![false; sw_us * sh_us];
        for (i, &l) in comps.labels.iter().enumerate() {
            if l == target {
                bits[i] = true;
            }
        }
        let area_px = comps.areas[(target - 1) as usize];
        let (min_x, min_y, max_x, max_y) = comps.boxes[(target - 1) as usize];
        let box_px = PixelRect {
            x: min_x as f32,
            y: min_y as f32,
            width: (max_x - min_x + 1) as f32,
            height: (max_y - min_y + 1) as f32,
        };
        let mask_rle = MaskRle::from_bits(&bits, sw, sh)?;
        let polygon = trace_outline(&bits, sw_us, sh_us).unwrap_or_else(|| {
            vec![
                [box_px.x, box_px.y],
                [box_px.right(), box_px.y],
                [box_px.right(), box_px.bottom()],
                [box_px.x, box_px.bottom()],
            ]
        });

        Ok(SegmentationResult {
            source_width: sw,
            source_height: sh,
            prompt_count: prompts.len(),
            masks_considered: k,
            mask_index,
            score,
            area_px,
            box_px,
            components: comps.count,
            polygon,
            mask_rle,
        })
    }
}

#[inline]
fn sigmoid(x: f32) -> f32 {
    1.0 / (1.0 + (-x).exp())
}

struct Components {
    count: u32,
    labels: Vec<u32>,
    areas: Vec<u32>,
    boxes: Vec<(usize, usize, usize, usize)>,
}

/// 4-connected component labeling (deterministic scan order, 1-based labels).
fn label_components(grid: &[bool], w: usize, h: usize) -> Components {
    let mut labels = vec![0u32; grid.len()];
    let mut areas: Vec<u32> = Vec::new();
    let mut boxes: Vec<(usize, usize, usize, usize)> = Vec::new();
    let mut stack: Vec<usize> = Vec::new();
    let mut count = 0u32;
    for start in 0..grid.len() {
        if !grid[start] || labels[start] != 0 {
            continue;
        }
        count += 1;
        labels[start] = count;
        stack.push(start);
        let mut area = 0u32;
        let mut min_x = usize::MAX;
        let mut min_y = usize::MAX;
        let mut max_x = 0usize;
        let mut max_y = 0usize;
        while let Some(idx) = stack.pop() {
            area += 1;
            let x = idx % w;
            let y = idx / w;
            min_x = min_x.min(x);
            max_x = max_x.max(x);
            min_y = min_y.min(y);
            max_y = max_y.max(y);
            if x > 0 {
                let n = idx - 1;
                if grid[n] && labels[n] == 0 {
                    labels[n] = count;
                    stack.push(n);
                }
            }
            if x + 1 < w {
                let n = idx + 1;
                if grid[n] && labels[n] == 0 {
                    labels[n] = count;
                    stack.push(n);
                }
            }
            if y > 0 {
                let n = idx - w;
                if grid[n] && labels[n] == 0 {
                    labels[n] = count;
                    stack.push(n);
                }
            }
            if y + 1 < h {
                let n = idx + w;
                if grid[n] && labels[n] == 0 {
                    labels[n] = count;
                    stack.push(n);
                }
            }
        }
        areas.push(area);
        boxes.push((min_x, min_y, max_x, max_y));
    }
    Components {
        count,
        labels,
        areas,
        boxes,
    }
}

/// Traces the outer boundary of a single 4-connected component by chaining the
/// directed cell edges that separate filled cells from empty ones, and returns
/// the largest loop with collinear vertices removed (grid-line coordinates in
/// source pixels). Holes are smaller loops and are ignored.
fn trace_outline(bits: &[bool], w: usize, h: usize) -> Option<Vec<[f32; 2]>> {
    use std::collections::HashMap;
    let filled = |x: i32, y: i32| -> bool {
        x >= 0 && y >= 0 && (x as usize) < w && (y as usize) < h && bits[y as usize * w + x as usize]
    };
    let mut adj: HashMap<(i32, i32), Vec<(i32, i32)>> = HashMap::new();
    let mut add = |from: (i32, i32), to: (i32, i32)| {
        adj.entry(from).or_default().push(to);
    };
    for y in 0..h {
        for x in 0..w {
            if !bits[y * w + x] {
                continue;
            }
            let (xi, yi) = (x as i32, y as i32);
            if !filled(xi, yi - 1) {
                add((xi, yi), (xi + 1, yi));
            }
            if !filled(xi + 1, yi) {
                add((xi + 1, yi), (xi + 1, yi + 1));
            }
            if !filled(xi, yi + 1) {
                add((xi + 1, yi + 1), (xi, yi + 1));
            }
            if !filled(xi - 1, yi) {
                add((xi, yi + 1), (xi, yi));
            }
        }
    }

    let mut starts: Vec<(i32, i32)> = adj.keys().copied().collect();
    starts.sort_unstable();
    let mut best: Option<(f64, Vec<[f32; 2]>)> = None;
    for start in starts {
        loop {
            let has_edge = adj.get(&start).map(|v| !v.is_empty()).unwrap_or(false);
            if !has_edge {
                break;
            }
            let mut path: Vec<(i32, i32)> = Vec::new();
            let mut cur = start;
            loop {
                let Some(list) = adj.get_mut(&cur) else { break };
                let Some(next) = list.pop() else { break };
                path.push(cur);
                cur = next;
                if cur == start {
                    break;
                }
            }
            if cur != start || path.len() < 4 {
                continue;
            }
            let mut area2 = 0.0f64;
            for i in 0..path.len() {
                let a = path[i];
                let b = path[(i + 1) % path.len()];
                area2 += a.0 as f64 * b.1 as f64 - b.0 as f64 * a.1 as f64;
            }
            let abs_area = area2.abs();
            if best.as_ref().map(|(ba, _)| abs_area > *ba).unwrap_or(true) {
                best = Some((abs_area, simplify_loop(&path)));
            }
        }
    }
    best.map(|(_, pts)| pts)
}

fn simplify_loop(path: &[(i32, i32)]) -> Vec<[f32; 2]> {
    let n = path.len();
    let mut out = Vec::with_capacity(n);
    for i in 0..n {
        let prev = path[(i + n - 1) % n];
        let cur = path[i];
        let next = path[(i + 1) % n];
        let ax = (cur.0 - prev.0) as i64;
        let ay = (cur.1 - prev.1) as i64;
        let bx = (next.0 - cur.0) as i64;
        let by = (next.1 - cur.1) as i64;
        let cross = ax * by - ay * bx;
        let dot = ax * bx + ay * by;
        if cross == 0 && dot > 0 {
            continue; // collinear, same direction → interior point
        }
        out.push([cur.0 as f32, cur.1 as f32]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::frame::PixelFormat;
    use crate::ai::host::{outputs_from_f32, FakeModelHost};

    const S: usize = 8;

    fn tiny_cfg() -> SegmentationConfig {
        let mut cfg = SegmentationConfig::mobilesam();
        cfg.encoder_input_size = S as u32;
        cfg.norm = ChannelNorm::UNIT;
        cfg
    }

    fn rgb_frame(w: u32, h: u32, rgb: [u8; 3]) -> Vec<u8> {
        rgb.iter().copied().cycle().take((w * h * 3) as usize).collect()
    }

    fn embedding_outputs(fill: f32) -> Outputs {
        outputs_from_f32(vec![("image_embeddings", vec![1, 2, 2, 2], vec![fill; 8])])
    }

    /// Builds decoder outputs for a `[1, k, 8, 8]` mask tensor.
    fn decoder_outputs(masks: &[Vec<f32>], iou: Option<&[f32]>) -> Outputs {
        let k = masks.len();
        let mut data = Vec::with_capacity(k * 64);
        for m in masks {
            assert_eq!(m.len(), 64);
            data.extend_from_slice(m);
        }
        let mut out = outputs_from_f32(vec![("masks", vec![1, k, 8, 8], data)]);
        if let Some(iou) = iou {
            out.push("iou_predictions", Tensor::f32(vec![1, iou.len()], iou.to_vec()).unwrap());
        }
        out
    }

    fn bg_grid() -> Vec<f32> {
        vec![-4.0f32; 64]
    }

    fn set_rect(grid: &mut [f32], x0: usize, y0: usize, x1: usize, y1: usize, value: f32) {
        for y in y0..y1 {
            for x in x0..x1 {
                grid[y * 8 + x] = value;
            }
        }
    }

    fn frame8() -> Vec<u8> {
        rgb_frame(8, 8, [10, 20, 30])
    }

    fn close(a: f32, b: f32, eps: f32) -> bool {
        (a - b).abs() <= eps
    }

    fn sigmoid_ref(x: f32) -> f32 {
        1.0 / (1.0 + (-x).exp())
    }

    #[test]
    fn config_validation_rejects_bad_values() {
        assert!(SegmentationConfig::mobilesam().validate().is_ok());
        assert!(tiny_cfg().validate().is_ok());

        let mut cfg = tiny_cfg();
        cfg.encoder_input_size = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.encoder_model_id = String::new();
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.masks_output_name = " ".into();
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.iou_output_name = Some(String::new());
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.mask_threshold = 0.0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.mask_threshold = 1.0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.mask_threshold = f32::NAN;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.min_area_px = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.max_masks_per_prompt = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.max_prompts = 0;
        assert!(cfg.validate().is_err());
        let mut cfg = tiny_cfg();
        cfg.norm = ChannelNorm { mean: [0.0; 3], std: [1.0, 0.0, 1.0] };
        assert!(cfg.validate().is_err());
        assert!(SegmentationPipeline::new(cfg).is_err());
    }

    #[test]
    fn single_point_mask_yields_box_area_rle_polygon_and_score() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.25));
        let mut mask = bg_grid();
        set_rect(&mut mask, 1, 2, 5, 4, 4.0); // x in 1..5, y in 2..4 → 8 px
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[mask], Some(&[2.0])));

        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let result = pipe
            .segment(&host, &frame, &[PointPrompt::foreground(2.5, 2.5)])
            .unwrap();

        assert_eq!((result.source_width, result.source_height), (8, 8));
        assert_eq!(result.prompt_count, 1);
        assert_eq!(result.masks_considered, 1);
        assert_eq!(result.mask_index, 0);
        assert_eq!(result.area_px, 8);
        assert_eq!(result.components, 1);
        assert!(close(result.score, sigmoid_ref(2.0), 1e-5));
        assert_eq!(result.box_px, PixelRect { x: 1.0, y: 2.0, width: 4.0, height: 2.0 });
        assert_eq!(result.mask_rle.foreground_pixels(), 8);
        let decoded = result.mask_rle.decode();
        assert_eq!(decoded.len(), 64);
        for y in 0..8 {
            for x in 0..8 {
                let inside = (1..5).contains(&x) && (2..4).contains(&y);
                assert_eq!(decoded[y * 8 + x], inside, "pixel ({x},{y})");
            }
        }

        // Polygon: simplified rectangle outline (4 corners).
        assert_eq!(result.polygon.len(), 4);
        let xs: Vec<f32> = result.polygon.iter().map(|p| p[0]).collect();
        let ys: Vec<f32> = result.polygon.iter().map(|p| p[1]).collect();
        let min_x = xs.iter().cloned().fold(f32::INFINITY, f32::min);
        let max_x = xs.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
        let min_y = ys.iter().cloned().fold(f32::INFINITY, f32::min);
        let max_y = ys.iter().cloned().fold(f32::NEG_INFINITY, f32::max);
        assert_eq!((min_x, max_x, min_y, max_y), (1.0, 5.0, 2.0, 4.0));
        for p in &result.polygon {
            assert!(p[0] == 1.0 || p[0] == 5.0);
            assert!(p[1] == 2.0 || p[1] == 4.0);
        }

        // Host contract: encoder then decoder with mapped prompt coordinates.
        let calls = host.calls();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].model_id, MODEL_SEGMENT_ENCODER);
        let image = calls[0].inputs.get("image").unwrap();
        assert_eq!(image.shape(), &[1, 3, 8, 8]);
        let img = image.as_f32().unwrap();
        // 8x8 source → 8x8 canvas: identity; UNIT norm: R=10/255, G=20/255, B=30/255.
        assert!(close(img[0], 10.0 / 255.0, 1e-6));
        assert!(close(img[64], 20.0 / 255.0, 1e-6));
        assert!(close(img[128], 30.0 / 255.0, 1e-6));

        assert_eq!(calls[1].model_id, MODEL_SEGMENT_DECODER);
        let emb = calls[1].inputs.get("image_embeddings").unwrap();
        assert_eq!(emb.shape(), &[1, 2, 2, 2]);
        assert!(emb.as_f32().unwrap().iter().all(|&v| v == 0.25));
        let pc = calls[1].inputs.get("point_coords").unwrap();
        assert_eq!(pc.shape(), &[1, 1, 2]);
        assert_eq!(pc.as_f32().unwrap(), &[2.5, 2.5]);
        let pl = calls[1].inputs.get("point_labels").unwrap();
        assert_eq!(pl.shape(), &[1, 1]);
        assert_eq!(pl.as_f32().unwrap(), &[1.0]);

        // JSON shape sanity.
        let json = serde_json::to_value(&result).unwrap();
        assert_eq!(json["area_px"], 8);
        assert_eq!(json["box_px"]["width"], 4.0);
        assert_eq!(json["mask_rle"]["width"], 8);
        assert_eq!(json["polygon"].as_array().unwrap().len(), 4);
    }

    #[test]
    fn single_pixel_mask_degenerates_gracefully() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.0));
        let mut mask = bg_grid();
        mask[3 * 8 + 2] = 1.0; // pixel (2,3)
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[mask], Some(&[0.0])));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let r = pipe.segment(&host, &frame, &[PointPrompt::foreground(2.0, 3.0)]).unwrap();
        assert_eq!(r.area_px, 1);
        assert_eq!(r.box_px, PixelRect { x: 2.0, y: 3.0, width: 1.0, height: 1.0 });
        assert_eq!(r.polygon.len(), 4);
        assert!(close(r.score, 0.5, 1e-6));
        let corners: Vec<(f32, f32)> = r.polygon.iter().map(|p| (p[0], p[1])).collect();
        for c in [(2.0, 3.0), (3.0, 3.0), (3.0, 4.0), (2.0, 4.0)] {
            assert!(corners.contains(&c), "missing corner {c:?} in {corners:?}");
        }
    }

    #[test]
    fn multimask_selection_prefers_iou_then_lowest_index_on_ties() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();

        let mut empty = bg_grid();
        empty[0] = -2.0; // still below threshold
        let mut small = bg_grid();
        set_rect(&mut small, 0, 0, 2, 2, 2.0); // 4 px
        let mut big = bg_grid();
        set_rect(&mut big, 4, 4, 7, 6, 2.0); // 6 px

        // Mask 0 is ineligible (empty), masks 1 and 2 tie on IoU -> lower index wins.
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[empty.clone(), small.clone(), big.clone()], Some(&[0.99, 0.5, 0.5])));
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(0.5, 0.5)]).unwrap();
        assert_eq!(r.masks_considered, 3);
        assert_eq!(r.mask_index, 1);
        assert_eq!(r.area_px, 4);
        assert_eq!(r.box_px, PixelRect { x: 0.0, y: 0.0, width: 2.0, height: 2.0 });
        assert!(close(r.score, sigmoid_ref(0.5), 1e-5));

        // Highest predicted IoU wins even if the mask is smaller.
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[empty.clone(), small.clone(), big.clone()], Some(&[-1.0, 0.2, 3.0])));
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(4.5, 4.5)]).unwrap();
        assert_eq!(r.mask_index, 2);
        assert_eq!(r.area_px, 6);
        assert_eq!(r.box_px, PixelRect { x: 4.0, y: 4.0, width: 3.0, height: 2.0 });
        assert!(close(r.score, sigmoid_ref(3.0), 1e-5));

        // Multiple prompts are forwarded in one decoder call with labels.
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[small.clone()], Some(&[1.0])));
        let r = pipe
            .decode(
                &host,
                &emb,
                &[
                    PointPrompt::foreground(1.0, 1.0),
                    PointPrompt::background(6.0, 6.0),
                    PointPrompt::foreground(0.5, 0.5),
                ],
            )
            .unwrap();
        assert_eq!(r.prompt_count, 3);
        let last = host.calls().pop().unwrap();
        assert_eq!(last.inputs.get("point_coords").unwrap().shape(), &[1, 3, 2]);
        assert_eq!(
            last.inputs.get("point_coords").unwrap().as_f32().unwrap(),
            &[1.0, 1.0, 6.0, 6.0, 0.5, 0.5]
        );
        assert_eq!(last.inputs.get("point_labels").unwrap().as_f32().unwrap(), &[1.0, 0.0, 1.0]);
    }

    #[test]
    fn without_iou_output_largest_mask_wins_with_mean_probability_score() {
        let mut cfg = tiny_cfg();
        cfg.iou_output_name = None;
        let pipe = SegmentationPipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();

        let mut small = bg_grid();
        set_rect(&mut small, 0, 0, 2, 2, 4.0); // 4 px
        let mut large = bg_grid();
        set_rect(&mut large, 2, 2, 6, 4, 4.0); // 8 px
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[small.clone(), large.clone()], None));
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(3.0, 2.0)]).unwrap();
        assert_eq!(r.mask_index, 1);
        assert_eq!(r.area_px, 8);
        let expected = (8.0 * sigmoid_ref(4.0) + 56.0 * sigmoid_ref(-4.0)) / 64.0;
        assert!(close(r.score, expected, 1e-5));

        // Equal areas → lowest index wins.
        let mut other = bg_grid();
        set_rect(&mut other, 5, 5, 7, 7, 4.0); // also 4 px
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[small.clone(), other], None));
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(0.5, 0.5)]).unwrap();
        assert_eq!(r.mask_index, 0);
        assert_eq!(r.box_px, PixelRect { x: 0.0, y: 0.0, width: 2.0, height: 2.0 });
    }

    #[test]
    fn empty_masks_fail_closed() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();

        // All candidates empty.
        let empty = bg_grid();
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[empty.clone(), empty.clone()], Some(&[1.0, 1.0])));
        let err = pipe.decode(&host, &emb, &[PointPrompt::foreground(1.0, 1.0)]).unwrap_err();
        assert!(matches!(err, AiError::EmptyMask { .. }));
        assert_eq!(err.code(), "empty_mask");

        // Mask 0 is a single pixel but min_area_px = 2; mask 1 has none → empty.
        let mut cfg = tiny_cfg();
        cfg.min_area_px = 2;
        let pipe = SegmentationPipeline::new(cfg.clone()).unwrap();
        let mut one = bg_grid();
        one[0] = 2.0;
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[one.clone(), empty.clone()], Some(&[1.0, 0.1])));
        assert!(matches!(
            pipe.decode(&host, &emb, &[PointPrompt::foreground(0.0, 0.0)]),
            Err(AiError::EmptyMask { .. })
        ));

        // With min_area_px = 2 the 1-pixel mask is skipped in favour of a valid one.
        let mut four = bg_grid();
        set_rect(&mut four, 4, 4, 6, 6, 2.0);
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[one, four], Some(&[1.0, 0.1])));
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(4.5, 4.5)]).unwrap();
        assert_eq!(r.mask_index, 1);
        assert_eq!(r.area_px, 4);
        let _ = cfg;
    }

    #[test]
    fn prompt_validation_fails_closed() {
        let mut cfg = tiny_cfg();
        cfg.max_prompts = 2;
        let pipe = SegmentationPipeline::new(cfg).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();
        let calls_before = host.call_count(MODEL_SEGMENT_DECODER);

        // Empty prompt set.
        let err = pipe.decode(&host, &emb, &[]).unwrap_err();
        assert!(matches!(err, AiError::InvalidInput { .. }));

        // Too many prompts.
        let err = pipe
            .decode(
                &host,
                &emb,
                &[
                    PointPrompt::foreground(1.0, 1.0),
                    PointPrompt::foreground(2.0, 2.0),
                    PointPrompt::foreground(3.0, 3.0),
                ],
            )
            .unwrap_err();
        assert_eq!(err, AiError::TooManyPrompts { max: 2, got: 3 });

        // Non-finite coordinates.
        for p in [PointPrompt::foreground(f32::NAN, 1.0), PointPrompt::foreground(1.0, f32::INFINITY)] {
            assert!(matches!(
                pipe.decode(&host, &emb, &[p]),
                Err(AiError::NonFiniteValue { .. })
            ));
        }

        // Out-of-bounds prompts are rejected, not clamped.
        for p in [
            PointPrompt::foreground(-0.5, 1.0),
            PointPrompt::foreground(1.0, -0.1),
            PointPrompt::foreground(8.01, 1.0),
            PointPrompt::foreground(1.0, 9.0),
        ] {
            let err = pipe.decode(&host, &emb, &[p]).unwrap_err();
            assert!(matches!(err, AiError::PromptOutOfBounds { .. }), "prompt {p:?}");
        }
        // None of the invalid prompts reached the decoder.
        assert_eq!(host.call_count(MODEL_SEGMENT_DECODER), calls_before);
    }

    #[test]
    fn malformed_decoder_outputs_fail_closed() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();
        let prompts = [PointPrompt::foreground(2.0, 2.0)];
        let good_mask = bg_grid();

        // Missing masks output.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![("iou_predictions", vec![1, 1], vec![0.0])]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::MissingOutput { .. })));

        // Wrong rank.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![("masks", vec![1, 64], vec![0.0; 64])]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::ShapeMismatch { .. })));

        // Batch size 2.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![2, 1, 8, 8], vec![0.0; 128]),
            ("iou_predictions", vec![2, 1], vec![0.0, 0.0]),
        ]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::ShapeMismatch { .. })));

        // K = 0.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![1, 0, 8, 8], vec![]),
            ("iou_predictions", vec![1, 0], vec![]),
        ]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::ShapeMismatch { .. })));

        // K = 4 exceeds max_masks_per_prompt (3).
        let mut four = Vec::new();
        for _ in 0..4 {
            four.extend_from_slice(&good_mask);
        }
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![1, 4, 8, 8], four),
            ("iou_predictions", vec![1, 4], vec![0.0; 4]),
        ]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::ShapeMismatch { .. })));

        // NaN mask logit.
        let mut nan_mask = bg_grid();
        nan_mask[10] = f32::NAN;
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[nan_mask], Some(&[0.0])));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::NonFiniteValue { .. })));

        // Infinite IoU logit.
        host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[good_mask.clone()], Some(&[f32::NEG_INFINITY])));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::NonFiniteValue { .. })));

        // IoU tensor too short.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![1, 2, 8, 8], {
                let mut v = good_mask.clone();
                v.extend_from_slice(&good_mask);
                v
            }),
            ("iou_predictions", vec![1, 1], vec![0.0]),
        ]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::ShapeMismatch { .. })));

        // Missing IoU output when configured.
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![("masks", vec![1, 1, 8, 8], good_mask)]));
        assert!(matches!(pipe.decode(&host, &emb, &prompts), Err(AiError::MissingOutput { .. })));

        // Encoder missing embedding output.
        host.push_outputs(MODEL_SEGMENT_ENCODER, outputs_from_f32(vec![("other", vec![1], vec![0.0])]));
        assert!(matches!(pipe.encode(&host, &frame), Err(AiError::MissingOutput { .. })));

        // Encoder embedding with NaN.
        let mut nan_emb = vec![0.1f32; 8];
        nan_emb[3] = f32::NAN;
        host.push_outputs(MODEL_SEGMENT_ENCODER, outputs_from_f32(vec![("image_embeddings", vec![1, 2, 2, 2], nan_emb)]));
        assert!(matches!(pipe.encode(&host, &frame), Err(AiError::NonFiniteValue { .. })));
    }

    #[test]
    fn two_components_prompt_selects_its_own_component() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        let data = frame8();
        let frame = FrameView::new(8, 8, PixelFormat::Rgb8, &data).unwrap();
        let emb = pipe.encode(&host, &frame).unwrap();

        // Component A: 2x2 at (0,0) = 4 px. Component B: 3x2 at (5,5) = 6 px.
        let mut mask = bg_grid();
        set_rect(&mut mask, 0, 0, 2, 2, 3.0);
        set_rect(&mut mask, 5, 5, 8, 7, 3.0);
        for _ in 0..3 {
            host.push_outputs(MODEL_SEGMENT_DECODER, decoder_outputs(&[mask.clone()], Some(&[1.0])));
        }

        // Prompt inside A selects A even though B is larger.
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(0.5, 0.5)]).unwrap();
        assert_eq!(r.components, 2);
        assert_eq!(r.area_px, 4);
        assert_eq!(r.box_px, PixelRect { x: 0.0, y: 0.0, width: 2.0, height: 2.0 });

        // Prompt inside B selects B.
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(6.5, 6.5)]).unwrap();
        assert_eq!(r.components, 2);
        assert_eq!(r.area_px, 6);
        assert_eq!(r.box_px, PixelRect { x: 5.0, y: 5.0, width: 3.0, height: 2.0 });
        assert_eq!(r.mask_rle.foreground_pixels(), 6);

        // Prompt on background falls back to the largest component (B).
        let r = pipe.decode(&host, &emb, &[PointPrompt::foreground(3.0, 3.0)]).unwrap();
        assert_eq!(r.area_px, 6);
        assert_eq!(r.box_px, PixelRect { x: 5.0, y: 5.0, width: 3.0, height: 2.0 });
    }

    #[test]
    fn letterboxed_frames_map_masks_and_prompts_back_to_source_pixels() {
        // Source 16x8 → canvas 8x8 letterbox: scale 0.5, resized 8x4, pad_top 2.
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        // Decoder 4x4 mask: single foreground cell at (row 1, col 2) → canvas
        // x in [4,6), y in [2,4) → source x in [8,12), y in [0,4) = 16 pixels.
        let mut mask = vec![-4.0f32; 16];
        mask[1 * 4 + 2] = 4.0;
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![1, 1, 4, 4], mask),
            ("iou_predictions", vec![1, 1], vec![1.0]),
        ]));

        let data = rgb_frame(16, 8, [255, 128, 0]);
        let frame = FrameView::new(16, 8, PixelFormat::Rgb8, &data).unwrap();
        let r = pipe.segment(&host, &frame, &[PointPrompt::foreground(9.0, 1.0)]).unwrap();

        assert_eq!((r.source_width, r.source_height), (16, 8));
        assert_eq!(r.area_px, 16);
        assert_eq!(r.box_px, PixelRect { x: 8.0, y: 0.0, width: 4.0, height: 4.0 });
        assert_eq!(r.components, 1);

        let calls = host.calls();
        // Encoder input: NCHW [1,3,8,8], rows 0-1 and 6-7 are padding (black → 0.0 under UNIT norm).
        let image = calls[0].inputs.get("image").unwrap();
        assert_eq!(image.shape(), &[1, 3, 8, 8]);
        let img = image.as_f32().unwrap();
        let plane = 64;
        let r_plane = &img[0..plane];
        assert!(r_plane[0..16].iter().all(|&v| v == 0.0), "top padding rows");
        assert!(r_plane[48..64].iter().all(|&v| v == 0.0), "bottom padding rows");
        assert!(r_plane[16..48].iter().all(|&v| close(v, 1.0, 1e-6)), "content rows R=255");
        let g_plane = &img[plane..2 * plane];
        assert!(g_plane[16..48].iter().all(|&v| close(v, 128.0 / 255.0, 1e-6)));

        // Decoder prompt coordinates are in canvas space: (9,1) → (4.5, 2.5).
        let pc = calls[1].inputs.get("point_coords").unwrap();
        let coords = pc.as_f32().unwrap();
        assert!(close(coords[0], 4.5, 1e-6));
        assert!(close(coords[1], 2.5, 1e-6));

        // Polygon bounds equal the mapped component box.
        let xs: Vec<f32> = r.polygon.iter().map(|p| p[0]).collect();
        let ys: Vec<f32> = r.polygon.iter().map(|p| p[1]).collect();
        assert_eq!(xs.iter().cloned().fold(f32::INFINITY, f32::min), 8.0);
        assert_eq!(xs.iter().cloned().fold(f32::NEG_INFINITY, f32::max), 12.0);
        assert_eq!(ys.iter().cloned().fold(f32::INFINITY, f32::min), 0.0);
        assert_eq!(ys.iter().cloned().fold(f32::NEG_INFINITY, f32::max), 4.0);
        assert_eq!(r.polygon.len(), 4);
    }

    #[test]
    fn mask_entirely_in_padding_fails_closed_after_mapping() {
        let pipe = SegmentationPipeline::new(tiny_cfg()).unwrap();
        let host = FakeModelHost::new();
        host.push_outputs(MODEL_SEGMENT_ENCODER, embedding_outputs(0.1));
        // 4x4 decoder mask, foreground only at cell (0,0) = canvas rows/cols [0,2),
        // which lies entirely inside the top letterbox padding for a 16x8 source.
        let mut mask = vec![-4.0f32; 16];
        mask[0] = 4.0;
        host.push_outputs(MODEL_SEGMENT_DECODER, outputs_from_f32(vec![
            ("masks", vec![1, 1, 4, 4], mask),
            ("iou_predictions", vec![1, 1], vec![0.5]),
        ]));
        let data = rgb_frame(16, 8, [255, 255, 255]);
        let frame = FrameView::new(16, 8, PixelFormat::Rgb8, &data).unwrap();
        let err = pipe.segment(&host, &frame, &[PointPrompt::foreground(9.0, 1.0)]).unwrap_err();
        assert!(matches!(err, AiError::EmptyMask { .. }), "got {err:?}");
    }

    #[test]
    fn mask_rle_roundtrip_and_validation() {
        let bits = vec![false, true, true, false, true, true, true, false, false];
        let rle = MaskRle::from_bits(&bits, 3, 3).unwrap();
        assert!(!rle.first_value);
        assert_eq!(rle.runs, vec![1, 2, 1, 3, 2]);
        assert_eq!(rle.decode(), bits);
        assert_eq!(rle.foreground_pixels(), 5);

        let all_true = vec![true; 4];
        let rle = MaskRle::from_bits(&all_true, 2, 2).unwrap();
        assert!(rle.first_value);
        assert_eq!(rle.runs, vec![4]);
        assert_eq!(rle.decode(), all_true);
        assert_eq!(rle.foreground_pixels(), 4);

        let all_false = vec![false; 4];
        let rle = MaskRle::from_bits(&all_false, 2, 2).unwrap();
        assert!(!rle.first_value);
        assert_eq!(rle.runs, vec![4]);
        assert_eq!(rle.foreground_pixels(), 0);

        // Mismatched length and zero dims are rejected.
        assert!(MaskRle::from_bits(&bits, 2, 2).is_err());
        assert!(MaskRle::from_bits(&[], 0, 0).is_err());
        assert!(MaskRle::from_bits(&[], 4, 0).is_err());
    }

    #[test]
    fn component_labeling_and_outline_with_hole() {
        // 5x5 ring: outer 5x5 filled minus a 1-pixel hole at (2,2).
        let mut bits = vec![true; 25];
        bits[2 * 5 + 2] = false;
        let comps = label_components(&bits, 5, 5);
        assert_eq!(comps.count, 1);
        assert_eq!(comps.areas, vec![24]);
        assert_eq!(comps.boxes, vec![(0, 0, 4, 4)]);
        // Outer outline is the 5x5 square; the hole loop is smaller and ignored.
        let poly = trace_outline(&bits, 5, 5).unwrap();
        assert_eq!(poly.len(), 4);
        let xs: Vec<f32> = poly.iter().map(|p| p[0]).collect();
        let ys: Vec<f32> = poly.iter().map(|p| p[1]).collect();
        assert_eq!((xs.iter().cloned().fold(f32::INFINITY, f32::min), xs.iter().cloned().fold(f32::NEG_INFINITY, f32::max)), (0.0, 5.0));
        assert_eq!((ys.iter().cloned().fold(f32::INFINITY, f32::min), ys.iter().cloned().fold(f32::NEG_INFINITY, f32::max)), (0.0, 5.0));

        // Disconnected cells get distinct labels.
        let mut bits = vec![false; 9];
        bits[0] = true;
        bits[8] = true;
        let comps = label_components(&bits, 3, 3);
        assert_eq!(comps.count, 2);
        assert_eq!(comps.areas, vec![1, 1]);
        assert_eq!(comps.labels, vec![1, 0, 0, 0, 0, 0, 0, 0, 2]);

        // L-shaped component outline keeps the reflex corner.
        let mut bits = vec![false; 9];
        bits[0] = true;
        bits[3] = true;
        bits[6] = true;
        bits[7] = true;
        bits[8] = true;
        let poly = trace_outline(&bits, 3, 3).unwrap();
        assert_eq!(poly.len(), 6);
        // Every outline vertex is on the 3x3 grid boundary.
        for p in &poly {
            assert!((0.0..=3.0).contains(&p[0]) && (0.0..=3.0).contains(&p[1]));
        }
    }
}
