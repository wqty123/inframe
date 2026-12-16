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

/// Diagnostic snapshot of a live frame's shared pixels (FNV-1a 64 over the
/// whole mapping) so cross-process mappers can prove both sides observe the
/// same bytes without transferring any Base64 payload.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameProbe {
    pub frame_id: String,
    pub size: usize,
    /// 16-char lowercase hex of the FNV-1a 64-bit hash of the mapped bytes.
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

    /// Duplicates the section handle into the process `pid` so that peer can
    /// `MapViewOfFile` the same pixels without any IPC/blob copy. The returned
    /// handle value is only meaningful inside the target process; the peer
    /// closes it with `CloseHandle` (or `SharedFrame::attach` drop).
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

    /// Maps a section handle that was already duplicated into *this* process.
    /// Dropping the returned view closes the duplicated handle as well.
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

    pub fn meta(&self) -> &SharedFrameHandle {
        &self.meta
    }

    pub fn duplicate_handle_to(&self, _pid: u32) -> Result<i64, String> {
        Err("shared frame handle duplication requires Windows".into())
    }

    pub fn attach(
        _handle: i64,
        _size: usize,
        _width: u32,
        _height: u32,
        _stride: u32,
        _frame_id: String,
    ) -> Result<Self, String> {
        Err("shared frame handle attachment requires Windows".into())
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

    /// Duplicates a live frame's section handle into `pid` for a peer mapper.
    pub fn duplicate(&self, frame_id: &str, pid: u32) -> Result<SharedFrameHandle, String> {
        let frame = self
            .frames
            .get(frame_id)
            .ok_or_else(|| format!("unknown frame: {frame_id}"))?;
        let mut meta = frame.meta().clone();
        meta.handle = frame.duplicate_handle_to(pid)?;
        Ok(meta)
    }

    /// Hashes the live pixels of a frame in-place (no copy crosses IPC).
    pub fn probe(&self, frame_id: &str) -> Result<FrameProbe, String> {
        let frame = self
            .frames
            .get(frame_id)
            .ok_or_else(|| format!("unknown frame: {frame_id}"))?;
        let bytes = frame.as_slice();
        Ok(FrameProbe {
            frame_id: frame_id.to_string(),
            size: bytes.len(),
            hash_hex: format!("{:016x}", fnv1a64(bytes)),
            first_byte: bytes.first().copied().unwrap_or(0),
            last_byte: bytes.last().copied().unwrap_or(0),
        })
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
    fn probe_hashes_live_shared_bytes_and_fails_closed_on_unknown_frames() {
        assert!(fnv1a64(b"").to_string().len() > 0);
        let mut registry = FrameRegistry::default();
        assert!(registry.probe("missing").is_err());
        if cfg!(windows) {
            let meta = registry.create(2, 1, Some(8)).expect("create");
            let empty_hash = format!("{:016x}", fnv1a64(&[0u8; 8]));
            let probe = registry.probe(&meta.frame_id).expect("probe");
            assert_eq!(probe.size, 8);
            assert_eq!(probe.hash_hex, empty_hash);
            assert_eq!((probe.first_byte, probe.last_byte), (0, 0));
            {
                let frame = registry.get_mut(&meta.frame_id).expect("frame");
                frame.as_mut_slice()[0] = 0xa5;
                frame.as_mut_slice()[7] = 0x5a;
            }
            let probe = registry.probe(&meta.frame_id).expect("probe");
            assert_eq!((probe.first_byte, probe.last_byte), (0xa5, 0x5a));
            assert_ne!(probe.hash_hex, empty_hash);
        }
    }

    #[test]
    fn registry_rejects_invalid_dimensions_and_closes_frames() {
        let mut registry = FrameRegistry::default();
        assert!(registry.create(0, 10, None).is_err());
        assert!(registry.create(10, 10, Some(0)).is_err());
        assert!(registry.duplicate("missing", 1234).is_err());
        if cfg!(windows) {
            let meta = registry.create(4, 4, None).expect("create");
            assert_eq!(registry.len(), 1);
            assert!(registry.get(&meta.frame_id).is_some());
            assert!(registry.duplicate(&meta.frame_id, 0).is_err());
            assert!(registry.duplicate(&meta.frame_id, u32::MAX).is_err());
            assert!(registry.close(&meta.frame_id));
            assert!(registry.is_empty());
        }
    }

    #[test]
    #[ignore]
    #[cfg(windows)]
    fn frame_dup_child_helper() {
        if std::env::var("INFRAME_FRAME_DUP_CHILD").is_err() {
            return;
        }
        use std::io::{BufRead, Write};
        let mut line = String::new();
        std::io::stdin().lock().read_line(&mut line).expect("child read handle line");
        let parts: Vec<&str> = line.trim().split(':').collect();
        assert_eq!(parts.len(), 4, "bad handle line: {line:?}");
        let handle: i64 = parts[0].parse().expect("handle");
        let size: usize = parts[1].parse().expect("size");
        let width: u32 = parts[2].parse().expect("width");
        let height: u32 = parts[3].parse().expect("height");
        let mut view = SharedFrame::attach(handle, size, width, height, width * 4, "child".into())
            .expect("attach duplicated handle");
        view.as_mut_slice()[0..4].copy_from_slice(&[0x11, 0x22, 0x33, 0x44]);
        println!("INFRAME_FRAME_DUP_CHILD_ATTACHED");
        std::io::stdout().flush().expect("flush child stdout");
        let mut done = String::new();
        let _ = std::io::stdin().lock().read_line(&mut done);
        drop(view);
    }

    #[test]
    #[cfg(windows)]
    fn frame_handle_duplication_is_mappable_in_another_process() {
        use std::io::Write;
        use std::process::{Command, Stdio};
        use std::time::{Duration, Instant};

        let mut frame = SharedFrame::create(2, 2, 8, "frame-dup".into()).expect("create");
        assert_eq!(&frame.as_slice()[0..4], &[0, 0, 0, 0]);

        let mut child = Command::new(std::env::current_exe().expect("current exe"))
            .args([
                "--exact",
                "frame::tests::frame_dup_child_helper",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env("INFRAME_FRAME_DUP_CHILD", "1")
            .stdin(Stdio::piped())
            .stdout(Stdio::inherit())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn child test process");

        let handle = frame
            .duplicate_handle_to(child.id())
            .expect("DuplicateHandle into child process");
        assert_ne!(handle, frame.meta().handle, "duplicated handle must be a new handle value");
        {
            let stdin = child.stdin.as_mut().expect("child stdin");
            writeln!(stdin, "{handle}:{}:{}:{}", frame.meta().size, frame.meta().width, frame.meta().height)
                .expect("write handle to child");
            stdin.flush().expect("flush handle line");
        }

        let deadline = Instant::now() + Duration::from_secs(5);
        while frame.as_slice()[0..4] != [0x11, 0x22, 0x33, 0x44] {
            assert!(Instant::now() < deadline, "child never wrote through the duplicated mapping");
            std::thread::sleep(Duration::from_millis(10));
        }
        // Parent write is visible through the same section in the child.
        frame.as_mut_slice()[4..8].copy_from_slice(&[0x55, 0x66, 0x77, 0x88]);
        {
            let stdin = child.stdin.as_mut().expect("child stdin");
            writeln!(stdin, "done").expect("release child");
            stdin.flush().expect("flush release");
        }
        let status = child.wait().expect("wait child");
        assert!(status.success(), "child test failed: {status:?}");
    }
}
