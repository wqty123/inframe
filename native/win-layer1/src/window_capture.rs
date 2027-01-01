//! Per-window WGC capture (issue #90 item 1): occlusion-immune off-screen frames.
//!
//! `GraphicsCaptureItem::CreateForWindow` taps the window's own DWM composition
//! surface — the target keeps rendering its pixels even when fully covered by
//! other windows on the main desktop (minimize still suspends it; that is a
//! Windows compositor invariant, not a bug). This is the same-session half of
//! the occluded-WeChat control architecture: AI can SEE the window without
//! foregrounding it, zero focus theft, zero cursor theft.

use std::sync::Arc;

/// Dirty-area share (percent) at or above which a same-sized frame falls back
/// to a full copy instead of per-rectangle copies. Integer math keeps the
/// boundary exact (no floating-point rounding).
pub const DIRTY_COPY_THRESHOLD_PERCENT: u128 = 40;

/// Round106: reject impossible/oversized window frames before the pool tries
/// to allocate `width * height * 4` bytes. 512 MiB covers 8K and multi-4K
/// windows while closing the debug-overflow/OOM path for malformed sizes.
pub const MAX_CAPTURE_FRAME_BYTES: usize = 512 * 1024 * 1024;

/// Checked compact BGRA frame byte length (non-zero dimensions, checked u64
/// multiply, usable on 64-bit and 32-bit targets, bounded before allocation).
pub fn checked_capture_frame_bytes(width: u32, height: u32) -> Option<usize> {
    if width == 0 || height == 0 {
        return None;
    }
    let bytes = u64::from(width)
        .checked_mul(u64::from(height))?
        .checked_mul(4)?;
    if bytes > MAX_CAPTURE_FRAME_BYTES as u64 {
        return None;
    }
    usize::try_from(bytes).ok()
}

/// A dirty rectangle reported by Windows Graphics Capture, in pixels.
///
/// The OS can report rectangles that extend past the frame bounds (and, on
/// multi-monitor layouts, even negative origins), so they are clipped first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

/// A non-empty dirty rectangle clipped to frame bounds (pixel coordinates).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClipRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

/// What the capture handler should do with the captured frame's pixels.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum CopyPlan {
    /// Same size, no dirty pixels: refresh only `frame_seq` / `captured_at_ms`
    /// and keep the existing pixel buffer.
    Skip,
    /// Copy every pixel (first frame, size change, large dirty area, or when
    /// WGC could not report dirty regions).
    Full,
    /// Copy only these clipped, non-empty dirty rectangles into the pooled
    /// frame; pixels outside them are retained from the previous frame.
    Rects(Vec<ClipRect>),
}

/// Clip WGC dirty rectangles to a `width x height` frame, dropping rectangles
/// that are empty or lie completely outside it.
pub fn clip_dirty_rects(width: u32, height: u32, dirty: &[DirtyRect]) -> Vec<ClipRect> {
    if width == 0 || height == 0 {
        return Vec::new();
    }
    let mut clipped = Vec::with_capacity(dirty.len());
    for r in dirty {
        if r.width <= 0 || r.height <= 0 {
            continue;
        }
        // i64: i32 + i32 must not overflow on extreme rectangles.
        let left = (r.x as i64).max(0);
        let top = (r.y as i64).max(0);
        let right = (r.x as i64 + r.width as i64).min(width as i64);
        let bottom = (r.y as i64 + r.height as i64).min(height as i64);
        if right > left && bottom > top {
            clipped.push(ClipRect {
                x: left as u32,
                y: top as u32,
                width: (right - left) as u32,
                height: (bottom - top) as u32,
            });
        }
    }
    clipped
}

/// Decide whether this frame needs a full copy, per-rectangle copies, or no
/// pixel copy at all. `previous_size` is the size of the last published frame.
///
/// Rectangles are clipped before the area test; overlapping rectangles are
/// counted separately, which can only make the test more conservative (a
/// needless full copy), never incorrect.
pub fn decide_copy_plan(
    previous_size: Option<(u32, u32)>,
    width: u32,
    height: u32,
    dirty: &[DirtyRect],
) -> CopyPlan {
    if width == 0 || height == 0 {
        return CopyPlan::Skip;
    }
    if previous_size != Some((width, height)) {
        return CopyPlan::Full;
    }
    let clipped = clip_dirty_rects(width, height, dirty);
    if clipped.is_empty() {
        return CopyPlan::Skip;
    }
    let total = width as u128 * height as u128;
    let dirty_area: u128 = clipped.iter().fold(0u128, |acc, r| {
        acc.saturating_add(u128::from(r.width) * u128::from(r.height))
    });
    if dirty_area.saturating_mul(100) >= total.saturating_mul(DIRTY_COPY_THRESHOLD_PERCENT) {
        CopyPlan::Full
    } else {
        CopyPlan::Rects(clipped)
    }
}

/// Copy a full BGRA frame from a possibly padded staging buffer into `dst`
/// (compact, `width * 4` bytes per row). Returns `false` without panicking on
/// a short source/destination buffer.
pub fn copy_full_frame(
    dst: &mut [u8],
    width: u32,
    height: u32,
    src: &[u8],
    src_row_pitch: usize,
) -> bool {
    if width == 0 || height == 0 {
        return true;
    }
    let Some(bytes_per_row) = (width as usize).checked_mul(4) else {
        return false;
    };
    let Some(dst_len) = bytes_per_row.checked_mul(height as usize) else {
        return false;
    };
    if dst.len() < dst_len {
        return false;
    }
    let Some(required_src) = src_row_pitch
        .checked_mul(height as usize - 1)
        .and_then(|v| v.checked_add(bytes_per_row))
    else {
        return false;
    };
    if src_row_pitch < bytes_per_row || src.len() < required_src {
        return false;
    }
    let dst = &mut dst[..dst_len];
    if src_row_pitch == bytes_per_row {
        dst.copy_from_slice(&src[..dst_len]);
    } else {
        for y in 0..height as usize {
            let s = y * src_row_pitch;
            let d = y * bytes_per_row;
            dst[d..d + bytes_per_row].copy_from_slice(&src[s..s + bytes_per_row]);
        }
    }
    true
}

/// Copy one clipped dirty rectangle from a staging buffer that contains only
/// that rectangle (`src` is `rect.width x rect.height`, with `src_row_pitch`)
/// into the full compact frame at `dst`'s `(rect.x, rect.y)`.
///
/// Returns `false` without panicking when the rectangle is out of bounds or
/// either buffer is too short. Pixels outside the rectangle are never touched.
pub fn copy_rect_rows(
    dst: &mut [u8],
    frame_width: u32,
    frame_height: u32,
    rect: ClipRect,
    src: &[u8],
    src_row_pitch: usize,
) -> bool {
    if rect.width == 0 || rect.height == 0 {
        return true;
    }
    let Some(right) = rect.x.checked_add(rect.width) else {
        return false;
    };
    let Some(bottom) = rect.y.checked_add(rect.height) else {
        return false;
    };
    if right > frame_width || bottom > frame_height {
        return false;
    }
    let Some(bytes_per_row) = (rect.width as usize).checked_mul(4) else {
        return false;
    };
    let Some(dst_row_bytes) = (frame_width as usize).checked_mul(4) else {
        return false;
    };
    let Some(dst_len) = dst_row_bytes.checked_mul(frame_height as usize) else {
        return false;
    };
    let Some(required_src) = src_row_pitch
        .checked_mul(rect.height as usize - 1)
        .and_then(|v| v.checked_add(bytes_per_row))
    else {
        return false;
    };
    if dst.len() < dst_len || src_row_pitch < bytes_per_row || src.len() < required_src {
        return false;
    }
    for y in 0..rect.height as usize {
        let s = y * src_row_pitch;
        let d = (rect.y as usize + y) * dst_row_bytes + rect.x as usize * 4;
        dst[d..d + bytes_per_row].copy_from_slice(&src[s..s + bytes_per_row]);
    }
    true
}

/// Two-slot reusable BGRA frame buffer pool.
///
/// A slot is written only while the pool is its sole `Arc` owner, so a buffer
/// that a consumer still holds (e.g. during a slow shared-memory publish) is
/// never mutated underneath it. Normally the two slots alternate and no
/// allocation happens after the first frame of a given resolution; if readers
/// pin both slots the next acquisition replaces one with fresh storage instead
/// of tearing a frame. Storage is only (re)allocated when width/height changes
/// or when every slot is pinned.
pub struct FrameBufferPool {
    width: u32,
    height: u32,
    slots: [Option<Arc<Vec<u8>>>; 2],
    next_slot: usize,
    current: Option<usize>,
    has_frame: bool,
}

impl FrameBufferPool {
    pub fn new() -> Self {
        Self {
            width: 0,
            height: 0,
            slots: [None, None],
            next_slot: 0,
            current: None,
            has_frame: false,
        }
    }

    /// Size of the last published frame, or `None` before the first frame /
    /// after invalidation.
    pub fn previous_size(&self) -> Option<(u32, u32)> {
        if self.has_frame {
            Some((self.width, self.height))
        } else {
            None
        }
    }

    /// Borrow the current immutable pixel handle (used by empty-dirty skips).
    pub fn current(&self) -> Option<Arc<Vec<u8>>> {
        self.current
            .and_then(|index| self.slots[index].as_ref().cloned())
    }

    /// Select the slot to write for a `width x height` frame. A size change
    /// drops both slots so the next copy is a full reallocation; otherwise a
    /// slot that the pool alone owns is reused. Never returns a slot whose
    /// buffer a consumer still holds.
    pub fn acquire(&mut self, width: u32, height: u32) -> usize {
        if self.width != width || self.height != height {
            self.width = width;
            self.height = height;
            self.slots = [None, None];
            self.next_slot = 0;
            self.current = None;
            self.has_frame = false;
        }
        let Some(expected) = checked_capture_frame_bytes(width, height) else {
            // Fail closed without panicking or attempting an oversized allocation.
            // No valid caller reaches `copy_full_frame` with this zero-length
            // sentinel: both copy helpers reject it because dst.len() < dst_len.
            self.width = width;
            self.height = height;
            self.slots = [Some(Arc::new(Vec::new())), None];
            self.next_slot = 1;
            self.current = None;
            self.has_frame = false;
            return 0;
        };
        for step in 0..2 {
            let index = (self.next_slot + step) % 2;
            let available = match &self.slots[index] {
                None => true,
                Some(slot) => Arc::strong_count(slot) == 1 && slot.len() == expected,
            };
            if available {
                if self.slots[index].is_none() {
                    self.slots[index] = Some(Arc::new(vec![0u8; expected]));
                }
                self.next_slot = 1 - index;
                return index;
            }
        }
        // Both slots are pinned by readers (or a stale size): replace one.
        let index = self.next_slot;
        self.slots[index] = Some(Arc::new(vec![0u8; expected]));
        if self.current == Some(index) {
            self.current = None;
        }
        self.next_slot = 1 - index;
        index
    }

    /// Acquire the buffer for a `CopyPlan::Rects` frame. The dirty-rect path
    /// must start from the previous frame's pixels, never a zeroed or stale
    /// alternating slot. If the pool solely owns the current buffer (no reader
    /// snapshot is alive), reuse it in place and leave untouched pixels intact.
    /// Otherwise take a private slot, copy the complete previous frame into it
    /// with `copy_from_slice`, then let the caller apply `copy_rect_rows`; a
    /// reader holding the previous `Arc` therefore sees an unchanged snapshot.
    pub fn acquire_for_rects(&mut self, width: u32, height: u32) -> usize {
        let Some(expected) = checked_capture_frame_bytes(width, height) else {
            return self.acquire(width, height);
        };
        if self.previous_size() == Some((width, height)) {
            if let Some(current) = self.current {
                let slot = self.slots[current].as_ref();
                if slot.is_some_and(|slot| slot.len() == expected && Arc::strong_count(slot) == 1) {
                    self.next_slot = 1 - current;
                    return current;
                }
                if slot.is_some_and(|slot| slot.len() == expected) {
                    let destination = self.acquire(width, height);
                    debug_assert_ne!(destination, current, "a pinned current slot must not be handed out");
                    let previous = self.slots[current]
                        .as_ref()
                        .expect("current slot exists after the length check")
                        .clone();
                    self.writable(destination).copy_from_slice(previous.as_slice());
                    return destination;
                }
            }
        }
        self.acquire(width, height)
    }

    /// Mutable view of an acquired slot's compact BGRA pixels.
    pub fn writable(&mut self, slot: usize) -> &mut [u8] {
        let buffer = self.slots[slot]
            .as_mut()
            .expect("acquire must be called before writable");
        Arc::get_mut(buffer)
            .expect("acquired slot must be uniquely owned by the pool")
            .as_mut_slice()
    }

    /// Publish an acquired slot as the current frame and return its immutable
    /// `Arc` handle (cheap clone for `WindowFrame::bgra`).
    pub fn publish(&mut self, slot: usize) -> Arc<Vec<u8>> {
        let pixels = self.slots[slot]
            .as_ref()
            .expect("publish requires an acquired slot")
            .clone();
        self.current = Some(slot);
        self.has_frame = true;
        pixels
    }

    /// Force the next frame to take the full-copy path (used after a partially
    /// written buffer could not be completed).
    pub fn invalidate(&mut self) {
        self.current = None;
        self.has_frame = false;
    }
}

impl Default for FrameBufferPool {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(windows)]
mod platform {
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::{Arc, Mutex};
    use std::time::Duration;

    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::IsWindow;
    use windows_capture::capture::{Context, GraphicsCaptureApiHandler};
    use windows_capture::frame::Frame;
    use windows_capture::graphics_capture_api::InternalCaptureControl;
    use windows_capture::settings::{
        ColorFormat, CursorCaptureSettings, DirtyRegionSettings, DrawBorderSettings,
        MinimumUpdateIntervalSettings, SecondaryWindowSettings, Settings,
    };
    use windows_capture::window::Window;

    type BoxError = Box<dyn std::error::Error + Send + Sync>;

    pub struct WindowFrame {
        pub width: u32,
        pub height: u32,
        pub bgra: Arc<Vec<u8>>,
        pub frame_seq: u64,
        pub captured_at_ms: u64,
    }

    struct WindowCaptureHandler {
        state: Arc<WindowCaptureState>,
        pool: super::FrameBufferPool,
        tile_field: crate::tile_field::TileField,
    }

    pub struct WindowCaptureState {
        pub latest: Mutex<Option<WindowFrame>>,
        pub frame_seq: AtomicU64,
        /// #374 P-2: split staging readback vs CPU tile stats/hash timings from latest frame.
        pub last_tile_timings: Mutex<Option<crate::tile_field::TileUpdateTimings>>,
    }

    impl GraphicsCaptureApiHandler for WindowCaptureHandler {
        type Flags = Arc<WindowCaptureState>;
        type Error = BoxError;

        fn new(ctx: Context<Self::Flags>) -> Result<Self, Self::Error> {
            Ok(Self {
                state: ctx.flags,
                pool: super::FrameBufferPool::new(),
                tile_field: crate::tile_field::TileField::new(0, 0),
            })
        }

        fn on_frame_arrived(
            &mut self,
            frame: &mut Frame,
            _capture_control: InternalCaptureControl,
        ) -> Result<(), Self::Error> {
            let width = frame.width();
            let height = frame.height();
            if width == 0 || height == 0 {
                return Ok(());
            }
            if super::checked_capture_frame_bytes(width, height).is_none() {
                // Malformed/oversized WGC frames must not reach the pool.
                self.pool.invalidate();
                return Ok(());
            }

            // WGC `ReportOnly` mode (configured below) updates only dirty
            // rectangles of the frame texture. Composite those onto the
            // previous pooled frame; fall back to a full copy when the dirty
            // regions cannot be queried.
            let dirty: Option<Vec<super::DirtyRect>> = match frame.dirty_regions() {
                Ok(regions) => Some(
                    regions
                        .into_iter()
                        .map(|r| super::DirtyRect {
                            x: r.x,
                            y: r.y,
                            width: r.width,
                            height: r.height,
                        })
                        .collect(),
                ),
                Err(_) => None,
            };
            let plan = match dirty.as_deref() {
                Some(regions) => {
                    super::decide_copy_plan(self.pool.previous_size(), width, height, regions)
                }
                None => super::CopyPlan::Full,
            };

            match plan {
                super::CopyPlan::Skip => {
                    // No pixel changed: keep the pooled buffer and only bump
                    // the frame metadata so consumers see a fresh frame.
                    let Some(pixels) = self.pool.current() else {
                        return Ok(());
                    };
                    let seq = self.state.frame_seq.fetch_add(1, Ordering::Relaxed) + 1;
                    if let Ok(mut latest) = self.state.latest.lock() {
                        *latest = Some(WindowFrame {
                            width,
                            height,
                            bgra: pixels,
                            frame_seq: seq,
                            captured_at_ms: crate::overlay::now_ms(),
                        });
                    }
                    return Ok(());
                }
                super::CopyPlan::Full => {
                    let slot = self.pool.acquire(width, height);
                    // Copy the mapped staging buffer once, honoring the real
                    // D3D row pitch (issue #93). `as_nopadding_buffer` compacted
                    // a padded frame into a temporary Vec and `to_vec` copied it
                    // a second time.
                    let readback_start = std::time::Instant::now();
                    let copied = match frame.buffer() {
                        Ok(mut buffer) => {
                            let row_pitch = buffer.row_pitch() as usize;
                            let raw = buffer.as_raw_buffer();
                            super::copy_full_frame(
                                self.pool.writable(slot),
                                width,
                                height,
                                raw,
                                row_pitch,
                            )
                        }
                        Err(_) => false,
                    };
                    let staging_readback_us = readback_start.elapsed().as_micros() as u64;
                    if !copied {
                        // Keep the previous published frame intact; invalidate
                        // so the next frame does a full copy.
                        self.pool.invalidate();
                        return Ok(());
                    }
                    self.publish_frame(slot, width, height, &[], staging_readback_us);
                }
                super::CopyPlan::Rects(rects) => {
                    let slot = self.pool.acquire_for_rects(width, height);
                    let readback_start = std::time::Instant::now();
                    let mut copied = true;
                    for rect in &rects {
                        match frame.buffer_crop(
                            rect.x,
                            rect.y,
                            rect.x + rect.width,
                            rect.y + rect.height,
                        ) {
                            Ok(mut crop) => {
                                let row_pitch = crop.row_pitch() as usize;
                                let raw = crop.as_raw_buffer();
                                if !super::copy_rect_rows(
                                    self.pool.writable(slot),
                                    width,
                                    height,
                                    *rect,
                                    raw,
                                    row_pitch,
                                ) {
                                    copied = false;
                                    break;
                                }
                            }
                            Err(_) => {
                                copied = false;
                                break;
                            }
                        }
                    }
                    let staging_readback_us = readback_start.elapsed().as_micros() as u64;
                    if !copied {
                        self.pool.invalidate();
                        return Ok(());
                    }
                    let dirty_slice = dirty.as_deref().unwrap_or(&[]);
                    self.publish_frame(slot, width, height, dirty_slice, staging_readback_us);
                }
            }
            Ok(())
        }
    }

    impl WindowCaptureHandler {
        /// Bump `frame_seq`, update T0 `TileField` with split readback/CPU timings,
        /// publish the acquired slot, and swap the latest frame under the lock.
        fn publish_frame(
            &mut self,
            slot: usize,
            width: u32,
            height: u32,
            dirty_rects: &[super::DirtyRect],
            staging_readback_us: u64,
        ) {
            let seq = self.state.frame_seq.fetch_add(1, Ordering::Relaxed) + 1;
            let now_ms = crate::overlay::now_ms();
            let bgra = self.pool.publish(slot);
            self.tile_field.resize(width, height);
            let timings = self.tile_field.update_bgra_frame(
                bgra.as_ref(),
                (width as usize).saturating_mul(4),
                dirty_rects,
                staging_readback_us,
                false,
                now_ms,
            );
            if let Ok(mut last_t) = self.state.last_tile_timings.lock() {
                *last_t = Some(timings);
            }
            if let Ok(mut latest) = self.state.latest.lock() {
                *latest = Some(WindowFrame {
                    width,
                    height,
                    bgra,
                    frame_seq: seq,
                    captured_at_ms: now_ms,
                });
            }
        }
    }

    struct ActiveCapture {
        hwnd: isize,
        state: Arc<WindowCaptureState>,
        stop: Box<dyn FnOnce() + Send>,
    }

    static ACTIVE: std::sync::OnceLock<Mutex<Option<ActiveCapture>>> = std::sync::OnceLock::new();

    fn active_slot() -> &'static Mutex<Option<ActiveCapture>> {
        ACTIVE.get_or_init(|| Mutex::new(None))
    }

    /// Starts (or retargets) the occludable-window capture session. Only one
    /// window session runs at a time — the daemon's monitor-wide capture owns
    /// the general case; this is the targeted occlusion-immune channel.
    pub fn ensure_window_capture(hwnd: isize) -> Result<Arc<WindowCaptureState>, String> {
        if hwnd == 0
            || unsafe {
                !IsWindow(Some(HWND(hwnd as *mut core::ffi::c_void))).as_bool()
            }
        {
            return Err(format!("window capture target {hwnd:#x} is not a valid window"));
        }
        let mut guard = active_slot()
            .lock()
            .map_err(|_| "window capture slot poisoned".to_string())?;
        if let Some(active) = guard.as_ref() {
            if active.hwnd == hwnd {
                return Ok(active.state.clone());
            }
        }
        // Retarget: stop the previous session.
        if let Some(active) = guard.take() {
            if let Ok(mut latest) = active.state.latest.lock() {
                *latest = None;
            }
            (active.stop)();
        }
        // Exact hwnd binding (issue #93): title substring matching could capture the
        // wrong window entirely whenever any browser tab shared the substring.
        let window = Window::from_raw_hwnd(hwnd as *mut core::ffi::c_void);
        let state = Arc::new(WindowCaptureState {
            latest: Mutex::new(None),
            frame_seq: AtomicU64::new(0),
            last_tile_timings: Mutex::new(None),
        });
        let settings = Settings::new(
            window,
            CursorCaptureSettings::WithoutCursor,
            DrawBorderSettings::WithoutBorder,
            SecondaryWindowSettings::Include,
            // Throttle occluded-window frames to ~10fps (issue #93): the channel feeds
            // periodic AI/perception reads, not a live mirror; full refresh-rate copies
            // waste bandwidth for no visible benefit.
            MinimumUpdateIntervalSettings::Custom(Duration::from_millis(100)),
            DirtyRegionSettings::ReportOnly,
            ColorFormat::Bgra8,
            state.clone(),
        );
        let control = WindowCaptureHandler::start_free_threaded(settings)
            .map_err(|err| format!("window capture session failed to start: {err}"))?;
        *guard = Some(ActiveCapture {
            hwnd,
            state: state.clone(),
            stop: Box::new(move || {
                if let Err(err) = control.stop() {
                    tracing::warn!(error = ?err, "window capture stop failed");
                }
            }),
        });
        Ok(state)
    }

    /// Latest frame for the active window capture, if any.
    pub fn latest_window_frame(hwnd: isize) -> Result<Option<WindowFrame>, String> {
        let state = ensure_window_capture(hwnd)?;
        let latest = state
            .latest
            .lock()
            .map_err(|_| "window capture frame lock poisoned".to_string())?;
        Ok(latest.as_ref().map(|frame| WindowFrame {
            width: frame.width,
            height: frame.height,
            bgra: frame.bgra.clone(),
            frame_seq: frame.frame_seq,
            captured_at_ms: frame.captured_at_ms,
        }))
    }

    pub fn shutdown_window_capture() {
        if let Ok(mut guard) = active_slot().lock() {
            if let Some(active) = guard.take() {
                // Release the captured frame and stop the WGC session together so a
                // daemon shutdown never leaves a stale multi-MB frame resident (issue #93).
                if let Ok(mut latest) = active.state.latest.lock() {
                    *latest = None;
                }
                (active.stop)();
            }
        }
    }
}

#[cfg(windows)]
pub use platform::{latest_window_frame, shutdown_window_capture};

#[cfg(not(windows))]
pub fn latest_window_frame(
    _hwnd: isize,
) -> Result<Option<()>, String> {
    Err("window capture requires Windows".into())
}

#[cfg(not(windows))]
pub fn shutdown_window_capture() {}

#[cfg(test)]
mod tests {
    use super::*;

    fn dr(x: i32, y: i32, width: i32, height: i32) -> DirtyRect {
        DirtyRect { x, y, width, height }
    }

    fn cr(x: u32, y: u32, width: u32, height: u32) -> ClipRect {
        ClipRect { x, y, width, height }
    }

    #[test]
    fn first_frame_is_always_a_full_copy() {
        assert_eq!(decide_copy_plan(None, 64, 48, &[]), CopyPlan::Full);
        assert_eq!(
            decide_copy_plan(None, 64, 48, &[dr(0, 0, 1, 1)]),
            CopyPlan::Full
        );
    }

    #[test]
    fn size_change_forces_a_full_copy() {
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 49, &[]),
            CopyPlan::Full
        );
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 65, 48, &[]),
            CopyPlan::Full
        );
        // Even a tiny dirty rect cannot use the old-size pixels.
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 32, 24, &[dr(0, 0, 1, 1)]),
            CopyPlan::Full
        );
    }

    #[test]
    fn empty_or_fully_clipped_dirty_regions_skip_pixel_copy() {
        assert_eq!(decide_copy_plan(Some((64, 48)), 64, 48, &[]), CopyPlan::Skip);
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &[dr(-20, -20, 5, 5)]),
            CopyPlan::Skip
        );
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &[dr(64, 0, 5, 5)]),
            CopyPlan::Skip
        );
        assert_eq!(
            decide_copy_plan(
                Some((64, 48)),
                64,
                48,
                &[dr(10, 10, 0, 5), dr(10, 10, 5, -1)]
            ),
            CopyPlan::Skip
        );
    }

    #[test]
    fn small_dirty_area_copies_only_the_clipped_rectangles() {
        let regions = [dr(2, 3, 4, 5), dr(60, 40, 4, 8)];
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &regions),
            CopyPlan::Rects(vec![cr(2, 3, 4, 5), cr(60, 40, 4, 8)])
        );
    }

    #[test]
    fn dirty_area_threshold_is_forty_percent() {
        // 64x48 = 3072 pixels. 64x19 = 1216 (39.58%) -> rects; 64x20 = 1280
        // (41.67%) -> full.
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &[dr(0, 0, 64, 19)]),
            CopyPlan::Rects(vec![cr(0, 0, 64, 19)])
        );
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &[dr(0, 0, 64, 20)]),
            CopyPlan::Full
        );
        // Exactly 40% (50x80 = 4000 px, dirty 20x80 = 1600) is already full.
        assert_eq!(
            decide_copy_plan(Some((50, 80)), 50, 80, &[dr(0, 0, 20, 80)]),
            CopyPlan::Full
        );
        assert_eq!(
            decide_copy_plan(Some((50, 80)), 50, 80, &[dr(0, 0, 19, 80)]),
            CopyPlan::Rects(vec![cr(0, 0, 19, 80)])
        );
        // Summed dirty area across several rectangles also triggers fallback.
        let split = [dr(0, 0, 32, 48), dr(32, 0, 32, 20)];
        assert_eq!(
            decide_copy_plan(Some((64, 48)), 64, 48, &split),
            CopyPlan::Full
        );
    }

    #[test]
    fn clip_dirty_rects_handles_negative_and_out_of_bounds_rects() {
        let clipped = clip_dirty_rects(
            100,
            40,
            &[
                dr(-10, -5, 30, 20),
                dr(90, 30, 50, 50),
                dr(120, 0, 5, 5),
                dr(10, 10, 0, 5),
                dr(10, 10, 5, -1),
            ],
        );
        assert_eq!(clipped, vec![cr(0, 0, 20, 15), cr(90, 30, 10, 10)]);

        // The 40% decision must use clipped area, not the raw WGC rectangle.
        assert_eq!(
            decide_copy_plan(Some((100, 100)), 100, 100, &[dr(-90, 0, 190, 30)]),
            CopyPlan::Rects(vec![cr(0, 0, 100, 30)])
        );
    }

    #[test]
    fn copy_full_frame_honors_row_pitch_and_rejects_short_buffers() {
        let (width, height, pitch) = (3u32, 2u32, 16usize);
        let mut src = vec![0u8; pitch * height as usize];
        for i in 0..12usize {
            src[i] = i as u8;
            src[pitch + i] = (100 + i) as u8;
        }
        let mut dst = vec![0xFFu8; 24];
        assert!(copy_full_frame(&mut dst, width, height, &src, pitch));
        assert_eq!(&dst[..12], &src[..12]);
        assert_eq!(&dst[12..], &src[pitch..pitch + 12]);

        assert!(!copy_full_frame(&mut dst, width, height, &src[..20], pitch));
        assert!(!copy_full_frame(&mut dst[..23], width, height, &src, pitch));
    }

    #[test]
    fn copy_rect_rows_only_writes_inside_the_clipped_rectangle() {
        // 4x2 frame = 32 bytes; source is a 2x1 crop with 12-byte row pitch.
        let mut dst = vec![0xEEu8; 4 * 2 * 4];
        let mut src = vec![0u8; 12];
        src[..8].copy_from_slice(&[1, 2, 3, 4, 5, 6, 7, 8]);
        let rect = cr(1, 1, 2, 1);
        assert!(copy_rect_rows(&mut dst, 4, 2, rect, &src, 12));

        assert_eq!(&dst[..16], &[0xEEu8; 16], "row 0 must be untouched");
        assert_eq!(&dst[16..20], &[0xEEu8; 4], "row 1 x=0 untouched");
        assert_eq!(&dst[20..28], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(&dst[28..32], &[0xEEu8; 4], "row 1 x=3 untouched");

        // A single-row crop only needs its first 8 bytes (pitch padding is unused).
        assert!(copy_rect_rows(&mut dst, 4, 2, rect, &src[..9], 12));
        assert_eq!(&dst[20..28], &[1, 2, 3, 4, 5, 6, 7, 8]);

        let snapshot = dst.clone();
        assert!(!copy_rect_rows(&mut dst, 4, 2, cr(3, 1, 2, 1), &src, 12));
        assert!(!copy_rect_rows(&mut dst, 4, 2, cr(0, 0, 2, 1), &src[..7], 12));
        assert_eq!(dst, snapshot, "failed copies must not modify the frame");
    }

    #[test]
    fn pool_alternates_two_reused_buffers_across_frames() {
        let mut pool = FrameBufferPool::new();
        assert_eq!(pool.previous_size(), None);
        assert!(pool.current().is_none());

        let mut ptrs = Vec::new();
        for i in 0..6u8 {
            let slot = pool.acquire(8, 8);
            let dst = pool.writable(slot);
            assert_eq!(dst.len(), 8 * 8 * 4);
            dst.fill(i);
            let pixels = pool.publish(slot);
            assert_eq!(pixels.len(), 8 * 8 * 4);
            assert_eq!(pixels[0], i);
            ptrs.push(Arc::as_ptr(&pixels));
            assert_eq!(pool.previous_size(), Some((8, 8)));
        }
        assert_eq!(ptrs[0], ptrs[2]);
        assert_eq!(ptrs[2], ptrs[4]);
        assert_eq!(ptrs[1], ptrs[3]);
        assert_eq!(ptrs[3], ptrs[5]);
        assert_ne!(ptrs[0], ptrs[1]);
    }

    #[test]
    fn pool_size_change_reallocates_and_forces_full_copy() {
        let mut pool = FrameBufferPool::new();
        let slot = pool.acquire(8, 8);
        pool.writable(slot).fill(7);
        let old = pool.publish(slot);

        assert_eq!(pool.previous_size(), Some((8, 8)));
        assert_eq!(
            decide_copy_plan(pool.previous_size(), 16, 8, &[dr(0, 0, 1, 1)]),
            CopyPlan::Full
        );
        let slot = pool.acquire(16, 8);
        assert_eq!(pool.writable(slot).len(), 16 * 8 * 4);
        assert_eq!(pool.previous_size(), None, "size change resets reuse state");
        pool.publish(slot);
        assert_eq!(pool.previous_size(), Some((16, 8)));

        // The old buffer is not reused after the dimension change.
        let slot = pool.acquire(16, 8);
        let fresh = pool.writable(slot).as_ptr() as usize;
        assert_ne!(fresh, old.as_ptr() as usize);
        pool.publish(slot);
        assert_eq!(old.len(), 8 * 8 * 4, "old snapshot stays intact");
    }

    #[test]
    fn pool_never_mutates_a_buffer_a_consumer_still_holds() {
        let mut pool = FrameBufferPool::new();
        let slot0 = pool.acquire(4, 4);
        pool.writable(slot0).fill(1);
        let held0 = pool.publish(slot0);

        let slot1 = pool.acquire(4, 4);
        assert_ne!(slot1, slot0);
        pool.writable(slot1).fill(2);
        let held1 = pool.publish(slot1);

        // Both slots are still referenced by callers: acquire must not hand out
        // either buffer for in-place mutation.
        let slot2 = pool.acquire(4, 4);
        let ptr2 = pool.writable(slot2).as_ptr() as usize;
        assert_ne!(ptr2, held0.as_ptr() as usize);
        assert_ne!(ptr2, held1.as_ptr() as usize);
        pool.writable(slot2).fill(3);
        assert!(held0.iter().all(|&b| b == 1));
        assert!(held1.iter().all(|&b| b == 2));
        assert!(pool.writable(slot2).iter().all(|&b| b == 3));
    }

    #[test]
    fn invalidate_forces_next_frame_to_copy_full() {
        let mut pool = FrameBufferPool::new();
        let slot = pool.acquire(8, 8);
        pool.writable(slot).fill(9);
        pool.publish(slot);
        pool.invalidate();
        assert_eq!(pool.previous_size(), None);
        assert!(pool.current().is_none());
        assert_eq!(decide_copy_plan(pool.previous_size(), 8, 8, &[]), CopyPlan::Full);
        let slot = pool.acquire(8, 8);
        pool.writable(slot).fill(4);
        let pixels = pool.publish(slot);
        assert!(pixels.iter().all(|&b| b == 4));
    }

    #[test]
    fn copy_plan_rects_preserves_outside_pixels_when_reusing_sole_current_buffer() {
        let mut pool = FrameBufferPool::new();
        let slot0 = pool.acquire(4, 4);
        let original_ptr = pool.writable(slot0).as_ptr() as usize;
        pool.writable(slot0).fill(0xAA);
        let _ = pool.publish(slot0); // no reader retains the snapshot
        assert_eq!(Arc::strong_count(pool.slots[slot0].as_ref().unwrap()), 1);

        let slot = pool.acquire_for_rects(4, 4);
        assert_eq!(slot, slot0, "sole-owned current buffer is reused in place");
        assert_eq!(pool.writable(slot).as_ptr() as usize, original_ptr);
        let src = vec![0x55u8; 2 * 2 * 4];
        assert!(copy_rect_rows(pool.writable(slot), 4, 4, cr(1, 1, 2, 2), &src, 8));
        let frame = pool.writable(slot);
        for y in 0..4usize {
            for x in 0..4usize {
                let inside = (1..3).contains(&x) && (1..3).contains(&y);
                let expected = if inside { 0x55 } else { 0xAA };
                let pixel = &frame[(y * 4 + x) * 4..(y * 4 + x) * 4 + 4];
                assert!(pixel.iter().all(|&b| b == expected), "pixel ({x},{y}) outside dirty rect changed");
            }
        }
        let published = pool.publish(slot);
        assert_eq!(published[(0 * 4 + 0) * 4], 0xAA);
        assert_eq!(published[(1 * 4 + 1) * 4], 0x55);
        assert_eq!(published[(3 * 4 + 3) * 4], 0xAA);
    }

    #[test]
    fn copy_plan_rects_never_mutates_an_externally_held_previous_snapshot() {
        let mut pool = FrameBufferPool::new();
        let slot0 = pool.acquire(4, 4);
        pool.writable(slot0).fill(0xAA);
        let held = pool.publish(slot0);

        let slot = pool.acquire_for_rects(4, 4);
        assert_ne!(slot, slot0, "a pinned current slot must not be mutated");
        assert!(pool.writable(slot).iter().all(|&b| b == 0xAA), "new slot is seeded from previous frame");
        let src = vec![0x55u8; 2 * 2 * 4];
        assert!(copy_rect_rows(pool.writable(slot), 4, 4, cr(1, 1, 2, 2), &src, 8));
        let next = pool.publish(slot);
        assert!(held.iter().all(|&b| b == 0xAA), "reader snapshot must remain completely unchanged");
        assert_eq!(next[0], 0xAA);
        assert_eq!(next[(1 * 4 + 1) * 4], 0x55);
        assert_eq!(next[(3 * 4 + 3) * 4], 0xAA);
        assert_ne!(Arc::as_ptr(&held), Arc::as_ptr(&next));
    }

    #[test]
    fn round106_frame_bytes_are_checked_capped_and_zero_dimensions_rejected() {
        assert_eq!(checked_capture_frame_bytes(0, 1), None);
        assert_eq!(checked_capture_frame_bytes(1, 0), None);
        assert_eq!(checked_capture_frame_bytes(1, 1), Some(4));
        assert_eq!(checked_capture_frame_bytes(3840, 2160), Some(33_177_600));
        assert_eq!(checked_capture_frame_bytes(u32::MAX, u32::MAX), None);
        assert_eq!(checked_capture_frame_bytes(131_072, 1024), Some(MAX_CAPTURE_FRAME_BYTES));
        assert_eq!(checked_capture_frame_bytes(131_073, 1024), None);
        assert_eq!(checked_capture_frame_bytes(16_384, 16_384), None);

        let mut pool = FrameBufferPool::new();
        let slot = pool.acquire(u32::MAX, u32::MAX);
        assert!(pool.writable(slot).is_empty(), "overflowing geometry must not allocate");
        assert!(pool.previous_size().is_none());
        let slot = pool.acquire_for_rects(u32::MAX, u32::MAX);
        assert!(pool.writable(slot).is_empty());
        let slot = pool.acquire(16_384, 16_384);
        assert!(pool.writable(slot).is_empty());
        // A later valid frame recovers normally from the fail-closed state.
        let slot = pool.acquire(2, 2);
        assert_eq!(pool.writable(slot).len(), 16);
        pool.writable(slot).fill(7);
        let published = pool.publish(slot);
        assert_eq!(published.len(), 16);
        assert_eq!(pool.previous_size(), Some((2, 2)));
    }

    #[test]
    fn round106_copy_helpers_reject_short_pitch_and_geometry_overflow_without_writes() {
        let mut dst = vec![0xAAu8; 4 * 2 * 4];
        let snapshot = dst.clone();
        let src = vec![0x11u8; 32];
        assert!(!copy_full_frame(&mut dst, 4, 2, &src, 15));
        assert!(!copy_full_frame(&mut dst, 4, 2, &src[..16], 16));
        assert!(!copy_full_frame(&mut dst, u32::MAX, u32::MAX, &[], 4));
        assert!(!copy_rect_rows(&mut dst, 4, 2, cr(1, 1, 2, 1), &src[..7], 8));
        assert!(!copy_rect_rows(&mut dst, 4, 2, cr(u32::MAX, 0, 1, 1), &src, 8));
        assert!(!copy_rect_rows(&mut dst, 4, 2, cr(1, 0, u32::MAX, 1), &src, 8));
        assert_eq!(dst, snapshot, "failed copies must not modify the destination");
        assert!(copy_full_frame(&mut dst, 4, 2, &src, 16));
        assert!(dst.iter().all(|&byte| byte == 0x11));

        let extreme = [dr(i32::MIN, i32::MIN, i32::MAX, i32::MAX)];
        assert!(clip_dirty_rects(100, 100, &extreme).is_empty());
        let giant = [dr(-100, -100, i32::MAX, i32::MAX)];
        assert_eq!(clip_dirty_rects(100, 100, &giant), vec![cr(0, 0, 100, 100)]);
        assert_eq!(decide_copy_plan(Some((100, 100)), 100, 100, &giant), CopyPlan::Full);
        assert_eq!(decide_copy_plan(Some((0, 0)), 0, 0, &giant), CopyPlan::Skip);
    }
}
