//! GDI BitBlt fallback capture (issue #75 multi-monitor): WGC sessions are
//! per-monitor, so ROIs touching non-captured monitors are blind spots. BitBlt
//! reads the DWM-composited virtual screen directly in exactly our paint
//! coordinate space (physical px, virtual origin). Display affinity is
//! respected — the overlay stays invisible unless INFRAME_OVERLAY_CAPTURE_VISIBLE.

pub struct BgraFrame {
    pub width: u32,
    pub height: u32,
    pub bgra: Vec<u8>,
}

// Issue #137 proposal 14: the old path created a compatible bitmap, BitBlt'd
// into it and then copied the pixels through GetDIBits into a fresh Vec on
// every frame. The reusable thread-local cache below keeps one memory DC +
// 32bpp top-down DIB section alive: an ROI that fits is served in place, and
// only a larger ROI reallocates (freeing the old DC + DIB section first).

#[cfg(windows)]
use std::cell::RefCell;

#[cfg(windows)]
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GdiFlush, GetDC, ReleaseDC,
    SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HBITMAP, HDC,
    HGDIOBJ, SRCCOPY,
};

#[cfg(windows)]
const MAX_ROI_DIM: u32 = 8192;

#[cfg(windows)]
fn validate_roi(width: u32, height: u32) -> Result<(), String> {
    if width == 0 || height == 0 || width > MAX_ROI_DIM || height > MAX_ROI_DIM {
        return Err(format!("invalid bitblt roi {width}x{height}"));
    }
    Ok(())
}

/// A screen DC from `GetDC(None)` that is always released on drop.
#[cfg(windows)]
struct ScreenDc(HDC);

#[cfg(windows)]
impl ScreenDc {
    fn acquire() -> Result<Self, String> {
        // SAFETY: GetDC hands out a borrowed screen DC; ScreenDc releases it.
        let dc = unsafe { GetDC(None) };
        if dc.is_invalid() {
            return Err("GetDC failed".into());
        }
        Ok(Self(dc))
    }
}

#[cfg(windows)]
impl Drop for ScreenDc {
    fn drop(&mut self) {
        // SAFETY: self.0 came from GetDC(None) and has not been released.
        unsafe {
            let _ = ReleaseDC(None, self.0);
        }
    }
}

/// Reusable memory DC + 32bpp top-down DIB section. `bits` points at the DIB
/// storage owned by `bitmap`; both live until `Drop` restores the original
/// bitmap, deletes the DIB section and deletes the DC.
#[cfg(windows)]
struct BltScratch {
    mem_dc: HDC,
    bitmap: HBITMAP,
    old_bitmap: HGDIOBJ,
    bits: *mut u8,
    width: u32,
    height: u32,
}

#[cfg(windows)]
impl BltScratch {
    fn create(width: u32, height: u32) -> Result<Self, String> {
        validate_roi(width, height)?;
        // SAFETY: every handle is checked, and partially created handles are
        // released before an error is returned.
        unsafe {
            let mem_dc = CreateCompatibleDC(None);
            if mem_dc.is_invalid() {
                return Err("CreateCompatibleDC failed".into());
            }
            let info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width as i32,
                    // Negative height: top-down rows matching the WGC frame layout.
                    biHeight: -(height as i32),
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB.0,
                    ..Default::default()
                },
                ..Default::default()
            };
            let mut bits: *mut core::ffi::c_void = std::ptr::null_mut();
            let bitmap = match CreateDIBSection(
                Some(mem_dc),
                &info,
                DIB_RGB_COLORS,
                &mut bits,
                None,
                0,
            ) {
                Ok(bitmap) => bitmap,
                Err(_) => {
                    let _ = DeleteDC(mem_dc);
                    return Err("CreateDIBSection failed".into());
                }
            };
            if bitmap.is_invalid() || bits.is_null() {
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
                let _ = DeleteDC(mem_dc);
                return Err("CreateDIBSection failed".into());
            }
            let old_bitmap = SelectObject(mem_dc, HGDIOBJ(bitmap.0));
            if old_bitmap.is_invalid() {
                let _ = DeleteObject(HGDIOBJ(bitmap.0));
                let _ = DeleteDC(mem_dc);
                return Err("SelectObject failed".into());
            }
            Ok(Self {
                mem_dc,
                bitmap,
                old_bitmap,
                bits: bits.cast::<u8>(),
                width,
                height,
            })
        }
    }

    /// BitBlts the ROI into the top-left of the cached DIB, flushes the GDI
    /// batch and reads the DIB bits directly. Rows are repacked from the
    /// capacity stride (`width * 4`) into a tightly packed `width * 4` frame.
    fn capture(
        &self,
        source: HDC,
        x: i32,
        y: i32,
        width: u32,
        height: u32,
    ) -> Result<BgraFrame, String> {
        if width == 0 || height == 0 || width > self.width || height > self.height {
            return Err("bitblt ROI exceeds the scratch capacity".into());
        }
        // SAFETY: the DIB section stays selected in `self.mem_dc` for the
        // lifetime of `self`, and `bits` points to its storage. GdiFlush makes
        // the BitBlt writes visible before the CPU reads them.
        unsafe {
            // CAPTUREBLT includes layered/transparent windows (the overlay itself and
            // other DWM-composited surfaces) in the capture; plain SRCCOPY leaves holes
            // wherever a WS_EX_LAYERED window sits over the ROI (issue #102/#105).
            BitBlt(
                self.mem_dc,
                0,
                0,
                width as i32,
                height as i32,
                Some(source),
                x,
                y,
                SRCCOPY | CAPTUREBLT,
            )
            .map_err(|_| "BitBlt failed".to_string())?;
            if !GdiFlush().as_bool() {
                return Err("GdiFlush failed".into());
            }
            let stride = self.width as usize * 4;
            let src = std::slice::from_raw_parts(self.bits, stride * self.height as usize);
            Ok(BgraFrame {
                width,
                height,
                bgra: extract_roi(src, self.width, width, height)?,
            })
        }
    }
}

#[cfg(windows)]
impl Drop for BltScratch {
    fn drop(&mut self) {
        // SAFETY: these are the handles created and checked by `create`.
        // Restore the original bitmap before deleting the DIB section and DC.
        unsafe {
            let _ = SelectObject(self.mem_dc, self.old_bitmap);
            let _ = DeleteObject(HGDIOBJ(self.bitmap.0));
            let _ = DeleteDC(self.mem_dc);
        }
    }
}

/// Copies the captured ROI out of a top-down 32bpp DIB whose rows start at
/// `capacity_width * 4` bytes. Rows are repacked to `width * 4`. GDI leaves
/// the fourth byte undefined, so alpha is forced opaque just like the old
/// GetDIBits path did for WGC-compatible bgra8 consumers.
#[cfg(windows)]
fn extract_roi(
    src: &[u8],
    capacity_width: u32,
    width: u32,
    height: u32,
) -> Result<Vec<u8>, String> {
    validate_roi(width, height)?;
    if capacity_width < width || capacity_width > MAX_ROI_DIM {
        return Err("invalid bitblt capacity width for ROI".into());
    }
    let Some(stride) = (capacity_width as usize).checked_mul(4) else {
        return Err("bitblt stride overflow".into());
    };
    let Some(row_bytes) = (width as usize).checked_mul(4) else {
        return Err("bitblt row size overflow".into());
    };
    let Some(required_src) = stride.checked_mul(height as usize) else {
        return Err("bitblt source size overflow".into());
    };
    if src.len() < required_src {
        return Err("bitblt source buffer is too short for its stride/height".into());
    }
    let Some(out_len) = row_bytes.checked_mul(height as usize) else {
        return Err("bitblt output size overflow".into());
    };
    let mut bgra = vec![0u8; out_len];
    for row in 0..height as usize {
        let src_start = row * stride;
        let dst_start = row * row_bytes;
        bgra[dst_start..dst_start + row_bytes].copy_from_slice(&src[src_start..src_start + row_bytes]);
    }
    for px in bgra.chunks_exact_mut(4) {
        px[3] = 255;
    }
    Ok(bgra)
}

#[cfg(windows)]
struct BltCache {
    scratch: Option<BltScratch>,
}

#[cfg(windows)]
impl BltCache {
    const fn new() -> Self {
        Self { scratch: None }
    }

    /// Returns a scratch whose DIB is at least `width` x `height`. A smaller
    /// or equal ROI reuses the existing DIB; a larger one drops (and thereby
    /// frees) the old DC + DIB section before allocating the new capacity.
    fn prepare(&mut self, width: u32, height: u32) -> Result<&BltScratch, String> {
        validate_roi(width, height)?;
        let needs_rebuild = match &self.scratch {
            Some(scratch) => width > scratch.width || height > scratch.height,
            None => true,
        };
        if needs_rebuild {
            self.scratch = None;
            self.scratch = Some(BltScratch::create(width, height)?);
        }
        self.scratch
            .as_ref()
            .ok_or_else(|| "bitblt scratch missing".to_string())
    }
}

#[cfg(windows)]
thread_local! {
    static BLT_CACHE: RefCell<BltCache> = const { RefCell::new(BltCache::new()) };
}

#[cfg(windows)]
fn capture_from_dc(
    source: HDC,
    x: i32,
    y: i32,
    width: u32,
    height: u32,
) -> Result<BgraFrame, String> {
    validate_roi(width, height)?;
    let width_i32 = width as i32;
    let height_i32 = height as i32;
    if x.checked_add(width_i32).is_none() || y.checked_add(height_i32).is_none() {
        return Err("invalid bitblt ROI origin overflow".into());
    }
    BLT_CACHE.with(|cache| {
        let mut cache = cache
            .try_borrow_mut()
            .map_err(|_| "bitblt cache is already in use".to_string())?;
        let scratch = cache.prepare(width, height)?;
        scratch.capture(source, x, y, width, height)
    })
}

#[cfg(windows)]
pub fn bitblt_roi(x: i32, y: i32, width: u32, height: u32) -> Result<BgraFrame, String> {
    validate_roi(width, height)?;
    let screen_dc = ScreenDc::acquire()?;
    capture_from_dc(screen_dc.0, x, y, width, height)
}

#[cfg(not(windows))]
pub fn bitblt_roi(_x: i32, _y: i32, _width: u32, _height: u32) -> Result<BgraFrame, String> {
    Err("bitblt requires Windows".into())
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    fn pattern_pixel(x: u32, y: u32) -> [u8; 4] {
        [
            (x * 3 + 1) as u8,
            (y * 5 + 7) as u8,
            (x * 11 + y * 7 + 3) as u8,
            255,
        ]
    }

    fn fill_pattern(scratch: &BltScratch) {
        let len = scratch.width as usize * scratch.height as usize * 4;
        // SAFETY: test-only write into our own DIB bits; no GDI call is in
        // flight at this point.
        let bytes = unsafe { std::slice::from_raw_parts_mut(scratch.bits, len) };
        for y in 0..scratch.height {
            for x in 0..scratch.width {
                let i = ((y * scratch.width + x) * 4) as usize;
                bytes[i..i + 3].copy_from_slice(&[
                    (x * 3 + 1) as u8,
                    (y * 5 + 7) as u8,
                    (x * 11 + y * 7 + 3) as u8,
                ]);
                // Non-opaque source alpha: GDI doesn't preserve it, so the
                // capture path must force the output alpha to 255.
                bytes[i + 3] = 0x40;
            }
        }
    }

    #[test]
    fn validate_roi_rejects_zero_and_oversize_with_existing_message() {
        assert!(validate_roi(1, 1).is_ok());
        assert!(validate_roi(8192, 8192).is_ok());
        for (w, h) in [(0, 1), (1, 0), (8193, 1), (1, 8193)] {
            assert_eq!(
                validate_roi(w, h).unwrap_err(),
                format!("invalid bitblt roi {w}x{h}")
            );
        }
    }

    #[test]
    fn extract_roi_uses_capacity_stride_and_crops_images() {
        let cap_w = 5u32;
        let cap_h = 3u32;
        let mut src = vec![0u8; (cap_w * cap_h * 4) as usize];
        for y in 0..cap_h {
            for x in 0..cap_w {
                let i = ((y * cap_w + x) * 4) as usize;
                src[i..i + 4].copy_from_slice(&[x as u8 + 1, y as u8 + 2, 99, 7]);
            }
        }

        let out = extract_roi(&src, cap_w, 3, 2).expect("valid ROI crop");
        assert_eq!(out.len(), 3 * 2 * 4);
        for y in 0..2u32 {
            for x in 0..3u32 {
                let i = ((y * 3 + x) * 4) as usize;
                assert_eq!(
                    &out[i..i + 4],
                    &[x as u8 + 1, y as u8 + 2, 99, 255],
                    "pixel ({x},{y})"
                );
            }
        }
        // Row 1 must come from source row 1 at the capacity stride (5 px), not
        // from source row 0 at a wrongly repacked 3 px stride.
        assert_eq!(out[3 * 4], 1);
        assert_eq!(out[3 * 4 + 1], 3);
    }

    #[test]
    fn cache_reuses_capacity_for_smaller_rois_and_rebuilds_on_growth() {
        let mut cache = BltCache::new();
        let first_bits = {
            let scratch = match cache.prepare(32, 16) {
                Ok(scratch) => scratch,
                Err(err) => {
                    eprintln!("skipping GDI cache test: {err}");
                    return;
                }
            };
            assert_eq!((scratch.width, scratch.height), (32, 16));
            scratch.bits as usize
        };

        {
            let scratch = cache.prepare(16, 8).expect("smaller ROI must reuse");
            assert_eq!((scratch.width, scratch.height), (32, 16));
            assert_eq!(scratch.bits as usize, first_bits, "bits pointer must be reused");
        }
        {
            let scratch = cache.prepare(32, 16).expect("same-size ROI must reuse");
            assert_eq!((scratch.width, scratch.height), (32, 16));
            assert_eq!(scratch.bits as usize, first_bits);
        }
        {
            let scratch = cache.prepare(33, 16).expect("wider ROI");
            assert_eq!((scratch.width, scratch.height), (33, 16), "wider ROI rebuilds");
        }
        {
            let scratch = cache.prepare(16, 17).expect("taller ROI");
            assert_eq!((scratch.width, scratch.height), (16, 17), "taller ROI rebuilds");
        }
    }

    #[test]
    fn capture_uses_cached_capacity_stride_for_a_cropped_roi() {
        let source = match BltScratch::create(8, 6) {
            Ok(source) => source,
            Err(err) => {
                eprintln!("skipping GDI round-trip test: {err}");
                return;
            }
        };
        fill_pattern(&source);

        assert!(source.capture(source.mem_dc, 0, 0, 9, 1).is_err());
        assert!(source.capture(source.mem_dc, 0, 0, 0, 1).is_err());
        assert!(capture_from_dc(source.mem_dc, i32::MAX, 0, 2, 2).is_err());
        assert!(capture_from_dc(source.mem_dc, 0, 0, 0, 2).is_err());
        let full = capture_from_dc(source.mem_dc, 0, 0, 8, 6).expect("full capture");
        assert_eq!((full.width, full.height), (8, 6));
        assert_eq!(full.bgra.len(), 8 * 6 * 4);
        for y in 0..6u32 {
            for x in 0..8u32 {
                let i = ((y * 8 + x) * 4) as usize;
                assert_eq!(&full.bgra[i..i + 4], &pattern_pixel(x, y));
            }
        }

        // The thread-local cache is now sized 8x6. This 4x3 ROI from (2,1)
        // must reuse the same DIB (stride 8*4) while returning tightly packed
        // 4-pixel rows.
        let roi = capture_from_dc(source.mem_dc, 2, 1, 4, 3).expect("cropped capture");
        assert_eq!((roi.width, roi.height), (4, 3));
        assert_eq!(roi.bgra.len(), 4 * 3 * 4);
        for y in 0..3u32 {
            for x in 0..4u32 {
                let i = ((y * 4 + x) * 4) as usize;
                assert_eq!(
                    &roi.bgra[i..i + 4],
                    &pattern_pixel(2 + x, 1 + y),
                    "pixel ({x},{y})"
                );
            }
        }
    }

    #[test]
    fn round106_extract_roi_rejects_short_source_bad_stride_and_invalid_geometry() {
        let src = vec![0u8; 5 * 3 * 4];
        for (len, cap, width, height) in [
            (39, 5, 3, 2), (60, 0, 1, 1), (60, 5, 0, 1), (60, 5, 1, 0),
            (60, 5, 6, 1), (60, 8193, 1, 1),
        ] {
            assert!(
                extract_roi(&src[..len], cap, width, height).is_err(),
                "len={len} cap={cap} width={width} height={height}"
            );
        }
        let out = extract_roi(&src, 5, 3, 2).expect("valid crop");
        assert_eq!(out.len(), 3 * 2 * 4);
        assert!(out.chunks_exact(4).all(|px| px[3] == 255));

        let mut cache = BltCache::new();
        assert!(cache.prepare(0, 1).is_err());
        assert!(cache.prepare(1, 0).is_err());
        assert!(cache.prepare(8193, 1).is_err());
        assert!(cache.prepare(1, 8193).is_err());
        assert!(bitblt_roi(0, 0, 0, 1).is_err());
        assert!(bitblt_roi(i32::MAX, 0, 2, 2).is_err());
        assert!(bitblt_roi(0, i32::MAX, 2, 2).is_err());
    }
}
