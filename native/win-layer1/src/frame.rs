//! Zero-copy shared-memory frame handles (issue #37 §1 control/data-plane split).
//!
//! Image and mask bytes never travel as Base64 JSON. `CreateFileMappingW`
//! allocates a pagefile-backed mapping; IPC carries only a kernel handle,
//! byte offset and dimensions. The mapping is unmapped/closed on drop.

use serde::Serialize;
use std::collections::HashMap;

const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;
const MAX_LIVE_FRAMES: usize = 64;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedFrameHandle {
    pub frame_id: String,
    /// Win32 `HANDLE` value. Only meaningful inside the daemon's process
    /// unless duplicated with `DuplicateHandle` for an explicit peer.
    pub handle: i64,
    pub offset: u64,
    pub size: usize,
    pub width: u32,
    pub height: u32,
    pub stride: u32,
    pub encoding: &'static str,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameProbe {
    pub frame_id: String,
    pub size: usize,
    pub hash_hex: String,
    pub first_byte: u8,
    pub last_byte: u8,
}

pub fn fnv1a64(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for &b in bytes {
        hash ^= b as u64;
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

#[cfg(windows)]
pub struct SharedFrame {
    meta: SharedFrameHandle,
    mapping: windows::Win32::Foundation::HANDLE,
    view: windows::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS,
}

#[cfg(windows)]
impl SharedFrame {
    pub fn create(width: u32, height: u32, stride: u32, frame_id: String) -> Result<Self, String> {
        if width == 0 || height == 0 || stride == 0 {
            return Err("frame dimensions must be non-zero".into());
        }
        let row_bytes = stride as usize;
        let size = row_bytes
            .checked_mul(height as usize)
            .ok_or_else(|| "frame size overflow".to_string())?;
        if size > MAX_FRAME_BYTES {
            return Err(format!("frame has {size} bytes; cap is {MAX_FRAME_BYTES}"));
        }
        unsafe {
            use windows::core::PCWSTR;
            use windows::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
            use windows::Win32::System::Memory::{
                CreateFileMappingW, MapViewOfFile, FILE_MAP_ALL_ACCESS, PAGE_READWRITE,
            };
            let mapping = CreateFileMappingW(
                INVALID_HANDLE_VALUE,
                None,
                PAGE_READWRITE,
                (size as u64 >> 32) as u32,
                size as u32,
                PCWSTR::null(),
            )
            .map_err(|e| format!("CreateFileMappingW: {e}"))?;
            let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, size);
            if view.Value.is_null() {
                let _ = CloseHandle(mapping);
                return Err("MapViewOfFile returned a null view".into());
            }
            Ok(Self {
                meta: SharedFrameHandle {
                    frame_id,
                    handle: mapping.0 as i64,
                    offset: 0,
                    size,
                    width,
                    height,
                    stride,
                    encoding: "bgra8",
                },
                mapping,
                view,
            })
        }
    }

    pub fn meta(&self) -> &SharedFrameHandle {
        &self.meta
    }

    pub fn duplicate_handle_to(&self, pid: u32) -> Result<i64, String> {
        if pid == 0 {
            return Err("target pid must be non-zero".into());
        }
        unsafe {
            use windows::Win32::Foundation::{CloseHandle, DuplicateHandle, DUPLICATE_SAME_ACCESS, HANDLE};
            use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcess, PROCESS_DUP_HANDLE};
            let process = OpenProcess(PROCESS_DUP_HANDLE, false, pid)
                .map_err(|e| format!("OpenProcess(pid={pid}): {e}"))?;
            let mut out = HANDLE::default();
            let result = DuplicateHandle(
                GetCurrentProcess(),
                self.mapping,
                process,
                &mut out,
                0,
                false,
                DUPLICATE_SAME_ACCESS,
            );
            let _ = CloseHandle(process);
            result.map_err(|e| format!("DuplicateHandle(pid={pid}): {e}"))?;
            if out.0.is_null() {
                return Err(format!("DuplicateHandle(pid={pid}) returned a null handle"));
            }
            Ok(out.0 as i64)
        }
    }

    pub fn attach(
        handle: i64,
        size: usize,
        width: u32,
        height: u32,
        stride: u32,
        frame_id: String,
    ) -> Result<Self, String> {
        if size == 0 || handle == 0 {
            return Err("attach requires a non-zero handle and size".into());
        }
        unsafe {
            use windows::Win32::Foundation::HANDLE;
            use windows::Win32::System::Memory::{MapViewOfFile, FILE_MAP_ALL_ACCESS};
            let mapping = HANDLE(handle as *mut std::ffi::c_void);
            let view = MapViewOfFile(mapping, FILE_MAP_ALL_ACCESS, 0, 0, size);
            if view.Value.is_null() {
                return Err("MapViewOfFile on duplicated handle returned a null view".into());
            }
            Ok(Self {
                meta: SharedFrameHandle {
                    frame_id,
                    handle,
                    offset: 0,
                    size,
                    width,
                    height,
                    stride,
                    encoding: "bgra8",
                },
                mapping,
                view,
            })
        }
    }

    pub fn as_slice(&self) -> &[u8] {
        unsafe { std::slice::from_raw_parts(self.view.Value as *const u8, self.meta.size) }
    }

    pub fn as_mut_slice(&mut self) -> &mut [u8] {
        unsafe { std::slice::from_raw_parts_mut(self.view.Value as *mut u8, self.meta.size) }
    }
}

#[cfg(windows)]
impl Drop for SharedFrame {
    fn drop(&mut self) {
        unsafe {
            use windows::Win32::Foundation::CloseHandle;
            use windows::Win32::System::Memory::UnmapViewOfFile;
            let _ = UnmapViewOfFile(self.view);
            let _ = CloseHandle(self.mapping);
        }
    }
}

#[cfg(not(windows))]
pub struct SharedFrame {
    meta: SharedFrameHandle,
}

#[cfg(not(windows))]
impl SharedFrame {
    pub fn create(_width: u32, _height: u32, _stride: u32, _frame_id: String) -> Result<Self, String> {
        Err("shared frames require Windows".into())
    }
    pub fn meta(&self) -> &SharedFrameHandle { &self.meta }
    pub fn duplicate_handle_to(&self, _pid: u32) -> Result<i64, String> { Err("shared frame handle duplication requires Windows".into()) }
    pub fn attach(_handle: i64, _size: usize, _width: u32, _height: u32, _stride: u32, _frame_id: String) -> Result<Self, String> {
        Err("shared frame handle attachment requires Windows".into())
    }
    pub fn as_slice(&self) -> &[u8] { &[] }
    pub fn as_mut_slice(&mut self) -> &mut [u8] { &mut [] }
}

/// Owns all live shared mappings created by the daemon (bounded by `MAX_LIVE_FRAMES`).
#[derive(Default)]
pub struct FrameRegistry {
    next: u64,
    frames: HashMap<String, SharedFrame>,
}

impl FrameRegistry {
    pub fn create(&mut self, width: u32, height: u32, stride: Option<u32>) -> Result<SharedFrameHandle, String> {
        if self.frames.len() >= MAX_LIVE_FRAMES {
            return Err(format!("frame registry capacity ({MAX_LIVE_FRAMES}) exceeded; close old frames first"));
        }
        let stride = stride.unwrap_or(width.saturating_mul(4));
        let id = format!("frame-{}", self.next + 1);
        let frame = SharedFrame::create(width, height, stride, id)?;
        let meta = frame.meta().clone();
        self.next += 1;
        self.frames.insert(meta.frame_id.clone(), frame);
        Ok(meta)
    }

    pub fn get(&self, frame_id: &str) -> Option<&SharedFrame> { self.frames.get(frame_id) }
    pub fn get_mut(&mut self, frame_id: &str) -> Option<&mut SharedFrame> { self.frames.get_mut(frame_id) }
    pub fn close(&mut self, frame_id: &str) -> bool { self.frames.remove(frame_id).is_some() }

    pub fn duplicate(&self, frame_id: &str, pid: u32) -> Result<SharedFrameHandle, String> {
        let frame = self.frames.get(frame_id).ok_or_else(|| format!("unknown frame: {frame_id}"))?;
        let mut meta = frame.meta().clone();
        meta.handle = frame.duplicate_handle_to(pid)?;
        Ok(meta)
    }

    pub fn probe(&self, frame_id: &str) -> Result<FrameProbe, String> {
        let frame = self.frames.get(frame_id).ok_or_else(|| format!("unknown frame: {frame_id}"))?;
        let bytes = frame.as_slice();
        Ok(FrameProbe {
            frame_id: frame_id.to_string(),
            size: bytes.len(),
            hash_hex: format!("{:016x}", fnv1a64(bytes)),
            first_byte: bytes.first().copied().unwrap_or(0),
            last_byte: bytes.last().copied().unwrap_or(0),
        })
    }

    pub fn len(&self) -> usize { self.frames.len() }
    pub fn is_empty(&self) -> bool { self.frames.is_empty() }
}
