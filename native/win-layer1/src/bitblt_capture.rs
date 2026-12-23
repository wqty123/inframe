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

#[cfg(windows)]
pub fn bitblt_roi(x: i32, y: i32, width: u32, height: u32) -> Result<BgraFrame, String> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        CAPTUREBLT, SRCCOPY,
    };
    use windows::Win32::Foundation::HWND;

    if width == 0 || height == 0 || width > 8192 || height > 8192 {
        return Err(format!("invalid bitblt roi {width}x{height}"));
    }
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.is_invalid() {
            return Err("GetDC failed".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        if mem_dc.is_invalid() {
            let _ = ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleDC failed".into());
        }
        let bitmap = CreateCompatibleBitmap(screen_dc, width as i32, height as i32);
        if bitmap.is_invalid() {
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
            return Err("CreateCompatibleBitmap failed".into());
        }
        let old = SelectObject(mem_dc, windows::Win32::Graphics::Gdi::HGDIOBJ(bitmap.0));
        // CAPTUREBLT includes layered/transparent windows (the overlay itself and
        // other DWM-composited surfaces) in the capture; plain SRCCOPY leaves holes
        // wherever a WS_EX_LAYERED window sits over the ROI (issue #102/#105).
        let ok = BitBlt(
            mem_dc,
            0,
            0,
            width as i32,
            height as i32,
            Some(screen_dc),
            x,
            y,
            SRCCOPY | CAPTUREBLT,
        );
        if ok.is_err() {
            let _ = SelectObject(mem_dc, windows::Win32::Graphics::Gdi::HGDIOBJ(old.0));
            let _ = DeleteObject(windows::Win32::Graphics::Gdi::HGDIOBJ(bitmap.0));
            let _ = DeleteDC(mem_dc);
            let _ = ReleaseDC(None, screen_dc);
            return Err("BitBlt failed".into());
        }
        let mut bgra = vec![0u8; (width * height * 4) as usize];
        let mut info = BITMAPINFO {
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
        let rows = GetDIBits(
            mem_dc,
            bitmap,
            0,
            height,
            Some(bgra.as_mut_ptr() as *mut core::ffi::c_void),
            &mut info,
            DIB_RGB_COLORS,
        );
        let _ = SelectObject(mem_dc, windows::Win32::Graphics::Gdi::HGDIOBJ(old.0));
        let _ = DeleteObject(windows::Win32::Graphics::Gdi::HGDIOBJ(bitmap.0));
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        if rows == 0 {
            return Err("GetDIBits returned 0 rows".into());
        }
        // GDI gives BGRX with undefined alpha — force opaque alpha for consistency
        // with the WGC bgra8 format consumers expect.
        for px in bgra.chunks_exact_mut(4) {
            px[3] = 255;
        }
        Ok(BgraFrame { width, height, bgra })
    }
}

#[cfg(not(windows))]
pub fn bitblt_roi(_x: i32, _y: i32, _width: u32, _height: u32) -> Result<BgraFrame, String> {
    Err("bitblt requires Windows".into())
}
