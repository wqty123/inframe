//! Geometry and pixel preprocessing shared by the gaze and segmentation pipelines.
//!
//! Layout contract produced by [`preprocess_nchw`]:
//! - tensor shape `[1, 3, input_height, input_width]` (`NCHW`, row-major),
//! - channel order `R, G, B`,
//! - each channel plane is `input_height * input_width` contiguous `f32`,
//! - pixel values are normalized as `(v / 255 - mean[c]) / std[c]` where `v` is
//!   the 8-bit channel value; letterbox padding pixels are black (`v = 0`) and
//!   therefore also normalized (not zero-filled after normalization).
//!
//! [`LetterboxTransform`] records the exact affine mapping between source pixel
//! coordinates and model-input canvas coordinates so post-processing can map
//! landmarks, masks and prompt points back losslessly.

use super::error::AiError;
use super::frame::FrameView;
use super::tensor::Tensor;

/// Upper bound on a model input dimension.
pub const MAX_MODEL_INPUT_DIM: u32 = 8192;

/// How a source frame is fitted onto the model's square/rectangular input canvas.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FitMode {
    /// Uniform scale to fit inside the canvas, centered, remaining border
    /// filled with black (`RGB = 0,0,0`). Coordinates outside the resized
    /// content are padding.
    Letterbox,
    /// Independent X/Y scaling to fill the canvas exactly (no padding).
    Stretch,
}

impl FitMode {
    /// Computes the source→canvas transform for the given dimensions.
    pub fn transform(
        self,
        src_width: u32,
        src_height: u32,
        dst_width: u32,
        dst_height: u32,
    ) -> Result<LetterboxTransform, AiError> {
        validate_dims(src_width, src_height, dst_width, dst_height)?;
        match self {
            Self::Letterbox => LetterboxTransform::letterbox(src_width, src_height, dst_width, dst_height),
            Self::Stretch => Ok(LetterboxTransform::stretch(src_width, src_height, dst_width, dst_height)),
        }
    }
}

fn validate_dims(sw: u32, sh: u32, dw: u32, dh: u32) -> Result<(), AiError> {
    if sw == 0 || sh == 0 || dw == 0 || dh == 0 || dw > MAX_MODEL_INPUT_DIM || dh > MAX_MODEL_INPUT_DIM {
        return Err(AiError::invalid(
            "transform",
            format!("invalid dimensions source {sw}x{sh} -> canvas {dw}x{dh}"),
        ));
    }
    Ok(())
}

/// Affine mapping between source pixels and the model input canvas.
///
/// `model = source * scale + pad`, `source = (model - pad) / scale`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LetterboxTransform {
    /// Source width in pixels.
    pub src_width: u32,
    /// Source height in pixels.
    pub src_height: u32,
    /// Canvas width in pixels (model input width).
    pub dst_width: u32,
    /// Canvas height in pixels (model input height).
    pub dst_height: u32,
    /// Width of the resized image inside the canvas.
    pub resized_width: u32,
    /// Height of the resized image inside the canvas.
    pub resized_height: u32,
    /// Left padding in canvas pixels.
    pub pad_left: u32,
    /// Top padding in canvas pixels.
    pub pad_top: u32,
    /// Effective horizontal scale (source px → canvas px).
    pub scale_x: f32,
    /// Effective vertical scale (source px → canvas px).
    pub scale_y: f32,
}

impl LetterboxTransform {
    /// Centered uniform letterbox fit.
    pub fn letterbox(src_width: u32, src_height: u32, dst_width: u32, dst_height: u32) -> Result<Self, AiError> {
        validate_dims(src_width, src_height, dst_width, dst_height)?;
        let raw = (dst_width as f64 / src_width as f64).min(dst_height as f64 / src_height as f64);
        let rw = ((src_width as f64 * raw).round() as i64).clamp(1, dst_width as i64) as u32;
        let rh = ((src_height as f64 * raw).round() as i64).clamp(1, dst_height as i64) as u32;
        Ok(Self {
            src_width,
            src_height,
            dst_width,
            dst_height,
            resized_width: rw,
            resized_height: rh,
            pad_left: (dst_width - rw) / 2,
            pad_top: (dst_height - rh) / 2,
            scale_x: rw as f32 / src_width as f32,
            scale_y: rh as f32 / src_height as f32,
        })
    }

    /// Independent-axis stretch fit (no padding).
    pub fn stretch(src_width: u32, src_height: u32, dst_width: u32, dst_height: u32) -> Self {
        Self {
            src_width,
            src_height,
            dst_width,
            dst_height,
            resized_width: dst_width,
            resized_height: dst_height,
            pad_left: 0,
            pad_top: 0,
            scale_x: dst_width as f32 / src_width.max(1) as f32,
            scale_y: dst_height as f32 / src_height.max(1) as f32,
        }
    }

    /// Maps source pixel coordinates into canvas coordinates.
    pub fn forward(&self, src_x: f32, src_y: f32) -> (f32, f32) {
        (
            src_x * self.scale_x + self.pad_left as f32,
            src_y * self.scale_y + self.pad_top as f32,
        )
    }

    /// Maps canvas coordinates back into source pixel coordinates (exact inverse
    /// of [`Self::forward`]; not clamped).
    pub fn inverse(&self, model_x: f32, model_y: f32) -> (f32, f32) {
        (
            (model_x - self.pad_left as f32) / self.scale_x,
            (model_y - self.pad_top as f32) / self.scale_y,
        )
    }

    /// Maps canvas coordinates back into source-normalized `[0, 1]` coordinates
    /// (still unclamped; callers decide whether to clamp or reject).
    pub fn inverse_normalized(&self, model_x: f32, model_y: f32) -> (f32, f32) {
        let (sx, sy) = self.inverse(model_x, model_y);
        (sx / self.src_width as f32, sy / self.src_height as f32)
    }

    /// Whether a canvas point lies inside the resized image content (i.e. not
    /// in letterbox padding).
    pub fn is_inside_content(&self, model_x: f32, model_y: f32) -> bool {
        let x0 = self.pad_left as f32;
        let y0 = self.pad_top as f32;
        model_x >= x0
            && model_y >= y0
            && model_x < x0 + self.resized_width as f32
            && model_y < y0 + self.resized_height as f32
    }
}

/// Per-channel normalization parameters: `out = (v / 255 - mean[c]) / std[c]`.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct ChannelNorm {
    /// Per-channel mean (R, G, B).
    pub mean: [f32; 3],
    /// Per-channel standard deviation (R, G, B), must be finite and non-zero.
    pub std: [f32; 3],
}

impl ChannelNorm {
    /// Raw `[0, 1]` scaling (no mean shift).
    pub const UNIT: Self = Self {
        mean: [0.0; 3],
        std: [1.0; 3],
    };
    /// Symmetric `[-1, 1]` scaling: `(v / 255 - 0.5) / 0.5`.
    pub const HALF_RANGE: Self = Self {
        mean: [0.5; 3],
        std: [0.5; 3],
    };

    /// Validates that all parameters are finite and `std` is non-zero.
    pub fn validate(&self) -> Result<(), AiError> {
        for c in 0..3 {
            if !self.mean[c].is_finite() || !self.std[c].is_finite() {
                return Err(AiError::invalid("transform.norm", "mean/std must be finite"));
            }
            if self.std[c].abs() < 1e-6 {
                return Err(AiError::invalid("transform.norm", "std must be non-zero"));
            }
        }
        Ok(())
    }

    /// Normalizes one 8-bit channel value.
    #[inline]
    pub fn apply(&self, channel: usize, v: u8) -> f32 {
        (v as f32 / 255.0 - self.mean[channel]) / self.std[channel]
    }
}

/// Bilinear resize of a tightly packed RGB8 buffer with half-pixel centers.
pub fn resize_rgb_bilinear(src: &[u8], src_w: u32, src_h: u32, dst_w: u32, dst_h: u32) -> Vec<u8> {
    let (sw, sh, dw, dh) = (src_w as usize, src_h as usize, dst_w as usize, dst_h as usize);
    debug_assert_eq!(src.len(), sw * sh * 3);
    debug_assert!(sw > 0 && sh > 0 && dw > 0 && dh > 0);
    let mut out = vec![0u8; dw * dh * 3];
    let max_x = (sw - 1) as f32;
    let max_y = (sh - 1) as f32;
    let rx = sw as f32 / dw as f32;
    let ry = sh as f32 / dh as f32;
    for dy in 0..dh {
        let fy = ((dy as f32 + 0.5) * ry - 0.5).clamp(0.0, max_y);
        let y0 = fy.floor() as usize;
        let y1 = (y0 + 1).min(sh - 1);
        let wy = fy - y0 as f32;
        for dx in 0..dw {
            let fx = ((dx as f32 + 0.5) * rx - 0.5).clamp(0.0, max_x);
            let x0 = fx.floor() as usize;
            let x1 = (x0 + 1).min(sw - 1);
            let wx = fx - x0 as f32;
            let row00 = (y0 * sw + x0) * 3;
            let row01 = (y0 * sw + x1) * 3;
            let row10 = (y1 * sw + x0) * 3;
            let row11 = (y1 * sw + x1) * 3;
            let o = (dy * dw + dx) * 3;
            for c in 0..3 {
                let p00 = src[row00 + c] as f32;
                let p01 = src[row01 + c] as f32;
                let p10 = src[row10 + c] as f32;
                let p11 = src[row11 + c] as f32;
                let top = p00 + (p01 - p00) * wx;
                let bottom = p10 + (p11 - p10) * wx;
                let v = top + (bottom - top) * wy;
                out[o + c] = (v + 0.5).floor().clamp(0.0, 255.0) as u8;
            }
        }
    }
    out
}

/// Converts a borrowed frame into an `NCHW` `f32` tensor for the model input
/// canvas and returns the transform used.
pub fn preprocess_nchw(
    frame: &FrameView<'_>,
    input_width: u32,
    input_height: u32,
    fit: FitMode,
    norm: &ChannelNorm,
) -> Result<(Tensor, LetterboxTransform), AiError> {
    norm.validate()?;
    let transform = fit.transform(frame.width(), frame.height(), input_width, input_height)?;
    let rgb = frame.to_rgb8();
    let resized = resize_rgb_bilinear(
        &rgb,
        frame.width(),
        frame.height(),
        transform.resized_width,
        transform.resized_height,
    );

    let (cw, ch) = (input_width as usize, input_height as usize);
    let plane = cw * ch;
    let mut canvas = vec![0u8; plane * 3];
    let rw = transform.resized_width as usize;
    let rh = transform.resized_height as usize;
    let px = transform.pad_left as usize;
    let py = transform.pad_top as usize;
    for y in 0..rh {
        let src = &resized[y * rw * 3..(y + 1) * rw * 3];
        let dst_start = ((py + y) * cw + px) * 3;
        canvas[dst_start..dst_start + rw * 3].copy_from_slice(src);
    }

    let mut data = vec![0f32; 3 * plane];
    for i in 0..plane {
        let base = i * 3;
        data[i] = norm.apply(0, canvas[base]);
        data[plane + i] = norm.apply(1, canvas[base + 1]);
        data[2 * plane + i] = norm.apply(2, canvas[base + 2]);
    }
    let tensor = Tensor::f32(vec![1, 3, ch, cw], data)?;
    Ok((tensor, transform))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ai::frame::PixelFormat;

    fn rgb_frame(w: u32, h: u32, pixels: &[[u8; 3]]) -> Vec<u8> {
        assert_eq!(pixels.len(), (w * h) as usize);
        pixels.iter().flatten().copied().collect()
    }

    #[test]
    fn letterbox_640x480_to_224() {
        let t = LetterboxTransform::letterbox(640, 480, 224, 224).unwrap();
        assert_eq!((t.resized_width, t.resized_height), (224, 168));
        assert_eq!((t.pad_left, t.pad_top), (0, 28));
        assert!((t.scale_x - 0.35).abs() < 1e-6);
        assert!((t.scale_y - 0.35).abs() < 1e-6);
        // Corners of the source map to the content rectangle corners.
        let (mx, my) = t.forward(0.0, 0.0);
        assert!((mx - 0.0).abs() < 1e-4 && (my - 28.0).abs() < 1e-4);
        let (mx, my) = t.forward(640.0, 480.0);
        assert!((mx - 224.0).abs() < 1e-3 && (my - 196.0).abs() < 1e-3);
        // Inverse mapping is exact.
        let (sx, sy) = t.inverse(112.0, 112.0);
        assert!((sx - 320.0).abs() < 1e-3 && (sy - 240.0).abs() < 1e-3);
        let (nx, ny) = t.inverse_normalized(112.0, 112.0);
        assert!((nx - 0.5).abs() < 1e-5 && (ny - 0.5).abs() < 1e-5);
        // Round trip at an arbitrary point.
        let (fx, fy) = t.forward(123.0, 321.0);
        let (rx, ry) = t.inverse(fx, fy);
        assert!((rx - 123.0).abs() < 1e-3 && (ry - 321.0).abs() < 1e-3);
        // Padding is outside content.
        assert!(!t.is_inside_content(10.0, 27.0));
        assert!(t.is_inside_content(10.0, 28.0));
        assert!(!t.is_inside_content(10.0, 196.0));
    }

    #[test]
    fn letterbox_wide_image_pads_left_right() {
        let t = LetterboxTransform::letterbox(800, 200, 224, 224).unwrap();
        // scale = min(224/800=0.28, 224/200=1.12) = 0.28 -> rw=224, rh=56, pad_top=84
        assert_eq!((t.resized_width, t.resized_height), (224, 56));
        assert_eq!((t.pad_left, t.pad_top), (0, 84));
        let t = LetterboxTransform::letterbox(200, 200, 224, 112).unwrap();
        // scale = min(1.12, 0.56) = 0.56 -> 112x112, pad_left=56
        assert_eq!((t.resized_width, t.resized_height), (112, 112));
        assert_eq!((t.pad_left, t.pad_top), (56, 0));
        let (sx, sy) = t.inverse(56.0, 0.0);
        assert!(sx.abs() < 1e-4 && sy.abs() < 1e-4);
    }

    #[test]
    fn stretch_uses_independent_scales() {
        let t = FitMode::Stretch.transform(16, 8, 4, 8).unwrap();
        assert_eq!((t.pad_left, t.pad_top), (0, 0));
        assert!((t.scale_x - 0.25).abs() < 1e-6 && (t.scale_y - 1.0).abs() < 1e-6);
        let (sx, sy) = t.inverse(2.0, 4.0);
        assert!((sx - 8.0).abs() < 1e-4 && (sy - 4.0).abs() < 1e-4);
        assert!(t.is_inside_content(3.9, 7.9));
    }

    #[test]
    fn transform_rejects_zero_dims() {
        assert!(FitMode::Letterbox.transform(0, 10, 8, 8).is_err());
        assert!(FitMode::Letterbox.transform(10, 10, 0, 8).is_err());
        assert!(FitMode::Letterbox.transform(10, 10, MAX_MODEL_INPUT_DIM + 1, 8).is_err());
    }

    #[test]
    fn bilinear_resize_constant_and_ramp() {
        let src = [10u8, 20, 30, 10, 20, 30, 10, 20, 30, 10, 20, 30];
        let up = resize_rgb_bilinear(&src, 2, 2, 4, 4);
        assert!(up.chunks(3).all(|p| p == [10, 20, 30]));
        let ramp = [0u8, 100, 255];
        let out = resize_rgb_bilinear(&ramp, 1, 1, 3, 1);
        assert_eq!(out, vec![0, 100, 255, 0, 100, 255, 0, 100, 255]);
        let two = [0u8, 0, 0, 255, 255, 255];
        let out = resize_rgb_bilinear(&two, 2, 1, 4, 1);
        assert_eq!(out[0], 0);
        assert_eq!(out[3 * 3], 255);
        assert!(out[3] > 40 && out[3] < 90);
        assert!(out[6] > 160 && out[6] < 220);
        // Identity size is lossless.
        let same = resize_rgb_bilinear(&two, 2, 1, 2, 1);
        assert_eq!(same, two);
    }

    #[test]
    fn preprocess_layout_is_nchw_rgb_normalized() {
        // 2x2 RGB frame, letterbox to 2x2 is identity.
        let rgb = rgb_frame(2, 2, &[[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255]]);
        let frame = FrameView::new(2, 2, PixelFormat::Rgb8, &rgb).unwrap();
        let (tensor, t) = preprocess_nchw(&frame, 2, 2, FitMode::Letterbox, &ChannelNorm::UNIT).unwrap();
        assert_eq!(tensor.shape(), &[1, 3, 2, 2]);
        assert_eq!((t.pad_left, t.pad_top), (0, 0));
        let data = tensor.as_f32().unwrap();
        // Plane R: [1, 0, 0, 1]; G: [0, 1, 0, 1]; B: [0, 0, 1, 1]
        assert_eq!(data, &[1.0, 0.0, 0.0, 1.0, 0.0, 1.0, 0.0, 1.0, 0.0, 0.0, 1.0, 1.0]);
        // Half-range normalization maps 0 -> -1 and 255 -> 1.
        let (tensor, _) = preprocess_nchw(&frame, 2, 2, FitMode::Letterbox, &ChannelNorm::HALF_RANGE).unwrap();
        let data = tensor.as_f32().unwrap();
        assert_eq!(data[0], 1.0);
        assert_eq!(data[1], -1.0);
        // G plane: pixel (0,0) green = 0 -> -1; pixel (1,0) green = 255 -> 1.
        assert_eq!(data[4], -1.0);
        assert_eq!(data[5], 1.0);
    }

    #[test]
    fn preprocess_letterbox_pads_with_normalized_black() {
        // 2x1 source (red, green) -> 2x2 canvas: scale=1, pad_top=0? rw=2, rh=1, pad_top=(2-1)/2=0.
        // Use a 2x2 source into 2x4 canvas to get deterministic vertical padding.
        let rgb = rgb_frame(
            2,
            2,
            &[[255, 255, 255], [255, 255, 255], [255, 255, 255], [255, 255, 255]],
        );
        let frame = FrameView::new(2, 2, PixelFormat::Rgb8, &rgb).unwrap();
        let (tensor, t) = preprocess_nchw(&frame, 2, 4, FitMode::Letterbox, &ChannelNorm::UNIT).unwrap();
        assert_eq!((t.resized_width, t.resized_height, t.pad_top), (2, 2, 1));
        assert_eq!(tensor.shape(), &[1, 3, 4, 2]);
        let data = tensor.as_f32().unwrap();
        let plane = 2 * 4;
        // Row 0 is padding (black -> 0.0 after UNIT norm), rows 1..2 are white -> 1.0, row 3 padding.
        for c in 0..3 {
            let p = &data[c * plane..(c + 1) * plane];
            assert_eq!(&p[0..2], &[0.0, 0.0]);
            assert_eq!(&p[2..6], &[1.0, 1.0, 1.0, 1.0]);
            assert_eq!(&p[6..8], &[0.0, 0.0]);
        }
    }

    #[test]
    fn preprocess_accepts_bgra_and_matches_rgb() {
        // BGRA pixel (0,0): B=0, G=0, R=255, A=255 -> RGB [255, 0, 0].
        let bgra = [0u8, 0, 255, 255];
        let frame = FrameView::new(1, 1, PixelFormat::Bgra8, &bgra).unwrap();
        let (tensor, _) = preprocess_nchw(&frame, 1, 3, FitMode::Letterbox, &ChannelNorm::UNIT).unwrap();
        // scale = min(1, 3) = 1 -> resized 1x1 at pad_top = 1.
        let data = tensor.as_f32().unwrap();
        let plane = 3;
        assert_eq!(data[0..plane], [0.0, 1.0, 0.0]); // R plane: pad, red, pad
        assert_eq!(data[plane..2 * plane], [0.0, 0.0, 0.0]);
        assert_eq!(data[2 * plane..3 * plane], [0.0, 0.0, 0.0]);
    }

    #[test]
    fn norm_validation_rejects_zero_std_and_nan() {
        let bad = ChannelNorm { mean: [0.0; 3], std: [1.0, 0.0, 1.0] };
        assert!(bad.validate().is_err());
        let bad = ChannelNorm { mean: [f32::NAN, 0.0, 0.0], std: [1.0; 3] };
        assert!(bad.validate().is_err());
        assert!(ChannelNorm::HALF_RANGE.validate().is_ok());
        assert_eq!(ChannelNorm::UNIT.apply(0, 255), 1.0);
    }
}
