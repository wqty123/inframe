//! M2-2: Windows.Graphics.Capture (WGC) frame acquisition + GPU dirty-tile tracking.
//!
//! Pipeline (Windows):
//! 1. A D3D11 device (hardware, WARP fallback) is created once and wrapped as the
//!    WinRT `IDirect3DDevice` shared by WGC and the compute shader.
//! 2. A `GraphicsCaptureItem` is created for an HWND or HMONITOR through
//!    `IGraphicsCaptureItemInterop`; a free-threaded `Direct3D11CaptureFramePool`
//!    (2 buffers, BGRA8) plus a `GraphicsCaptureSession` are started on it.
//!    Capturing inframe's own overlay is safe because the overlay window uses
//!    `WDA_EXCLUDEFROMCAPTURE` (see [`crate::overlay_dcomp`]).
//! 3. Every polled frame is copied into a GPU texture, then `dirty_tile_ncc.hlsl`
//!    is dispatched as a `cs_5_0` compute shader comparing the previous vs current
//!    frame in 16x16 tiles. The dirty tile bitmask is read back through a staging
//!    buffer and merged into dirty bounding boxes ([`DirtyRect`]).
//!
//! Fail-closed rules:
//! * Windows builds below [`MIN_WINDOWS_BUILD_FOR_WGC`] are rejected before any GPU
//!   call ([`CaptureError::UnsupportedWindowsBuild`]).
//! * Dimensions are validated against [`MAX_CAPTURE_DIMENSION`]; NCC thresholds must
//!   be finite and within `(0.0, 1.0]`.
//! * Missing/truncated bitmask words are treated as dirty, never clean.
//! * Frame content-size changes (DPI / window resize) recreate the frame pool and
//!   all GPU resources; the old resources are never reused with stale dimensions.
//! * The previous frame is only advanced after a successful dispatch + readback, so
//!   a failed frame is re-compared on the next poll instead of being silently lost.
//!
//! Note: the pure tile-mask/rectangle logic is compiled and unit-tested on every
//! platform; the WGC/D3D11 wiring is compiled on Windows and exercised by tests
//! that create a real D3D11 device and run the real compute shader.

use std::fmt;

/// Edge length (pixels) of a dirty tile; must match `[numthreads(16, 16, 1)]`
/// in `shaders/dirty_tile_ncc.hlsl`.
pub const TILE_SIZE: u32 = 16;
/// Default NCC threshold below which a tile is considered dirty.
pub const DEFAULT_NCC_DIRTY_THRESHOLD: f32 = 0.96;
/// Windows 10 version 1803 (build 17134) is the first release with
/// `Windows.Graphics.Capture`.
pub const MIN_WINDOWS_BUILD_FOR_WGC: u32 = 17_134;
/// Upper bound for capture width/height (16K), keeping GPU allocations bounded.
pub const MAX_CAPTURE_DIMENSION: u32 = 16_384;
/// Number of frame-pool buffers. Two buffers let WGC write the next frame while
/// the compute pass reads the previous one.
pub const FRAME_POOL_BUFFER_COUNT: i32 = 2;
/// HLSL source compiled at runtime via `D3DCompile` and the `Windows.Graphics.Capture`
/// activation class name.
pub const DIRTY_TILE_SHADER_SOURCE: &str = include_str!("../shaders/dirty_tile_ncc.hlsl");
pub const GRAPHICS_CAPTURE_ITEM_CLASS: &str = "Windows.Graphics.Capture.GraphicsCaptureItem";
pub const DIRTY_TILE_COMPUTE_ENTRY: &str = "CSMain";
pub const DIRTY_TILE_COMPUTE_PROFILE: &str = "cs_5_0";

/// Rectangle in frame pixel coordinates.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirtyRect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl DirtyRect {
    pub fn is_empty(&self) -> bool {
        self.width == 0 || self.height == 0
    }
}

/// Metadata emitted over IPC v1 for each captured frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CapturedFrameMeta {
    pub frame_seq: u64,
    pub timestamp_qpc_us: u64,
    pub width: u32,
    pub height: u32,
    pub dirty_rects: Vec<DirtyRect>,
}

/// Typed failures of the WGC dirty-tile pipeline.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CaptureError {
    UnsupportedWindowsBuild(u32),
    InvalidConfig(String),
    UnsupportedPlatform,
    DeviceCreation(String),
    WinRtDeviceCreation(String),
    CaptureItemCreation(String),
    FramePoolCreation(String),
    SessionCreation(String),
    SessionStart(String),
    ShaderCompile(String),
    ShaderCreation(String),
    ResourceCreation(String),
    FrameAccess(String),
    Readback(String),
    NotStarted,
}

impl fmt::Display for CaptureError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CaptureError::UnsupportedWindowsBuild(build) => write!(
                f,
                "Windows build {build} < {MIN_WINDOWS_BUILD_FOR_WGC}: Windows.Graphics.Capture is unavailable"
            ),
            CaptureError::InvalidConfig(reason) => write!(f, "invalid capture configuration: {reason}"),
            CaptureError::UnsupportedPlatform => {
                write!(f, "Windows.Graphics.Capture is only available on Windows")
            }
            CaptureError::DeviceCreation(detail) => write!(f, "D3D11 device creation failed: {detail}"),
            CaptureError::WinRtDeviceCreation(detail) => {
                write!(f, "WinRT IDirect3DDevice creation failed: {detail}")
            }
            CaptureError::CaptureItemCreation(detail) => {
                write!(f, "GraphicsCaptureItem creation failed: {detail}")
            }
            CaptureError::FramePoolCreation(detail) => {
                write!(f, "Direct3D11CaptureFramePool creation failed: {detail}")
            }
            CaptureError::SessionCreation(detail) => {
                write!(f, "GraphicsCaptureSession configuration failed: {detail}")
            }
            CaptureError::SessionStart(detail) => {
                write!(f, "GraphicsCaptureSession::StartCapture failed: {detail}")
            }
            CaptureError::ShaderCompile(detail) => write!(f, "dirty_tile_ncc.hlsl compilation failed: {detail}"),
            CaptureError::ShaderCreation(detail) => write!(f, "compute shader creation failed: {detail}"),
            CaptureError::ResourceCreation(detail) => {
                write!(f, "dirty-tile GPU resource creation failed: {detail}")
            }
            CaptureError::FrameAccess(detail) => write!(f, "WGC frame texture access failed: {detail}"),
            CaptureError::Readback(detail) => write!(f, "dirty-tile mask readback failed: {detail}"),
            CaptureError::NotStarted => write!(f, "capture session has not been started"),
        }
    }
}

impl std::error::Error for CaptureError {}

/// Platform-independent WGC build guard (`Windows 10 1803` / build 17134).
pub fn is_wgc_supported_build(os_build_number: u32) -> bool {
    os_build_number >= MIN_WINDOWS_BUILD_FOR_WGC
}

/// Validated frame size + NCC threshold.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CaptureConfig {
    pub width: u32,
    pub height: u32,
    pub ncc_dirty_threshold: f32,
}

impl CaptureConfig {
    /// Creates a config with [`DEFAULT_NCC_DIRTY_THRESHOLD`] and validates it.
    pub fn new(width: u32, height: u32) -> Result<Self, CaptureError> {
        let config = Self {
            width,
            height,
            ncc_dirty_threshold: DEFAULT_NCC_DIRTY_THRESHOLD,
        };
        config.validate()?;
        Ok(config)
    }

    /// Builder-style threshold override; validation happens in [`Self::validate`].
    pub fn with_threshold(mut self, ncc_dirty_threshold: f32) -> Self {
        self.ncc_dirty_threshold = ncc_dirty_threshold;
        self
    }

    pub fn validate(&self) -> Result<(), CaptureError> {
        if self.width == 0 || self.height == 0 {
            return Err(CaptureError::InvalidConfig(format!(
                "capture size {}x{} must be positive",
                self.width, self.height
            )));
        }
        if self.width > MAX_CAPTURE_DIMENSION || self.height > MAX_CAPTURE_DIMENSION {
            return Err(CaptureError::InvalidConfig(format!(
                "capture size {}x{} exceeds maximum {}",
                self.width, self.height, MAX_CAPTURE_DIMENSION
            )));
        }
        if !self.ncc_dirty_threshold.is_finite()
            || self.ncc_dirty_threshold <= 0.0
            || self.ncc_dirty_threshold > 1.0
        {
            return Err(CaptureError::InvalidConfig(format!(
                "ncc_dirty_threshold {} must be finite and within (0.0, 1.0]",
                self.ncc_dirty_threshold
            )));
        }
        Ok(())
    }
}

/// Tile grid layout for a frame size.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TileGrid {
    pub width: u32,
    pub height: u32,
    pub tiles_x: u32,
    pub tiles_y: u32,
    /// Number of `u32` words in the dirty-tile bitmask.
    pub mask_words: u32,
}

impl TileGrid {
    pub fn for_frame(width: u32, height: u32) -> Result<Self, CaptureError> {
        CaptureConfig::new(width, height)?;
        let tiles_x = width.div_ceil(TILE_SIZE);
        let tiles_y = height.div_ceil(TILE_SIZE);
        let tile_count = tiles_x
            .checked_mul(tiles_y)
            .ok_or_else(|| CaptureError::InvalidConfig("tile count overflow".into()))?;
        Ok(Self {
            width,
            height,
            tiles_x,
            tiles_y,
            mask_words: tile_count.div_ceil(32),
        })
    }

    pub fn tile_count(&self) -> u32 {
        self.tiles_x * self.tiles_y
    }

    /// Bit position `(word index, bit mask)` of tile `(tx, ty)`.
    pub fn tile_bit(&self, tx: u32, ty: u32) -> (usize, u32) {
        let index = ty * self.tiles_x + tx;
        ((index >> 5) as usize, 1u32 << (index & 31))
    }

    /// Sets a tile bit (helper for tests and synthetic masks).
    pub fn mark_tile(&self, mask: &mut [u32], tx: u32, ty: u32) {
        let (word, bit) = self.tile_bit(tx, ty);
        if let Some(slot) = mask.get_mut(word) {
            *slot |= bit;
        }
    }

    /// True when tile `(tx, ty)` is dirty. Out-of-range coordinates and missing
    /// mask words fail closed (dirty).
    pub fn is_tile_dirty(&self, mask: &[u32], tx: u32, ty: u32) -> bool {
        if tx >= self.tiles_x || ty >= self.tiles_y {
            return true;
        }
        let (word, bit) = self.tile_bit(tx, ty);
        match mask.get(word) {
            Some(value) => (value & bit) != 0,
            None => true,
        }
    }

    /// Number of dirty tiles encoded in `mask` (only in-range tile indices count).
    pub fn dirty_tile_count(&self, mask: &[u32]) -> u32 {
        let mut count = 0;
        for ty in 0..self.tiles_y {
            for tx in 0..self.tiles_x {
                if self.is_tile_dirty(mask, tx, ty) {
                    count += 1;
                }
            }
        }
        count
    }

    /// Merges dirty tiles into pixel-space bounding boxes.
    ///
    /// Horizontal runs of dirty tiles are merged, and vertically adjacent runs with
    /// identical horizontal extent are coalesced into one rectangle. Rectangles are
    /// clamped to the frame bounds (edge tiles may be narrower/shorter than 16px)
    /// and returned sorted by `(y, x)`. Missing mask words are treated as dirty.
    pub fn dirty_rects(&self, mask: &[u32]) -> Vec<DirtyRect> {
        // (x0, x1, y0, y1) in tile coordinates, x1/y1 exclusive.
        let mut active: Vec<(u32, u32, u32, u32)> = Vec::new();
        let mut finished: Vec<(u32, u32, u32, u32)> = Vec::new();

        for ty in 0..self.tiles_y {
            let mut runs: Vec<(u32, u32)> = Vec::new();
            let mut tx = 0;
            while tx < self.tiles_x {
                if !self.is_tile_dirty(mask, tx, ty) {
                    tx += 1;
                    continue;
                }
                let start = tx;
                while tx < self.tiles_x && self.is_tile_dirty(mask, tx, ty) {
                    tx += 1;
                }
                runs.push((start, tx));
            }

            let mut next_active: Vec<(u32, u32, u32, u32)> = Vec::with_capacity(runs.len());
            for (x0, x1) in runs {
                if let Some(pos) = active.iter().position(|r| r.0 == x0 && r.1 == x1) {
                    let mut run = active.remove(pos);
                    run.3 = ty + 1;
                    next_active.push(run);
                } else {
                    next_active.push((x0, x1, ty, ty + 1));
                }
            }
            finished.append(&mut active);
            active = next_active;
        }
        finished.append(&mut active);

        let mut rects: Vec<DirtyRect> = finished
            .into_iter()
            .map(|(x0, x1, y0, y1)| self.tile_rect(x0, x1, y0, y1))
            .collect();
        rects.sort_by_key(|r| (r.y, r.x, r.height, r.width));
        rects
    }

    fn tile_rect(&self, x0: u32, x1: u32, y0: u32, y1: u32) -> DirtyRect {
        let px = x0 * TILE_SIZE;
        let py = y0 * TILE_SIZE;
        let right = (x1 * TILE_SIZE).min(self.width);
        let bottom = (y1 * TILE_SIZE).min(self.height);
        DirtyRect {
            x: px,
            y: py,
            width: right.saturating_sub(px),
            height: bottom.saturating_sub(py),
        }
    }
}

/// Constant buffer payload matching `cbuffer TileParams` in the HLSL shader
/// (`uint FrameWidth; uint FrameHeight; uint TilesX; float NccDirtyThreshold;`).
#[repr(C)]
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct TileParams {
    pub frame_width: u32,
    pub frame_height: u32,
    pub tiles_x: u32,
    pub ncc_dirty_threshold: f32,
}

impl TileParams {
    pub fn new(config: &CaptureConfig) -> Result<Self, CaptureError> {
        config.validate()?;
        let tiles_x = config.width.div_ceil(TILE_SIZE);
        Ok(Self {
            frame_width: config.width,
            frame_height: config.height,
            tiles_x,
            ncc_dirty_threshold: config.ncc_dirty_threshold,
        })
    }

    /// 16-byte little-endian GPU constant buffer image.
    pub fn to_bytes(&self) -> [u8; 16] {
        let mut bytes = [0u8; 16];
        bytes[0..4].copy_from_slice(&self.frame_width.to_le_bytes());
        bytes[4..8].copy_from_slice(&self.frame_height.to_le_bytes());
        bytes[8..12].copy_from_slice(&self.tiles_x.to_le_bytes());
        bytes[12..16].copy_from_slice(&self.ncc_dirty_threshold.to_le_bytes());
        bytes
    }
}

/// Captures target HWND or HMONITOR into a D3D11 texture pool without capturing
/// inframe's own `WDA_EXCLUDEFROMCAPTURE` overlay surface.
pub trait WgcCaptureSession {
    fn start_window_capture(&mut self, hwnd_raw: isize) -> Result<(), String>;
    fn start_monitor_capture(&mut self, hmonitor_raw: isize) -> Result<(), String>;
    fn poll_latest_frame(&mut self) -> Option<CapturedFrameMeta>;
    fn stop(&mut self);
}

#[cfg(windows)]
mod win {
    use super::*;
    use crate::watchdog::query_qpc;
    use windows::core::{Interface, HSTRING, PCSTR};
    use windows::Graphics::Capture::{
        Direct3D11CaptureFrame, Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
    };
    use windows::Graphics::DirectX::Direct3D11::{IDirect3DDevice, IDirect3DSurface};
    use windows::Graphics::DirectX::DirectXPixelFormat;
    use windows::Graphics::SizeInt32;
    use windows::Win32::Foundation::{HMODULE, HWND};
    use windows::Win32::Graphics::Direct3D::Fxc::{
        D3DCompile, D3DCOMPILE_ENABLE_STRICTNESS, D3DCOMPILE_OPTIMIZATION_LEVEL3,
    };
    use windows::Win32::Graphics::Direct3D::{
        ID3DBlob, ID3DInclude, D3D_FEATURE_LEVEL_11_0, D3D_FEATURE_LEVEL_11_1,
    };
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Buffer, ID3D11ComputeShader, ID3D11Device, ID3D11DeviceContext,
        ID3D11ShaderResourceView, ID3D11Texture2D, ID3D11UnorderedAccessView, D3D11_BIND_CONSTANT_BUFFER,
        D3D11_BIND_SHADER_RESOURCE, D3D11_BIND_UNORDERED_ACCESS, D3D11_BUFFER_DESC,
        D3D11_BUFFER_UAV, D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
        D3D11_MAP_READ, D3D11_RESOURCE_MISC_BUFFER_STRUCTURED, D3D11_SDK_VERSION, D3D11_SUBRESOURCE_DATA,
        D3D11_TEXTURE2D_DESC, D3D11_UNORDERED_ACCESS_VIEW_DESC, D3D11_UNORDERED_ACCESS_VIEW_DESC_0,
        D3D11_UAV_DIMENSION_BUFFER, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, D3D_DRIVER_TYPE_HARDWARE,
        D3D_DRIVER_TYPE_WARP,
    };
    use windows::Win32::Graphics::Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_FORMAT_UNKNOWN, DXGI_SAMPLE_DESC};
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::Graphics::Gdi::HMONITOR;
    use windows::Win32::System::WinRT::Direct3D11::{
        CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
    };
    use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;
    use windows::Win32::System::WinRT::{RoGetActivationFactory, RoInitialize, RO_INIT_MULTITHREADED};

    fn win_err(err: &windows::core::Error) -> String {
        format!("hresult=0x{:08x} ({err})", err.code().0)
    }

    fn ensure_winrt_initialized() {
        static INIT: std::sync::Once = std::sync::Once::new();
        INIT.call_once(|| unsafe {
            // RPC_E_CHANGED_MODE (already initialized with another apartment model) is fine.
            let _ = RoInitialize(RO_INIT_MULTITHREADED);
        });
    }

    fn qpc_timestamp_us() -> u64 {
        let (counter, frequency) = query_qpc();
        if frequency == 0 {
            return 0;
        }
        let micros = (counter as u128 * 1_000_000u128) / (frequency as u128);
        micros.min(u64::MAX as u128) as u64
    }

    fn blob_to_string(blob: &ID3DBlob) -> String {
        unsafe {
            let ptr = blob.GetBufferPointer() as *const u8;
            let len = blob.GetBufferSize();
            if ptr.is_null() || len == 0 {
                return String::new();
            }
            let bytes = std::slice::from_raw_parts(ptr, len);
            String::from_utf8_lossy(bytes).trim_matches('\0').trim().to_string()
        }
    }

    /// GPU resources for one frame size.
    struct ComputeResources {
        grid: TileGrid,
        prev_tex: ID3D11Texture2D,
        curr_tex: ID3D11Texture2D,
        srv_prev: ID3D11ShaderResourceView,
        srv_curr: ID3D11ShaderResourceView,
        mask_buffer: ID3D11Buffer,
        mask_uav: ID3D11UnorderedAccessView,
        staging_buffer: ID3D11Buffer,
        params_buffer: ID3D11Buffer,
        shader: ID3D11ComputeShader,
    }

    impl ComputeResources {
        unsafe fn create(device: &ID3D11Device, config: &CaptureConfig) -> Result<Self, CaptureError> {
            config.validate()?;
            let grid = TileGrid::for_frame(config.width, config.height)?;
            let params = TileParams::new(config)?;

            let shader = compile_dirty_tile_shader(device)?;

            let tex_desc = D3D11_TEXTURE2D_DESC {
                Width: grid.width,
                Height: grid.height,
                MipLevels: 1,
                ArraySize: 1,
                Format: DXGI_FORMAT_B8G8R8A8_UNORM,
                SampleDesc: DXGI_SAMPLE_DESC { Count: 1, Quality: 0 },
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_SHADER_RESOURCE.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
            };
            let mut prev_tex: Option<ID3D11Texture2D> = None;
            let mut curr_tex: Option<ID3D11Texture2D> = None;
            device
                .CreateTexture2D(&tex_desc, None, Some(&mut prev_tex))
                .map_err(|e| CaptureError::ResourceCreation(format!("prev texture: {}", win_err(&e))))?;
            device
                .CreateTexture2D(&tex_desc, None, Some(&mut curr_tex))
                .map_err(|e| CaptureError::ResourceCreation(format!("curr texture: {}", win_err(&e))))?;
            let prev_tex = prev_tex.ok_or_else(|| CaptureError::ResourceCreation("prev texture missing".into()))?;
            let curr_tex = curr_tex.ok_or_else(|| CaptureError::ResourceCreation("curr texture missing".into()))?;

            let mut srv_prev: Option<ID3D11ShaderResourceView> = None;
            let mut srv_curr: Option<ID3D11ShaderResourceView> = None;
            device
                .CreateShaderResourceView(&prev_tex, None, Some(&mut srv_prev))
                .map_err(|e| CaptureError::ResourceCreation(format!("prev SRV: {}", win_err(&e))))?;
            device
                .CreateShaderResourceView(&curr_tex, None, Some(&mut srv_curr))
                .map_err(|e| CaptureError::ResourceCreation(format!("curr SRV: {}", win_err(&e))))?;
            let srv_prev = srv_prev.ok_or_else(|| CaptureError::ResourceCreation("prev SRV missing".into()))?;
            let srv_curr = srv_curr.ok_or_else(|| CaptureError::ResourceCreation("curr SRV missing".into()))?;

            let mask_bytes = grid.mask_words * std::mem::size_of::<u32>() as u32;
            let mask_desc = D3D11_BUFFER_DESC {
                ByteWidth: mask_bytes,
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_UNORDERED_ACCESS.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: D3D11_RESOURCE_MISC_BUFFER_STRUCTURED.0 as u32,
                StructureByteStride: 4,
            };
            let mut mask_buffer: Option<ID3D11Buffer> = None;
            device
                .CreateBuffer(&mask_desc, None, Some(&mut mask_buffer))
                .map_err(|e| CaptureError::ResourceCreation(format!("dirty mask buffer: {}", win_err(&e))))?;
            let mask_buffer =
                mask_buffer.ok_or_else(|| CaptureError::ResourceCreation("dirty mask buffer missing".into()))?;

            let uav_desc = D3D11_UNORDERED_ACCESS_VIEW_DESC {
                Format: DXGI_FORMAT_UNKNOWN,
                ViewDimension: D3D11_UAV_DIMENSION_BUFFER,
                Anonymous: D3D11_UNORDERED_ACCESS_VIEW_DESC_0 {
                    Buffer: D3D11_BUFFER_UAV {
                        FirstElement: 0,
                        NumElements: grid.mask_words,
                        Flags: 0,
                    },
                },
            };
            let mut mask_uav: Option<ID3D11UnorderedAccessView> = None;
            device
                .CreateUnorderedAccessView(&mask_buffer, Some(&uav_desc), Some(&mut mask_uav))
                .map_err(|e| CaptureError::ResourceCreation(format!("dirty mask UAV: {}", win_err(&e))))?;
            let mask_uav =
                mask_uav.ok_or_else(|| CaptureError::ResourceCreation("dirty mask UAV missing".into()))?;

            let staging_desc = D3D11_BUFFER_DESC {
                ByteWidth: mask_bytes,
                Usage: D3D11_USAGE_STAGING,
                BindFlags: 0,
                CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
                MiscFlags: 0,
                StructureByteStride: 0,
            };
            let mut staging_buffer: Option<ID3D11Buffer> = None;
            device
                .CreateBuffer(&staging_desc, None, Some(&mut staging_buffer))
                .map_err(|e| CaptureError::ResourceCreation(format!("mask readback buffer: {}", win_err(&e))))?;
            let staging_buffer = staging_buffer
                .ok_or_else(|| CaptureError::ResourceCreation("mask readback buffer missing".into()))?;

            let params_bytes = params.to_bytes();
            let params_desc = D3D11_BUFFER_DESC {
                ByteWidth: params_bytes.len() as u32,
                Usage: D3D11_USAGE_DEFAULT,
                BindFlags: D3D11_BIND_CONSTANT_BUFFER.0 as u32,
                CPUAccessFlags: 0,
                MiscFlags: 0,
                StructureByteStride: 0,
            };
            let params_init = D3D11_SUBRESOURCE_DATA {
                pSysMem: params_bytes.as_ptr() as *const core::ffi::c_void,
                SysMemPitch: 0,
                SysMemSlicePitch: 0,
            };
            let mut params_buffer: Option<ID3D11Buffer> = None;
            device
                .CreateBuffer(&params_desc, Some(&params_init), Some(&mut params_buffer))
                .map_err(|e| CaptureError::ResourceCreation(format!("tile params buffer: {}", win_err(&e))))?;
            let params_buffer =
                params_buffer.ok_or_else(|| CaptureError::ResourceCreation("tile params buffer missing".into()))?;

            Ok(Self {
                grid,
                prev_tex,
                curr_tex,
                srv_prev,
                srv_curr,
                mask_buffer,
                mask_uav,
                staging_buffer,
                params_buffer,
                shader,
            })
        }

        /// Uploads synthetic frames into the GPU textures (used by tests to drive
        /// the real compute shader without a live WGC session).
        #[cfg(test)]
        unsafe fn upload_rgba(
            &self,
            context: &ID3D11DeviceContext,
            prev: &[u8],
            curr: &[u8],
        ) -> Result<(), CaptureError> {
            let expected = self.grid.width as usize * self.grid.height as usize * 4;
            if prev.len() != expected || curr.len() != expected {
                return Err(CaptureError::InvalidConfig(format!(
                    "frame buffers must be {expected} bytes (BGRA8), got {} and {}",
                    prev.len(),
                    curr.len()
                )));
            }
            let pitch = self.grid.width * 4;
            context.UpdateSubresource(&self.prev_tex, 0, None, prev.as_ptr() as *const core::ffi::c_void, pitch, 0);
            context.UpdateSubresource(&self.curr_tex, 0, None, curr.as_ptr() as *const core::ffi::c_void, pitch, 0);
            Ok(())
        }

        /// Dispatches `dirty_tile_ncc.hlsl` over the current textures and reads back
        /// the dirty-tile bitmask.
        unsafe fn dispatch_mask(&self, context: &ID3D11DeviceContext) -> Result<Vec<u32>, CaptureError> {
            context.ClearUnorderedAccessViewUint(&self.mask_uav, &[0u32; 4]);
            context.CSSetShader(&self.shader, None);
            let srvs = [Some(self.srv_prev.clone()), Some(self.srv_curr.clone())];
            context.CSSetShaderResources(0, Some(&srvs));
            let uav = Some(self.mask_uav.clone());
            context.CSSetUnorderedAccessViews(0, 1, Some(&uav as *const _), None);
            let cbs = [Some(self.params_buffer.clone())];
            context.CSSetConstantBuffers(0, Some(&cbs));
            context.Dispatch(self.grid.tiles_x, self.grid.tiles_y, 1);
            // Unbind the UAV/SRVs before reading back so no view stays bound to a
            // resource that the copy/Map touches.
            context.CSSetUnorderedAccessViews(0, 1, Some(std::ptr::null()), None);
            let null_srvs = [None, None];
            context.CSSetShaderResources(0, Some(&null_srvs));

            context.CopyResource(&self.staging_buffer, &self.mask_buffer);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            context
                .Map(&self.staging_buffer, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(|e| CaptureError::Readback(win_err(&e)))?;
            if mapped.pData.is_null() {
                context.Unmap(&self.staging_buffer, 0);
                return Err(CaptureError::Readback("mapped readback pointer is null".into()));
            }
            let mask = std::slice::from_raw_parts(mapped.pData as *const u32, self.grid.mask_words as usize).to_vec();
            context.Unmap(&self.staging_buffer, 0);
            Ok(mask)
        }
    }

    unsafe fn compile_dirty_tile_shader(device: &ID3D11Device) -> Result<ID3D11ComputeShader, CaptureError> {
        let source = DIRTY_TILE_SHADER_SOURCE.as_bytes();
        let mut code: Option<ID3DBlob> = None;
        let mut errors: Option<ID3DBlob> = None;
        let compiled = D3DCompile(
            source.as_ptr() as *const core::ffi::c_void,
            source.len(),
            PCSTR::from_raw(b"dirty_tile_ncc.hlsl\0".as_ptr()),
            None,
            None::<&ID3DInclude>,
            PCSTR::from_raw(b"CSMain\0".as_ptr()),
            PCSTR::from_raw(b"cs_5_0\0".as_ptr()),
            D3DCOMPILE_ENABLE_STRICTNESS | D3DCOMPILE_OPTIMIZATION_LEVEL3,
            0,
            &mut code,
            Some(&mut errors),
        );
        if let Err(err) = compiled {
            let detail = match errors.as_ref() {
                Some(blob) => {
                    let text = blob_to_string(blob);
                    if text.is_empty() {
                        win_err(&err)
                    } else {
                        format!("{}: {}", win_err(&err), text)
                    }
                }
                None => win_err(&err),
            };
            return Err(CaptureError::ShaderCompile(detail));
        }
        let code = code.ok_or_else(|| CaptureError::ShaderCompile("D3DCompile returned no bytecode".into()))?;
        let bytecode = std::slice::from_raw_parts(code.GetBufferPointer() as *const u8, code.GetBufferSize());
        let mut shader: Option<ID3D11ComputeShader> = None;
        device
            .CreateComputeShader(bytecode, None, Some(&mut shader))
            .map_err(|e| CaptureError::ShaderCreation(win_err(&e)))?;
        shader.ok_or_else(|| CaptureError::ShaderCreation("compute shader handle missing".into()))
    }

    /// Real WGC capture session: D3D11 device + `Direct3D11CaptureFramePool` +
    /// `GraphicsCaptureSession` + dirty-tile compute pipeline.
    pub struct WgcCapture {
        device: ID3D11Device,
        context: ID3D11DeviceContext,
        winrt_device: IDirect3DDevice,
        item: Option<GraphicsCaptureItem>,
        pool: Option<Direct3D11CaptureFramePool>,
        session: Option<GraphicsCaptureSession>,
        resources: Option<ComputeResources>,
        build_number: u32,
        config: Option<CaptureConfig>,
        frame_seq: u64,
        last_error: Option<CaptureError>,
    }

    impl WgcCapture {
        /// Creates the D3D11 device (hardware, WARP fallback) and the WinRT device.
        /// Rejects Windows builds below [`MIN_WINDOWS_BUILD_FOR_WGC`] before any GPU call.
        pub fn new(build_number: u32) -> Result<Self, CaptureError> {
            if !is_wgc_supported_build(build_number) {
                return Err(CaptureError::UnsupportedWindowsBuild(build_number));
            }
            ensure_winrt_initialized();
            unsafe {
                let levels = [D3D_FEATURE_LEVEL_11_1, D3D_FEATURE_LEVEL_11_0];
                let mut device: Option<ID3D11Device> = None;
                let mut context: Option<ID3D11DeviceContext> = None;
                let mut created = D3D11CreateDevice(
                    None,
                    D3D_DRIVER_TYPE_HARDWARE,
                    HMODULE::default(),
                    D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                    Some(&levels),
                    D3D11_SDK_VERSION,
                    Some(&mut device),
                    None,
                    Some(&mut context),
                );
                if created.is_err() {
                    device = None;
                    context = None;
                    created = D3D11CreateDevice(
                        None,
                        D3D_DRIVER_TYPE_WARP,
                        HMODULE::default(),
                        D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                        Some(&levels),
                        D3D11_SDK_VERSION,
                        Some(&mut device),
                        None,
                        Some(&mut context),
                    );
                }
                created.map_err(|e| CaptureError::DeviceCreation(win_err(&e)))?;
                let device =
                    device.ok_or_else(|| CaptureError::DeviceCreation("D3D11 device handle missing".into()))?;
                let context =
                    context.ok_or_else(|| CaptureError::DeviceCreation("D3D11 context handle missing".into()))?;
                let dxgi: IDXGIDevice = device
                    .cast()
                    .map_err(|e| CaptureError::WinRtDeviceCreation(win_err(&e)))?;
                let inspectable = CreateDirect3D11DeviceFromDXGIDevice(&dxgi)
                    .map_err(|e| CaptureError::WinRtDeviceCreation(win_err(&e)))?;
                let winrt_device: IDirect3DDevice = inspectable
                    .cast()
                    .map_err(|e| CaptureError::WinRtDeviceCreation(win_err(&e)))?;
                Ok(Self {
                    device,
                    context,
                    winrt_device,
                    item: None,
                    pool: None,
                    session: None,
                    resources: None,
                    build_number,
                    config: None,
                    frame_seq: 0,
                    last_error: None,
                })
            }
        }

        pub fn build_number(&self) -> u32 {
            self.build_number
        }

        pub fn is_running(&self) -> bool {
            self.session.is_some() && self.resources.is_some()
        }

        pub fn config(&self) -> Option<CaptureConfig> {
            self.config
        }

        pub fn frame_seq(&self) -> u64 {
            self.frame_seq
        }

        pub fn last_error(&self) -> Option<&CaptureError> {
            self.last_error.as_ref()
        }

        pub fn take_last_error(&mut self) -> Option<CaptureError> {
            self.last_error.take()
        }

        fn create_item_for_window(&self, hwnd: HWND) -> Result<GraphicsCaptureItem, CaptureError> {
            if hwnd.0.is_null() {
                return Err(CaptureError::CaptureItemCreation("target HWND is null".into()));
            }
            unsafe {
                let interop: IGraphicsCaptureItemInterop =
                    RoGetActivationFactory(&HSTRING::from(GRAPHICS_CAPTURE_ITEM_CLASS))
                        .map_err(|e| CaptureError::CaptureItemCreation(win_err(&e)))?;
                interop
                    .CreateForWindow(hwnd)
                    .map_err(|e| CaptureError::CaptureItemCreation(win_err(&e)))
            }
        }

        fn create_item_for_monitor(&self, hmonitor: HMONITOR) -> Result<GraphicsCaptureItem, CaptureError> {
            if hmonitor.0.is_null() || hmonitor.0 as isize == -1 {
                return Err(CaptureError::CaptureItemCreation("target HMONITOR is invalid".into()));
            }
            unsafe {
                let interop: IGraphicsCaptureItemInterop =
                    RoGetActivationFactory(&HSTRING::from(GRAPHICS_CAPTURE_ITEM_CLASS))
                        .map_err(|e| CaptureError::CaptureItemCreation(win_err(&e)))?;
                interop
                    .CreateForMonitor(hmonitor)
                    .map_err(|e| CaptureError::CaptureItemCreation(win_err(&e)))
            }
        }

        pub fn start_capture_window(&mut self, hwnd_raw: isize) -> Result<(), CaptureError> {
            if !is_wgc_supported_build(self.build_number) {
                return Err(CaptureError::UnsupportedWindowsBuild(self.build_number));
            }
            let hwnd = HWND(hwnd_raw as *mut core::ffi::c_void);
            let item = self.create_item_for_window(hwnd)?;
            self.start_with_item(item)
        }

        pub fn start_capture_monitor(&mut self, hmonitor_raw: isize) -> Result<(), CaptureError> {
            if !is_wgc_supported_build(self.build_number) {
                return Err(CaptureError::UnsupportedWindowsBuild(self.build_number));
            }
            let hmonitor = HMONITOR(hmonitor_raw as *mut core::ffi::c_void);
            let item = self.create_item_for_monitor(hmonitor)?;
            self.start_with_item(item)
        }

        fn start_with_item(&mut self, item: GraphicsCaptureItem) -> Result<(), CaptureError> {
            if self.pool.is_some() || self.session.is_some() || self.resources.is_some() {
                return Err(CaptureError::InvalidConfig(
                    "capture session already running; call stop() first".into(),
                ));
            }
            let size = item
                .Size()
                .map_err(|e| CaptureError::CaptureItemCreation(win_err(&e)))?;
            if size.Width <= 0 || size.Height <= 0 {
                return Err(CaptureError::InvalidConfig(format!(
                    "capture item has non-positive size {}x{}",
                    size.Width, size.Height
                )));
            }
            let config = CaptureConfig::new(size.Width as u32, size.Height as u32)?;

            let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
                &self.winrt_device,
                DirectXPixelFormat::B8G8R8A8UIntNormalized,
                FRAME_POOL_BUFFER_COUNT,
                size,
            )
            .map_err(|e| CaptureError::FramePoolCreation(win_err(&e)))?;
            let session = match pool.CreateCaptureSession(&item) {
                Ok(session) => session,
                Err(e) => {
                    let _ = pool.Close();
                    return Err(CaptureError::SessionCreation(win_err(&e)));
                }
            };
            // The overlay/cursor must never be baked into captured frames.
            if let Err(e) = session.SetIsCursorCaptureEnabled(false) {
                let _ = session.Close();
                let _ = pool.Close();
                return Err(CaptureError::SessionCreation(win_err(&e)));
            }
            if let Err(e) = session.StartCapture() {
                let _ = session.Close();
                let _ = pool.Close();
                return Err(CaptureError::SessionStart(win_err(&e)));
            }
            let resources = match unsafe { ComputeResources::create(&self.device, &config) } {
                Ok(resources) => resources,
                Err(e) => {
                    let _ = session.Close();
                    let _ = pool.Close();
                    return Err(e);
                }
            };

            self.item = Some(item);
            self.pool = Some(pool);
            self.session = Some(session);
            self.resources = Some(resources);
            self.config = Some(config);
            self.frame_seq = 0;
            Ok(())
        }

        /// Rebuilds GPU resources and the frame pool when the captured content size
        /// changes (window resize / DPI change).
        fn ensure_resources_for(&mut self, width: u32, height: u32) -> Result<(), CaptureError> {
            if let (Some(config), Some(_)) = (self.config, self.resources.as_ref()) {
                if config.width == width && config.height == height {
                    return Ok(());
                }
            }
            let threshold = self
                .config
                .map_or(DEFAULT_NCC_DIRTY_THRESHOLD, |c| c.ncc_dirty_threshold);
            let config = CaptureConfig::new(width, height)?.with_threshold(threshold);
            config.validate()?;
            let size = SizeInt32 {
                Width: config.width as i32,
                Height: config.height as i32,
            };
            if let Some(pool) = self.pool.as_ref() {
                pool.Recreate(
                    &self.winrt_device,
                    DirectXPixelFormat::B8G8R8A8UIntNormalized,
                    FRAME_POOL_BUFFER_COUNT,
                    size,
                )
                .map_err(|e| CaptureError::FramePoolCreation(win_err(&e)))?;
            }
            let resources = unsafe { ComputeResources::create(&self.device, &config)? };
            self.resources = Some(resources);
            self.config = Some(config);
            Ok(())
        }

        /// Drains all queued WGC frames, runs the dirty-tile pass on the newest one
        /// and returns its metadata. Returns `Ok(None)` when no new frame is queued.
        pub fn poll_frame(&mut self) -> Result<Option<CapturedFrameMeta>, CaptureError> {
            if self.session.is_none() || self.resources.is_none() {
                return Err(CaptureError::NotStarted);
            }
            let pool = self.pool.as_ref().ok_or(CaptureError::NotStarted)?.clone();

            // `TryGetNextFrame` returns an error when no frame is queued; keep only
            // the newest frame and release the older ones immediately.
            let mut latest: Option<Direct3D11CaptureFrame> = None;
            loop {
                match pool.TryGetNextFrame() {
                    Ok(frame) => {
                        if let Some(previous) = latest.replace(frame) {
                            let _ = previous.Close();
                        }
                    }
                    Err(_) => break,
                }
            }
            let Some(frame) = latest else {
                return Ok(None);
            };
            let result = unsafe { self.apply_frame(&frame) };
            let _ = frame.Close();
            result.map(Some)
        }

        unsafe fn apply_frame(
            &mut self,
            frame: &Direct3D11CaptureFrame,
        ) -> Result<CapturedFrameMeta, CaptureError> {
            let content = frame.ContentSize().map_err(|e| CaptureError::FrameAccess(win_err(&e)))?;
            if content.Width <= 0 || content.Height <= 0 {
                return Err(CaptureError::InvalidConfig(format!(
                    "captured frame has non-positive content size {}x{}",
                    content.Width, content.Height
                )));
            }
            self.ensure_resources_for(content.Width as u32, content.Height as u32)?;

            let surface: IDirect3DSurface = frame.Surface().map_err(|e| CaptureError::FrameAccess(win_err(&e)))?;
            let access: IDirect3DDxgiInterfaceAccess = surface
                .cast()
                .map_err(|e| CaptureError::FrameAccess(win_err(&e)))?;
            let frame_texture: ID3D11Texture2D = access
                .GetInterface()
                .map_err(|e| CaptureError::FrameAccess(win_err(&e)))?;

            let (grid, mask) = {
                let resources = self.resources.as_ref().ok_or(CaptureError::NotStarted)?;
                self.context.CopyResource(&resources.curr_tex, &frame_texture);
                let mask = resources.dispatch_mask(&self.context)?;
                (resources.grid, mask)
            };
            let dirty_rects = grid.dirty_rects(&mask);
            {
                let resources = self.resources.as_ref().ok_or(CaptureError::NotStarted)?;
                // Advance the reference frame only after a successful readback.
                self.context.CopyResource(&resources.prev_tex, &resources.curr_tex);
            }
            self.frame_seq = self.frame_seq.wrapping_add(1);
            Ok(CapturedFrameMeta {
                frame_seq: self.frame_seq,
                timestamp_qpc_us: qpc_timestamp_us(),
                width: grid.width,
                height: grid.height,
                dirty_rects,
            })
        }

        /// Stops capture, closes session + frame pool and releases GPU resources.
        /// Safe to call repeatedly.
        pub fn stop(&mut self) {
            self.resources = None;
            if let Some(session) = self.session.take() {
                let _ = session.Close();
            }
            if let Some(pool) = self.pool.take() {
                let _ = pool.Close();
            }
            self.item = None;
            self.config = None;
            self.frame_seq = 0;
        }
    }

    impl Drop for WgcCapture {
        fn drop(&mut self) {
            self.stop();
        }
    }

    impl WgcCaptureSession for WgcCapture {
        fn start_window_capture(&mut self, hwnd_raw: isize) -> Result<(), String> {
            self.start_capture_window(hwnd_raw).map_err(|e| {
                let message = e.to_string();
                self.last_error = Some(e);
                message
            })
        }

        fn start_monitor_capture(&mut self, hmonitor_raw: isize) -> Result<(), String> {
            self.start_capture_monitor(hmonitor_raw).map_err(|e| {
                let message = e.to_string();
                self.last_error = Some(e);
                message
            })
        }

        fn poll_latest_frame(&mut self) -> Option<CapturedFrameMeta> {
            match self.poll_frame() {
                Ok(frame) => frame,
                Err(e) => {
                    self.last_error = Some(e);
                    None
                }
            }
        }

        fn stop(&mut self) {
            WgcCapture::stop(self);
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn pattern(width: u32, height: u32) -> Vec<u8> {
            let mut data = vec![0u8; (width * height * 4) as usize];
            for y in 0..height {
                for x in 0..width {
                    let i = ((y * width + x) * 4) as usize;
                    data[i] = ((x * 7 + y * 3) % 251) as u8;
                    data[i + 1] = ((x * 5 + y * 11) % 241) as u8;
                    data[i + 2] = ((x * 3 + y * 13) % 239) as u8;
                    data[i + 3] = 255;
                }
            }
            data
        }

        fn solid(width: u32, height: u32, b: u8, g: u8, r: u8) -> Vec<u8> {
            let mut data = vec![0u8; (width * height * 4) as usize];
            for pixel in data.chunks_exact_mut(4) {
                pixel[0] = b;
                pixel[1] = g;
                pixel[2] = r;
                pixel[3] = 255;
            }
            data
        }

        #[test]
        fn wgc_rejects_unsupported_build_before_touching_gpu() {
            match WgcCapture::new(MIN_WINDOWS_BUILD_FOR_WGC - 1) {
                Err(CaptureError::UnsupportedWindowsBuild(build)) => {
                    assert_eq!(build, MIN_WINDOWS_BUILD_FOR_WGC - 1)
                }
                other => panic!("expected UnsupportedWindowsBuild, got {other:?}"),
            }
        }

        #[test]
        fn wgc_device_creation_and_fail_closed_idle_state() {
            let mut capture = WgcCapture::new(19_045).expect("D3D11 device (hardware or WARP)");
            assert_eq!(capture.build_number(), 19_045);
            assert!(!capture.is_running());
            assert!(capture.config().is_none());
            assert_eq!(capture.poll_frame(), Err(CaptureError::NotStarted));
            // Trait surface maps errors into `last_error` instead of dropping them.
            assert_eq!(capture.poll_latest_frame(), None);
            assert_eq!(capture.last_error(), Some(&CaptureError::NotStarted));
            assert_eq!(capture.take_last_error(), Some(CaptureError::NotStarted));
            assert_eq!(capture.last_error(), None);
            capture.stop();
            capture.stop();
        }

        #[test]
        fn wgc_invalid_targets_fail_closed() {
            let mut capture = WgcCapture::new(19_045).expect("D3D11 device");
            assert!(matches!(
                capture.start_capture_window(0),
                Err(CaptureError::CaptureItemCreation(_))
            ));
            assert!(matches!(
                capture.start_capture_monitor(0),
                Err(CaptureError::CaptureItemCreation(_))
            ));
            assert!(capture.start_window_capture(0).is_err());
            assert!(!capture.is_running());
        }

        #[test]
        fn gpu_compute_flags_only_the_changed_tile() {
            let capture = WgcCapture::new(19_045).expect("D3D11 device");
            let config = CaptureConfig::new(64, 64).unwrap();
            let resources = unsafe { ComputeResources::create(&capture.device, &config).expect("pipeline") };
            let prev = pattern(64, 64);
            let mut curr = prev.clone();

            // Identical frames: every tile has NCC == 1, so nothing is dirty.
            unsafe { resources.upload_rgba(&capture.context, &prev, &curr).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert_eq!(mask.len(), 8);
            assert!(mask.iter().all(|w| *w == 0), "identical frames must be clean: {mask:?}");

            // Invert pixels inside tile (1, 2): x in [16, 28), y in [32, 40).
            for y in 32..40u32 {
                for x in 16..28u32 {
                    let i = ((y * 64 + x) * 4) as usize;
                    curr[i] = 255 - curr[i];
                    curr[i + 1] = 255 - curr[i + 1];
                    curr[i + 2] = 255 - curr[i + 2];
                }
            }
            unsafe { resources.upload_rgba(&capture.context, &prev, &curr).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            let rects = resources.grid.dirty_rects(&mask);
            assert_eq!(
                rects,
                vec![DirtyRect {
                    x: 16,
                    y: 32,
                    width: 16,
                    height: 16
                }]
            );
            assert_eq!(resources.grid.dirty_tile_count(&mask), 1);

            // Swapping the reference to the changed frame clears the mask again.
            unsafe { resources.upload_rgba(&capture.context, &curr, &curr).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert!(mask.iter().all(|w| *w == 0));
        }

        #[test]
        fn gpu_compute_handles_flat_tiles_by_mean() {
            let capture = WgcCapture::new(19_045).expect("D3D11 device");
            let config = CaptureConfig::new(64, 64).unwrap();
            let resources = unsafe { ComputeResources::create(&capture.device, &config).expect("pipeline") };
            let gray = solid(64, 64, 100, 100, 100);

            // Flat + identical: clean (no 0/0 NaN false positives).
            unsafe { resources.upload_rgba(&capture.context, &gray, &gray).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert!(mask.iter().all(|w| *w == 0), "identical flat frames must be clean: {mask:?}");

            // Flat + changed colour: every tile dirty.
            let brighter = solid(64, 64, 130, 130, 130);
            unsafe { resources.upload_rgba(&capture.context, &gray, &brighter).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert_eq!(
                resources.grid.dirty_rects(&mask),
                vec![DirtyRect {
                    x: 0,
                    y: 0,
                    width: 64,
                    height: 64
                }]
            );
        }

        #[test]
        fn gpu_compute_clamps_partial_edge_tiles() {
            let capture = WgcCapture::new(19_045).expect("D3D11 device");
            let config = CaptureConfig::new(40, 40).unwrap();
            let resources = unsafe { ComputeResources::create(&capture.device, &config).expect("pipeline") };
            let prev = pattern(40, 40);
            let mut curr = prev.clone();
            // Edge tile (2, 1) covers x in [32, 40), y in [16, 32).
            for y in 16..32u32 {
                for x in 32..40u32 {
                    let i = ((y * 40 + x) * 4) as usize;
                    curr[i] = 255 - curr[i];
                    curr[i + 1] = 255 - curr[i + 1];
                    curr[i + 2] = 255 - curr[i + 2];
                }
            }
            unsafe { resources.upload_rgba(&capture.context, &prev, &curr).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert_eq!(
                resources.grid.dirty_rects(&mask),
                vec![DirtyRect {
                    x: 32,
                    y: 16,
                    width: 8,
                    height: 16
                }]
            );
        }

        #[test]
        fn gpu_compute_pipeline_scales_to_1080p() {
            let capture = WgcCapture::new(19_045).expect("D3D11 device");
            let config = CaptureConfig::new(1920, 1080).unwrap();
            let resources = unsafe { ComputeResources::create(&capture.device, &config).expect("1080p pipeline") };
            assert_eq!(resources.grid.tiles_x, 120);
            assert_eq!(resources.grid.tiles_y, 68);
            assert_eq!(resources.grid.mask_words, 255);
            let gray = solid(1920, 1080, 64, 64, 64);
            unsafe { resources.upload_rgba(&capture.context, &gray, &gray).unwrap() };
            let mask = unsafe { resources.dispatch_mask(&capture.context).unwrap() };
            assert_eq!(mask.len(), 255);
            assert!(mask.iter().all(|w| *w == 0));
        }
    }
}

#[cfg(not(windows))]
mod win {
    use super::*;

    /// Non-Windows stub: `new` still validates the OS build first, then reports
    /// [`CaptureError::UnsupportedPlatform`] without silently pretending to work.
    pub struct WgcCapture {
        build_number: u32,
        last_error: Option<CaptureError>,
    }

    impl WgcCapture {
        pub fn new(build_number: u32) -> Result<Self, CaptureError> {
            if !is_wgc_supported_build(build_number) {
                return Err(CaptureError::UnsupportedWindowsBuild(build_number));
            }
            Err(CaptureError::UnsupportedPlatform)
        }

        pub fn build_number(&self) -> u32 {
            self.build_number
        }

        pub fn is_running(&self) -> bool {
            false
        }

        pub fn config(&self) -> Option<CaptureConfig> {
            None
        }

        pub fn frame_seq(&self) -> u64 {
            0
        }

        pub fn last_error(&self) -> Option<&CaptureError> {
            self.last_error.as_ref()
        }

        pub fn take_last_error(&mut self) -> Option<CaptureError> {
            self.last_error.take()
        }

        pub fn start_capture_window(&mut self, _hwnd_raw: isize) -> Result<(), CaptureError> {
            Err(CaptureError::UnsupportedPlatform)
        }

        pub fn start_capture_monitor(&mut self, _hmonitor_raw: isize) -> Result<(), CaptureError> {
            Err(CaptureError::UnsupportedPlatform)
        }

        pub fn poll_frame(&mut self) -> Result<Option<CapturedFrameMeta>, CaptureError> {
            Err(CaptureError::UnsupportedPlatform)
        }

        pub fn stop(&mut self) {}
    }

    impl WgcCaptureSession for WgcCapture {
        fn start_window_capture(&mut self, hwnd_raw: isize) -> Result<(), String> {
            self.start_capture_window(hwnd_raw).map_err(|e| {
                let message = e.to_string();
                self.last_error = Some(e);
                message
            })
        }

        fn start_monitor_capture(&mut self, hmonitor_raw: isize) -> Result<(), String> {
            self.start_capture_monitor(hmonitor_raw).map_err(|e| {
                let message = e.to_string();
                self.last_error = Some(e);
                message
            })
        }

        fn poll_latest_frame(&mut self) -> Option<CapturedFrameMeta> {
            None
        }

        fn stop(&mut self) {
            WgcCapture::stop(self);
        }
    }
}

pub use win::WgcCapture;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_guard_matches_windows_10_1803() {
        assert!(!is_wgc_supported_build(0));
        assert!(!is_wgc_supported_build(17_133));
        assert!(is_wgc_supported_build(MIN_WINDOWS_BUILD_FOR_WGC));
        assert!(is_wgc_supported_build(19_045));
        assert!(is_wgc_supported_build(22_631));
    }

    #[test]
    fn config_rejects_zero_oversized_and_bad_threshold() {
        assert!(matches!(CaptureConfig::new(0, 100), Err(CaptureError::InvalidConfig(_))));
        assert!(matches!(CaptureConfig::new(100, 0), Err(CaptureError::InvalidConfig(_))));
        assert!(matches!(
            CaptureConfig::new(MAX_CAPTURE_DIMENSION + 1, 16),
            Err(CaptureError::InvalidConfig(_))
        ));
        assert!(matches!(
            CaptureConfig::new(16, MAX_CAPTURE_DIMENSION + 1),
            Err(CaptureError::InvalidConfig(_))
        ));

        let base = CaptureConfig::new(1920, 1080).unwrap();
        assert_eq!(base.ncc_dirty_threshold, DEFAULT_NCC_DIRTY_THRESHOLD);
        assert!(base.validate().is_ok());

        for bad in [f32::NAN, f32::INFINITY, f32::NEG_INFINITY, 0.0, -0.5, 1.0001] {
            assert!(
                base.with_threshold(bad).validate().is_err(),
                "threshold {bad} must be rejected"
            );
        }
        assert!(base.with_threshold(1.0).validate().is_ok());
        assert!(base.with_threshold(0.5).validate().is_ok());
    }

    #[test]
    fn tile_grid_math_matches_16px_tiles() {
        let g = TileGrid::for_frame(1920, 1080).unwrap();
        assert_eq!((g.tiles_x, g.tiles_y), (120, 68));
        assert_eq!(g.tile_count(), 8160);
        assert_eq!(g.mask_words, 255);

        let g = TileGrid::for_frame(16, 16).unwrap();
        assert_eq!((g.tiles_x, g.tiles_y, g.mask_words), (1, 1, 1));

        let g = TileGrid::for_frame(17, 17).unwrap();
        assert_eq!((g.tiles_x, g.tiles_y, g.mask_words), (2, 2, 1));

        let g = TileGrid::for_frame(136, 64).unwrap();
        assert_eq!((g.tiles_x, g.tiles_y), (9, 4));
        assert_eq!(g.tile_count(), 36);
        assert_eq!(g.mask_words, 2);

        // Last tile of a 32-tile word boundary lands on bit 31 of the first word.
        let g = TileGrid::for_frame(128, 64).unwrap();
        assert_eq!(g.tile_count(), 32);
        assert_eq!(g.mask_words, 1);
        assert_eq!(g.tile_bit(7, 3), (0, 1 << 31));
        // 33rd tile (row 4, column 0 of a 9-wide grid) spills into word 1, bit 4.
        let g = TileGrid::for_frame(144, 64).unwrap();
        assert_eq!(g.tile_count(), 36);
        assert_eq!(g.mask_words, 2);
        assert_eq!(g.tile_bit(0, 4), (1, 1 << 4));

        assert!(TileGrid::for_frame(0, 10).is_err());
        assert!(TileGrid::for_frame(MAX_CAPTURE_DIMENSION + 1, 10).is_err());
    }

    #[test]
    fn tile_params_serialize_to_16_byte_cbuffer_layout() {
        let cfg = CaptureConfig::new(1920, 1080).unwrap().with_threshold(0.96);
        let params = TileParams::new(&cfg).unwrap();
        let bytes = params.to_bytes();
        assert_eq!(bytes.len(), 16);
        assert_eq!(&bytes[0..4], &1920u32.to_le_bytes());
        assert_eq!(&bytes[4..8], &1080u32.to_le_bytes());
        assert_eq!(&bytes[8..12], &120u32.to_le_bytes());
        assert_eq!(&bytes[12..16], &0.96f32.to_le_bytes());
        assert!(TileParams::new(&cfg.with_threshold(f32::NAN)).is_err());
    }

    #[test]
    fn empty_mask_yields_no_dirty_rects() {
        let grid = TileGrid::for_frame(1920, 1080).unwrap();
        let mask = vec![0u32; grid.mask_words as usize];
        assert!(grid.dirty_rects(&mask).is_empty());
        assert_eq!(grid.dirty_tile_count(&mask), 0);
    }

    #[test]
    fn single_tile_marks_exact_pixel_rect() {
        let grid = TileGrid::for_frame(1920, 1080).unwrap();
        let mut mask = vec![0u32; grid.mask_words as usize];
        grid.mark_tile(&mut mask, 2, 3);
        assert!(grid.is_tile_dirty(&mask, 2, 3));
        assert!(!grid.is_tile_dirty(&mask, 2, 2));
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![DirtyRect {
                x: 32,
                y: 48,
                width: 16,
                height: 16
            }]
        );
        assert_eq!(grid.dirty_tile_count(&mask), 1);
    }

    #[test]
    fn edge_tiles_clamp_to_frame_bounds() {
        // 100x50 -> 7x4 tiles; last column is 4px wide, last row is 2px tall.
        let grid = TileGrid::for_frame(100, 50).unwrap();
        assert_eq!((grid.tiles_x, grid.tiles_y), (7, 4));
        let mut mask = vec![0u32; grid.mask_words as usize];
        grid.mark_tile(&mut mask, 6, 3);
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![DirtyRect {
                x: 96,
                y: 48,
                width: 4,
                height: 2
            }]
        );

        mask.iter_mut().for_each(|w| *w = 0);
        grid.mark_tile(&mut mask, 0, 0);
        grid.mark_tile(&mut mask, 6, 3);
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![
                DirtyRect {
                    x: 0,
                    y: 0,
                    width: 16,
                    height: 16
                },
                DirtyRect {
                    x: 96,
                    y: 48,
                    width: 4,
                    height: 2
                }
            ]
        );
    }

    #[test]
    fn horizontal_runs_merge_and_vertical_adjacent_runs_merge() {
        // 128x64 -> 8x4 tiles.
        let grid = TileGrid::for_frame(128, 64).unwrap();
        let mut mask = vec![0u32; grid.mask_words as usize];
        for tx in 1..=3 {
            grid.mark_tile(&mut mask, tx, 0);
        }
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![DirtyRect {
                x: 16,
                y: 0,
                width: 48,
                height: 16
            }]
        );

        for tx in 1..=3 {
            grid.mark_tile(&mut mask, tx, 1);
        }
        grid.mark_tile(&mut mask, 5, 1);
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![
                DirtyRect {
                    x: 16,
                    y: 0,
                    width: 48,
                    height: 32
                },
                DirtyRect {
                    x: 80,
                    y: 16,
                    width: 16,
                    height: 16
                }
            ]
        );
    }

    #[test]
    fn non_identical_runs_do_not_merge() {
        // 128x64 -> 8x4 tiles.
        let grid = TileGrid::for_frame(128, 64).unwrap();
        let mut mask = vec![0u32; grid.mask_words as usize];
        for tx in 1..=3 {
            grid.mark_tile(&mut mask, tx, 0);
        }
        for tx in 1..=2 {
            grid.mark_tile(&mut mask, tx, 1);
        }
        assert_eq!(
            grid.dirty_rects(&mask),
            vec![
                DirtyRect {
                    x: 16,
                    y: 0,
                    width: 48,
                    height: 16
                },
                DirtyRect {
                    x: 16,
                    y: 16,
                    width: 32,
                    height: 16
                }
            ]
        );
    }

    #[test]
    fn truncated_mask_words_fail_closed() {
        // 136x64 -> 9x4 = 36 tiles -> 2 mask words.
        let grid = TileGrid::for_frame(136, 64).unwrap();
        assert_eq!((grid.tiles_x, grid.tiles_y, grid.mask_words), (9, 4, 2));

        // Keep only the first (clean) word: tiles 32..35 are missing and must be dirty.
        let partial = [0u32];
        assert!(grid.is_tile_dirty(&partial, 5, 3));
        assert!(!grid.is_tile_dirty(&partial, 0, 0));
        // Tiles 32..35 are tile row 3, columns 5..=8 -> x in [80, 136), y in [48, 64).
        assert_eq!(
            grid.dirty_rects(&partial),
            vec![DirtyRect {
                x: 80,
                y: 48,
                width: 56,
                height: 16
            }]
        );

        // Fully missing mask: the whole frame is dirty.
        let empty: [u32; 0] = [];
        assert_eq!(
            grid.dirty_rects(&empty),
            vec![DirtyRect {
                x: 0,
                y: 0,
                width: 136,
                height: 64
            }]
        );
        assert_eq!(grid.dirty_tile_count(&empty), 36);
    }

    #[test]
    fn out_of_range_tile_coordinates_fail_closed() {
        let grid = TileGrid::for_frame(32, 32).unwrap();
        let mask = [0u32];
        assert!(!grid.is_tile_dirty(&mask, 1, 1));
        assert!(grid.is_tile_dirty(&mask, 2, 0));
        assert!(grid.is_tile_dirty(&mask, 0, 2));
    }

    #[test]
    fn dirty_rects_cover_exactly_the_dirty_tiles() {
        // 192x96 -> 12x6 tiles. Mark a scattered set and verify:
        // (a) every rect lies inside the frame, (b) rects are sorted and pairwise
        // disjoint, (c) every dirty tile is covered, (d) no clean tile is covered.
        let grid = TileGrid::for_frame(192, 96).unwrap();
        let mut mask = vec![0u32; grid.mask_words as usize];
        let tiles: &[(u32, u32)] = &[
            (0, 0),
            (1, 0),
            (2, 0),
            (0, 1),
            (1, 1),
            (2, 1),
            (5, 2),
            (6, 2),
            (5, 3),
            (9, 5),
            (10, 5),
            (11, 5),
        ];
        for &(tx, ty) in tiles {
            grid.mark_tile(&mut mask, tx, ty);
        }
        let rects = grid.dirty_rects(&mask);
        assert_eq!(
            rects,
            vec![
                DirtyRect {
                    x: 0,
                    y: 0,
                    width: 48,
                    height: 32
                },
                DirtyRect {
                    x: 80,
                    y: 32,
                    width: 32,
                    height: 16
                },
                DirtyRect {
                    x: 80,
                    y: 48,
                    width: 16,
                    height: 16
                },
                DirtyRect {
                    x: 144,
                    y: 80,
                    width: 48,
                    height: 16
                },
            ]
        );
        assert_eq!(grid.dirty_tile_count(&mask), tiles.len() as u32);
        // Total covered area equals the number of dirty tiles * 16 * 16 pixel area.
        let area: u32 = rects.iter().map(|r| r.width * r.height).sum();
        assert_eq!(area, tiles.len() as u32 * TILE_SIZE * TILE_SIZE);
        for (i, a) in rects.iter().enumerate() {
            assert!(a.x + a.width <= grid.width && a.y + a.height <= grid.height);
            for b in &rects[i + 1..] {
                let disjoint = a.x + a.width <= b.x
                    || b.x + b.width <= a.x
                    || a.y + a.height <= b.y
                    || b.y + b.height <= a.y;
                assert!(disjoint, "rects overlap: {a:?} and {b:?}");
            }
        }
    }
}
