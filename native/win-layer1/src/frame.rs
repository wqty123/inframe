//! Zero-copy shared-memory frame handles (issue #37 §1 control/data-plane split).
//!
//! Image and mask bytes never travel as Base64 JSON. `CreateFileMappingW`
//! allocates a pagefile-backed mapping; IPC carries only a kernel handle,
//! byte offset and dimensions. The mapping is unmapped/closed on drop.

use serde::Serialize;
use std::collections::HashMap;

const MAX_FRAME_BYTES: usize = 256 * 1024 * 1024;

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

    pub fn meta(&self) -> &SharedFrameHandle {
        &self.meta
    }

    pub fn as_slice(&self) -> &[u8] {
        &[]
    }

    pub fn as_mut_slice(&mut self) -> &mut [u8] {
        &mut []
    }
}

/// Owns all live shared mappings created by the daemon.
#[derive(Default)]
pub struct FrameRegistry {
    next: u64,
    frames: HashMap<String, SharedFrame>,
}

impl FrameRegistry {
    pub fn create(&mut self, width: u32, height: u32, stride: Option<u32>) -> Result<SharedFrameHandle, String> {
        let stride = stride.unwrap_or(width.saturating_mul(4));
        let id = format!("frame-{}", self.next + 1);
        let frame = SharedFrame::create(width, height, stride, id)?;
        let meta = frame.meta().clone();
        self.next += 1;
        self.frames.insert(meta.frame_id.clone(), frame);
        Ok(meta)
    }

    pub fn get(&self, frame_id: &str) -> Option<&SharedFrame> {
        self.frames.get(frame_id)
    }

    pub fn get_mut(&mut self, frame_id: &str) -> Option<&mut SharedFrame> {
        self.frames.get_mut(frame_id)
    }

    pub fn close(&mut self, frame_id: &str) -> bool {
        self.frames.remove(frame_id).is_some()
    }

    pub fn len(&self) -> usize {
        self.frames.len()
    }

    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(windows)]
    fn shared_frame_readback_uses_only_a_handle_in_metadata() {
        let frame = SharedFrame::create(2, 2, 8, "frame-test".into()).expect("create mapping");
        let meta = frame.meta().clone();
        assert_eq!(meta.size, 16);
        assert_eq!(meta.stride, 8);
        assert_eq!(meta.offset, 0);
        assert_eq!(meta.encoding, "bgra8");
        let json = serde_json::to_string(&meta).expect("serialize handle");
        assert!(!json.to_lowercase().contains("base64"), "frame IPC must not inline pixels: {json}");
    }

    #[test]
    #[cfg(windows)]
    fn shared_frame_is_zero_copy_writable() {
        let mut frame = SharedFrame::create(2, 1, 8, "frame-write".into()).expect("create mapping");
        frame.as_mut_slice()[0..4].copy_from_slice(&[10, 20, 30, 40]);
        assert_eq!(&frame.as_slice()[0..4], &[10, 20, 30, 40]);
    }

    #[test]
    fn registry_rejects_invalid_dimensions_and_closes_frames() {
        let mut registry = FrameRegistry::default();
        assert!(registry.create(0, 10, None).is_err());
        assert!(registry.create(10, 10, Some(0)).is_err());
        if cfg!(windows) {
            let meta = registry.create(4, 4, None).expect("create");
            assert_eq!(registry.len(), 1);
            assert!(registry.get(&meta.frame_id).is_some());
            assert!(registry.close(&meta.frame_id));
            assert!(registry.is_empty());
        }
    }
}
