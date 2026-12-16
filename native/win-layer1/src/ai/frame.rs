//! Borrowed pixel-frame descriptors for zero-copy hand-off into pipelines.
//!
//! [`FrameView`] borrows the caller's buffer (WGC/D3D11 staging readback or a
//! webcam frame) and accepts the two formats the layer-1 daemon produces:
//! tightly packed or strided `BGRA8` (desktop/webcam BGRA) and `RGB8`.
//! Conversion helpers perform only the minimal BGRA→RGB swizzle needed by the
//! software reference path; GPU-side zero-copy texture import belongs to the
//! deferred DirectML execution wiring.

use super::error::AiError;

/// Upper bound on a single frame dimension; guards against overflow in
/// stride/area arithmetic when a malformed descriptor arrives over IPC.
pub const MAX_FRAME_DIM: u32 = 16_384;

/// Pixel layout of a [`FrameView`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum PixelFormat {
    /// 4 bytes per pixel: blue, green, red, alpha.
    Bgra8,
    /// 3 bytes per pixel: red, green, blue.
    Rgb8,
}

impl PixelFormat {
    /// Bytes per pixel.
    pub const fn bytes_per_pixel(self) -> usize {
        match self {
            Self::Bgra8 => 4,
            Self::Rgb8 => 3,
        }
    }
}

/// Borrowed frame descriptor: dimensions, row stride, format and pixels.
#[derive(Debug, Clone, Copy)]
pub struct FrameView<'a> {
    width: u32,
    height: u32,
    stride: usize,
    format: PixelFormat,
    data: &'a [u8],
}

impl<'a> FrameView<'a> {
    /// Creates a tightly packed frame (`stride == width * bytes_per_pixel`).
    pub fn new(
        width: u32,
        height: u32,
        format: PixelFormat,
        data: &'a [u8],
    ) -> Result<Self, AiError> {
        let stride = (width as usize)
            .checked_mul(format.bytes_per_pixel())
            .ok_or_else(|| AiError::invalid("frame", "stride overflow"))?;
        Self::with_stride(width, height, stride, format, data)
    }

    /// Creates a frame with an explicit row stride in bytes (stride may exceed
    /// the packed row length, e.g. for D3D11 row-pitch aligned readbacks).
    pub fn with_stride(
        width: u32,
        height: u32,
        stride: usize,
        format: PixelFormat,
        data: &'a [u8],
    ) -> Result<Self, AiError> {
        if width == 0 || height == 0 || width > MAX_FRAME_DIM || height > MAX_FRAME_DIM {
            return Err(AiError::invalid(
                "frame",
                format!(
                    "dimensions {width}x{height} out of range 1..={MAX_FRAME_DIM}"
                ),
            ));
        }
        let row_bytes = (width as usize)
            .checked_mul(format.bytes_per_pixel())
            .ok_or_else(|| AiError::invalid("frame", "row byte length overflow"))?;
        if stride < row_bytes {
            return Err(AiError::invalid(
                "frame",
                format!("stride {stride} is smaller than packed row length {row_bytes}"),
            ));
        }
        // The final row does not need trailing padding.
        let needed = stride
            .checked_mul(height as usize - 1)
            .and_then(|v| v.checked_add(row_bytes))
            .ok_or_else(|| AiError::invalid("frame", "buffer length overflow"))?;
        if data.len() < needed {
            return Err(AiError::BufferTooSmall {
                needed,
                got: data.len(),
            });
        }
        Ok(Self {
            width,
            height,
            stride,
            format,
            data,
        })
    }

    /// Frame width in pixels.
    pub fn width(&self) -> u32 {
        self.width
    }

    /// Frame height in pixels.
    pub fn height(&self) -> u32 {
        self.height
    }

    /// Row stride in bytes.
    pub fn stride(&self) -> usize {
        self.stride
    }

    /// Pixel format.
    pub fn format(&self) -> PixelFormat {
        self.format
    }

    /// Raw backing bytes (as borrowed).
    pub fn data(&self) -> &'a [u8] {
        self.data
    }

    /// Returns the RGB triple at pixel `(x, y)`; caller must ensure in-bounds.
    #[inline]
    pub fn rgb_at(&self, x: u32, y: u32) -> [u8; 3] {
        debug_assert!(x < self.width && y < self.height);
        let offset = y as usize * self.stride + x as usize * self.format.bytes_per_pixel();
        match self.format {
            PixelFormat::Bgra8 => [
                self.data[offset + 2],
                self.data[offset + 1],
                self.data[offset],
            ],
            PixelFormat::Rgb8 => [self.data[offset], self.data[offset + 1], self.data[offset + 2]],
        }
    }

    /// Copies the frame into a tightly packed, top-down `RGB8` buffer
    /// (`width * height * 3` bytes). Alpha is dropped.
    pub fn to_rgb8(&self) -> Vec<u8> {
        let w = self.width as usize;
        let h = self.height as usize;
        let mut out = vec![0u8; w * h * 3];
        match self.format {
            PixelFormat::Rgb8 => {
                if self.stride == w * 3 {
                    out.copy_from_slice(&self.data[..w * h * 3]);
                } else {
                    for y in 0..h {
                        let src = &self.data[y * self.stride..y * self.stride + w * 3];
                        out[y * w * 3..(y + 1) * w * 3].copy_from_slice(src);
                    }
                }
            }
            PixelFormat::Bgra8 => {
                for y in 0..h {
                    let src_row = &self.data[y * self.stride..];
                    let dst_row = &mut out[y * w * 3..(y + 1) * w * 3];
                    for x in 0..w {
                        let s = x * 4;
                        let d = x * 3;
                        dst_row[d] = src_row[s + 2];
                        dst_row[d + 1] = src_row[s + 1];
                        dst_row[d + 2] = src_row[s];
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_zero_and_oversized_dimensions() {
        let data = vec![0u8; 16];
        assert!(matches!(
            FrameView::new(0, 2, PixelFormat::Rgb8, &data),
            Err(AiError::InvalidInput { .. })
        ));
        assert!(matches!(
            FrameView::new(MAX_FRAME_DIM + 1, 1, PixelFormat::Rgb8, &data),
            Err(AiError::InvalidInput { .. })
        ));
    }

    #[test]
    fn rejects_short_buffer_and_tiny_stride() {
        let data = vec![0u8; 10];
        // 2x2 BGRA needs 16 bytes.
        assert!(matches!(
            FrameView::new(2, 2, PixelFormat::Bgra8, &data),
            Err(AiError::BufferTooSmall { needed: 16, got: 10 })
        ));
        let data = vec![0u8; 64];
        assert!(matches!(
            FrameView::with_stride(4, 2, 15, PixelFormat::Bgra8, &data),
            Err(AiError::InvalidInput { .. })
        ));
    }

    #[test]
    fn last_row_padding_is_optional() {
        // 2x2 BGRA with stride 12: rows need 8 bytes each; total = 12 + 8 = 20.
        let data = vec![0u8; 20];
        let frame = FrameView::with_stride(2, 2, 12, PixelFormat::Bgra8, &data).unwrap();
        assert_eq!(frame.stride(), 12);
        let mut short = vec![0u8; 19];
        assert!(FrameView::with_stride(2, 2, 12, PixelFormat::Bgra8, &short).is_err());
        short.push(0);
        assert!(FrameView::with_stride(2, 2, 12, PixelFormat::Bgra8, &short).is_ok());
    }

    #[test]
    fn bgra_to_rgb_swizzles_and_drops_padding() {
        // 2x2 BGRA, stride 12 (4 bytes padding per row).
        let mut data = vec![0xAAu8; 2 * 12];
        // pixel (0,0) = blue 10, green 20, red 30, alpha 255
        data[0..4].copy_from_slice(&[10, 20, 30, 255]);
        // pixel (1,0) = blue 1, green 2, red 3, alpha 4
        data[4..8].copy_from_slice(&[1, 2, 3, 4]);
        // pixel (0,1) at offset 12
        data[12..16].copy_from_slice(&[40, 50, 60, 70]);
        // pixel (1,1) at offset 16
        data[16..20].copy_from_slice(&[70, 80, 90, 100]);
        let frame = FrameView::with_stride(2, 2, 12, PixelFormat::Bgra8, &data).unwrap();
        assert_eq!(frame.rgb_at(0, 0), [30, 20, 10]);
        assert_eq!(frame.rgb_at(1, 1), [90, 80, 70]);
        let rgb = frame.to_rgb8();
        assert_eq!(rgb.len(), 12);
        assert_eq!(&rgb[0..6], &[30, 20, 10, 3, 2, 1]);
        assert_eq!(&rgb[6..12], &[60, 50, 40, 90, 80, 70]);
    }

    #[test]
    fn strided_rgb8_is_repacked() {
        let mut data = vec![0u8; 2 * 8];
        data[0..3].copy_from_slice(&[1, 2, 3]);
        data[3..6].copy_from_slice(&[4, 5, 6]);
        data[8..11].copy_from_slice(&[7, 8, 9]);
        data[11..14].copy_from_slice(&[10, 11, 12]);
        let frame = FrameView::with_stride(2, 2, 8, PixelFormat::Rgb8, &data).unwrap();
        assert_eq!(frame.to_rgb8(), vec![1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    }
}
