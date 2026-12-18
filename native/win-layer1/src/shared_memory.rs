//! Windows shared-memory data plane for large image/mask payloads.
//!
//! NDJSON remains the control plane. Pixel and mask bytes are copied once into a named
//! `CreateFileMapping` object and then consumed in-process by clients through the OS
//! memory-mapping API, avoiding multi-megabyte Base64 JSON messages.

use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(windows)]
use std::time::{Duration, Instant};

pub const SHARED_MEMORY_MAGIC: u32 = 0x494e_4652; // "INFR"
pub const SHARED_MEMORY_VERSION: u32 = 1;
pub const SHARED_MEMORY_HEADER_BYTES: usize = 64;
static NEXT_SHARED_MEMORY_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SharedMemoryDescriptor {
    pub name: String,
    pub size_bytes: u64,
    pub header_bytes: u32,
    pub width: u32,
    pub height: u32,
    pub origin_x: i32,
    pub origin_y: i32,
    pub format: String,
    pub frame_seq: u64,
}

pub fn encode_shared_memory_header(
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    payload_bytes: u32,
    frame_seq: u64,
) -> [u8; SHARED_MEMORY_HEADER_BYTES] {
    let mut header = [0u8; SHARED_MEMORY_HEADER_BYTES];
    header[0..4].copy_from_slice(&SHARED_MEMORY_MAGIC.to_le_bytes());
    header[4..8].copy_from_slice(&SHARED_MEMORY_VERSION.to_le_bytes());
    header[8..12].copy_from_slice(&width.to_le_bytes());
    header[12..16].copy_from_slice(&height.to_le_bytes());
    header[16..20].copy_from_slice(&origin_x.to_le_bytes());
    header[20..24].copy_from_slice(&origin_y.to_le_bytes());
    header[24..28].copy_from_slice(&payload_bytes.to_le_bytes());
    header[28..36].copy_from_slice(&frame_seq.to_le_bytes());
    header
}

#[cfg(windows)]
mod platform {
    use windows::core::PCWSTR;
    use windows::Win32::Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE};
    use windows::Win32::System::Memory::{
        CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS, PAGE_READWRITE,
    };

    pub struct OwnedSharedMemory {
        _handle: HANDLE,
        view: windows::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS,
        size: usize,
    }

    impl OwnedSharedMemory {
        pub fn create(name: &str, size: usize) -> Result<Self, String> {
            if size == 0 || size > u32::MAX as usize {
                return Err(format!("invalid shared memory size {size}"));
            }
            let mut wide = name.encode_utf16().collect::<Vec<_>>();
            wide.push(0);
            unsafe {
                let handle = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    None,
                    PAGE_READWRITE,
                    0,
                    size as u32,
                    PCWSTR::from_raw(wide.as_ptr()),
                )
                .map_err(|err| format!("CreateFileMappingW failed for {name}: {err}"))?;
                let view = MapViewOfFile(handle, FILE_MAP_ALL_ACCESS, 0, 0, size);
                if view.Value.is_null() {
                    let _ = CloseHandle(handle);
                    return Err(format!("MapViewOfFile failed for {name}"));
                }
                Ok(Self {
                    _handle: handle,
                    view,
                    size,
                })
            }
        }

        pub fn read(&self) -> Vec<u8> {
            let mut bytes = vec![0u8; self.size];
            unsafe {
                std::ptr::copy_nonoverlapping(
                    self.view.Value.cast::<u8>(),
                    bytes.as_mut_ptr(),
                    self.size,
                );
            }
            bytes
        }

        pub fn write_at(&mut self, offset: usize, bytes: &[u8]) -> Result<(), String> {
            if offset + bytes.len() > self.size {
                return Err(format!(
                    "shared memory payload {} at offset {} exceeds mapping {}",
                    bytes.len(),
                    offset,
                    self.size
                ));
            }
            unsafe {
                std::ptr::copy_nonoverlapping(
                    bytes.as_ptr(),
                    self.view.Value.cast::<u8>().add(offset),
                    bytes.len(),
                );
            }
            Ok(())
        }
    }

    impl Drop for OwnedSharedMemory {
        fn drop(&mut self) {
            unsafe {
                let _ = UnmapViewOfFile(self.view);
                let _ = CloseHandle(self._handle);
            }
        }
    }

    unsafe impl Send for OwnedSharedMemory {}

    // Read-only after publication: payload+header are written once before the entry is
    // ever shared, so concurrent reads through Arc are data-race free.
    unsafe impl Sync for OwnedSharedMemory {}
}

#[cfg(windows)]
use platform::OwnedSharedMemory;

/// Total byte budget replaces frame-count capping (issue #77): 64 frames of 4K BGRA
/// pinned up to 2.1GB of page file. A 96MB aggregate budget bounds memory regardless of
/// frame size mix while comfortably holding several full-screen captures.
#[cfg(windows)]
const SHARED_MEMORY_BYTE_BUDGET: usize = 96 * 1024 * 1024;

struct BrokerEntry {
    #[cfg(windows)]
    created: Instant,
    #[cfg(windows)]
    size_bytes: usize,
    #[cfg(windows)]
    memory: std::sync::Arc<OwnedSharedMemory>,
}

pub struct SharedMemoryBroker {
    entries: Mutex<HashMap<String, BrokerEntry>>,
    #[cfg(windows)]
    ttl: Duration,
}

impl Default for SharedMemoryBroker {
    fn default() -> Self {
        Self::new()
    }
}

impl SharedMemoryBroker {
    pub fn new() -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            #[cfg(windows)]
            ttl: Duration::from_secs(30),
        }
    }

    /// Publishes a payload in a fresh named mapping. Mappings are retained briefly so
    /// clients have time to open the name after receiving the NDJSON control response.
    #[allow(clippy::too_many_arguments)]
    pub fn publish(
        &self,
        prefix: &str,
        format: &str,
        width: u32,
        height: u32,
        origin_x: i32,
        origin_y: i32,
        frame_seq: u64,
        payload: &[u8],
    ) -> Result<SharedMemoryDescriptor, String> {
        if payload.len() > u32::MAX as usize - SHARED_MEMORY_HEADER_BYTES {
            return Err("shared memory payload is too large".into());
        }
        let id = NEXT_SHARED_MEMORY_ID.fetch_add(1, Ordering::Relaxed);
        let name = format!("Local\\inframe-{prefix}-{}-{id}", std::process::id());
        let size = SHARED_MEMORY_HEADER_BYTES + payload.len();
        let descriptor = SharedMemoryDescriptor {
            name: name.clone(),
            size_bytes: size as u64,
            header_bytes: SHARED_MEMORY_HEADER_BYTES as u32,
            width,
            height,
            origin_x,
            origin_y,
            format: format.to_string(),
            frame_seq,
        };

        #[cfg(windows)]
        {
            let mut memory = OwnedSharedMemory::create(&name, size)?;
            let header = encode_shared_memory_header(
                width,
                height,
                origin_x,
                origin_y,
                payload.len() as u32,
                frame_seq,
            );
            // Write in two parts with no intermediate concatenated Vec (issue #65 P1):
            // payload bytes first, then the header LAST with a release fence. A reader
            // that validates the header's magic/seq therefore can never observe a new
            // header paired with stale payload bytes — the dangling-read window is closed.
            memory.write_at(SHARED_MEMORY_HEADER_BYTES, payload)?;
            std::sync::atomic::fence(Ordering::Release);
            memory.write_at(0, &header)?;
            let mut entries = self
                .entries
                .lock()
                .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
            entries.retain(|_, entry| entry.created.elapsed() < self.ttl);
            // Byte-budget eviction (issue #77): evict oldest-first until the incoming
            // frame fits the aggregate budget, so page-file usage stays bounded no
            // matter how large individual captures get.
            let mut live_bytes: usize = entries.values().map(|entry| entry.size_bytes).sum();
            while live_bytes + size > SHARED_MEMORY_BYTE_BUDGET && !entries.is_empty() {
                let Some(oldest) = entries
                    .iter()
                    .min_by_key(|(_, entry)| entry.created)
                    .map(|(name, _)| name.clone())
                else {
                    break;
                };
                if let Some(evicted) = entries.remove(&oldest) {
                    live_bytes = live_bytes.saturating_sub(evicted.size_bytes);
                }
            }
            entries.insert(
                name,
                BrokerEntry {
                    created: Instant::now(),
                    size_bytes: size,
                    memory: std::sync::Arc::new(memory),
                },
            );
            Ok(descriptor)
        }
        #[cfg(not(windows))]
        {
            let _ = (descriptor, payload);
            Err("Windows CreateFileMapping shared memory is only available on Windows".into())
        }
    }

    /// Copies a retained mapping back into the daemon. This is used only when a portal
    /// patch needs durable pixels after the short control-plane publication TTL; clients
    /// still consume the normal zero-copy mapping path directly.
    pub fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        #[cfg(windows)]
        {
            // Clone the Arc under the lock, copy outside it (issue #77): multi-megabyte
            // memcpy inside the mutex blocked every concurrent frame publication.
            let memory = {
                let entries = self
                    .entries
                    .lock()
                    .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
                entries.get(name).map(|entry| std::sync::Arc::clone(&entry.memory))
            };
            Ok(memory.map(|memory| memory.read()))
        }
        #[cfg(not(windows))]
        {
            let _ = name;
            Ok(None)
        }
    }

    pub fn retained_count(&self) -> usize {
        self.entries
            .lock()
            .map(|entries| entries.len())
            .unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn shared_memory_header_has_magic_geometry_and_payload_size() {
        let header = encode_shared_memory_header(512, 256, -10, 20, 1024, 77);
        assert_eq!(
            u32::from_le_bytes(header[0..4].try_into().unwrap()),
            SHARED_MEMORY_MAGIC
        );
        assert_eq!(
            u32::from_le_bytes(header[4..8].try_into().unwrap()),
            SHARED_MEMORY_VERSION
        );
        assert_eq!(u32::from_le_bytes(header[8..12].try_into().unwrap()), 512);
        assert_eq!(u32::from_le_bytes(header[12..16].try_into().unwrap()), 256);
        assert_eq!(i32::from_le_bytes(header[16..20].try_into().unwrap()), -10);
        assert_eq!(i32::from_le_bytes(header[20..24].try_into().unwrap()), 20);
        assert_eq!(u32::from_le_bytes(header[24..28].try_into().unwrap()), 1024);
        assert_eq!(u64::from_le_bytes(header[28..36].try_into().unwrap()), 77);
    }
}
