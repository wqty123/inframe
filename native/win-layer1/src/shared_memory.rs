//! Windows shared-memory data plane for large image/mask payloads.
//!
//! NDJSON remains the control plane. Pixel and mask bytes are copied once into a named
//! `CreateFileMapping` object and then consumed in-process by clients through the OS
//! memory-mapping API, avoiding multi-megabyte Base64 JSON messages.

use serde::{Deserialize, Serialize};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
#[cfg(windows)]
use std::time::{Duration, Instant};

pub const SHARED_MEMORY_MAGIC: u32 = 0x494e_4652; // "INFR"
pub const SHARED_MEMORY_VERSION: u32 = 1;
pub const SHARED_MEMORY_HEADER_BYTES: usize = 64;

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
    use windows::Win32::Foundation::LocalFree;
    use windows::Win32::Security::Authorization::ConvertStringSecurityDescriptorToSecurityDescriptorW;
    use windows::Win32::Security::SECURITY_ATTRIBUTES;
    use windows::Win32::System::Memory::{
        CreateFileMappingW, MapViewOfFile, UnmapViewOfFile, FILE_MAP_ALL_ACCESS,
        PAGE_READWRITE,
    };

    pub struct OwnedSharedMemory {
        _handle: HANDLE,
        view: windows::Win32::System::Memory::MEMORY_MAPPED_VIEW_ADDRESS,
        size: usize,
    }

    /// Resolves the process token's real user SID into a protected DACL that grants
    /// generic-all to exactly that account (same-user processes only).
    fn current_user_sddl() -> Option<String> {
        use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
        use windows::Win32::Security::{
            GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
        };
        use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
        unsafe {
            let mut token = HANDLE::default();
            OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token).ok()?;
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            if needed == 0 {
                let _ = CloseHandle(token);
                return None;
            }
            let mut buf = vec![0u8; needed as usize];
            let ok = GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                needed,
                &mut needed,
            )
            .is_ok();
            let _ = CloseHandle(token);
            if !ok {
                return None;
            }
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut sid_ptr = windows::core::PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut sid_ptr).ok()?;
            let sid = sid_ptr.to_string().ok()?;
            let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
                sid_ptr.as_ptr() as *mut core::ffi::c_void,
            )));
            Some(format!("D:P(A;;GA;;;{sid})"))
        }
    }

    impl OwnedSharedMemory {
        pub fn create(name: &str, size: usize) -> Result<Self, String> {
            if size == 0 || size > u32::MAX as usize {
                return Err(format!("invalid shared memory size {size}"));
            }
            let mut wide = name.encode_utf16().collect::<Vec<_>>();
            wide.push(0);
            unsafe {
                // Current-user-only DACL (issue #89 P0, hardened in #92): lock the
                // mapping to the caller's real User SID — `OW` (S-1-3-4 owner
                // rights) only covers the object owner and can deny a Node
                // runtime sibling process; an explicit user SID grants every
                // same-user process regardless of ownership attribution.
                let sddl_text = current_user_sddl()
                    .unwrap_or_else(|| "D:P(A;;GA;;;OW)".to_string());
                let sddl: Vec<u16> = format!("{sddl_text}\0").encode_utf16().collect();
                let mut sd = windows::Win32::Security::PSECURITY_DESCRIPTOR(std::ptr::null_mut());
                let mut attrs = SECURITY_ATTRIBUTES {
                    nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: std::ptr::null_mut(),
                    bInheritHandle: false.into(),
                };
                let mut attrs_ptr: Option<*const SECURITY_ATTRIBUTES> = None;
                if ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    PCWSTR::from_raw(sddl.as_ptr()),
                    1, // SDDL_REVISION_1
                    &mut sd,
                    None,
                )
                .is_ok()
                {
                    attrs.lpSecurityDescriptor = sd.0;
                    attrs_ptr = Some(&attrs);
                }
                let handle = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    attrs_ptr,
                    PAGE_READWRITE,
                    0,
                    size as u32,
                    PCWSTR::from_raw(wide.as_ptr()),
                )
                .map_err(|err| format!("CreateFileMappingW failed for {name}: {err}"))?;
                if !sd.0.is_null() {
                    let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(sd.0)));
                }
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

        pub fn write_at(&self, offset: usize, bytes: &[u8]) -> Result<(), String> {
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

/// Pre-allocated ring pool slot (issue #77 upgrade): a stable-named mapping reused
/// across publications so steady-state publishing costs zero CreateFileMappingW/
/// MapViewOfFile kernel churn. A slot is regenerated (new unique name) only when a
/// payload exceeds its capacity or it is evicted for budget.
#[cfg(windows)]
struct RingSlot {
    name: String,
    capacity: usize,
    memory: std::sync::Arc<OwnedSharedMemory>,
    last_published: Instant,
}

#[cfg(windows)]
const SHARED_MEMORY_RING_SLOTS: usize = 8;
static NEXT_RING_GENERATION: AtomicU64 = AtomicU64::new(1);

pub struct SharedMemoryBroker {
    #[cfg(windows)]
    slots: Mutex<Vec<RingSlot>>,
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
            #[cfg(windows)]
            slots: Mutex::new(Vec::new()),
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
        let size = SHARED_MEMORY_HEADER_BYTES + payload.len();

        #[cfg(windows)]
        {
            let header = encode_shared_memory_header(
                width,
                height,
                origin_x,
                origin_y,
                payload.len() as u32,
                frame_seq,
            );
            let name = {
                let mut slots = self
                    .slots
                    .lock()
                    .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
                // TTL retire first: stale slots free capacity for reuse below.
                slots.retain(|slot| slot.last_published.elapsed() < self.ttl);
                // Pick the least-recently-published slot big enough to reuse — zero
                // kernel-object churn on the steady-state publish path.
                // Nothing fits: create a fresh slot while under both the slot-count
                // and byte budgets, else recycle the oldest slot's name generation.
                // Ring discipline: prefer creating a fresh slot until the pool is
                // full — clients need the TTL window to open+read a publication
                // before its slot is recycled. Only once at slot-capacity or
                // byte-budget do we reuse the least-recently-published slot that
                // fits, giving ~RING_SLOTS intervening frames of read slack.
                let live_bytes: usize =
                    slots.iter().map(|slot| slot.capacity).sum();
                let pool_full = slots.len() >= SHARED_MEMORY_RING_SLOTS
                    || live_bytes + size > SHARED_MEMORY_BYTE_BUDGET;
                let pick = if pool_full {
                    slots
                        .iter()
                        .enumerate()
                        .filter(|(_, slot)| slot.capacity >= size)
                        .min_by_key(|(_, slot)| slot.last_published)
                        .map(|(idx, _)| idx)
                } else {
                    None
                };
                let idx = match pick {
                    Some(idx) => idx,
                    None => {
                        // Pool full but no slot fits: recycle the oldest slot
                        // outright — even if undersized, the pool must always admit
                        // the newest frame or a giant payload could starve the ring.
                        let idx = if pool_full {
                            slots
                                .iter()
                                .enumerate()
                                .min_by_key(|(_, slot)| slot.last_published)
                                .map(|(idx, _)| idx)
                                .unwrap_or(0)
                        } else {
                            slots.len()
                        };
                        let generation =
                            NEXT_RING_GENERATION.fetch_add(1, Ordering::Relaxed);
                        // Grow/recycle with a NEW unique name — a client holding the
                        // previous mapping keeps its (stale but consistent) pages
                        // instead of seeing the object swapped under it.
                        let name = format!(
                            "Local\\inframe-{prefix}-{}-s{idx}-g{generation}",
                            std::process::id()
                        );
                        let memory = OwnedSharedMemory::create(&name, size)?;
                        let slot = RingSlot {
                            name,
                            capacity: size,
                            memory: std::sync::Arc::new(memory),
                            last_published: Instant::now(),
                        };
                        if idx == slots.len() {
                            slots.push(slot);
                        } else {
                            slots[idx] = slot;
                        }
                        idx
                    }
                };
                let slot = &mut slots[idx];
                slot.last_published = Instant::now();
                slot.name.clone()
            };

            // Publish into the picked slot (seqlock discipline):
            // 1. poison the header magic so any in-flight reader rejects the frame,
            // 2. copy payload, 3. release-fence, 4. write the full valid header last.
            // A reader validating magic/width/height/seq can never observe a new
            // header paired with stale payload bytes.
            let memory = {
                let slots = self
                    .slots
                    .lock()
                    .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
                slots
                    .iter()
                    .find(|slot| slot.name == name)
                    .map(|slot| std::sync::Arc::clone(&slot.memory))
                    .ok_or_else(|| "ring slot vanished during publish".to_string())?
            };
            // SAFETY: slots are exclusively owned through the broker mutex while
            // publishing; readers hold their own Arc and only ever read.
            memory.write_at(0, &[0u8; 4])?;
            std::sync::atomic::fence(Ordering::Release);
            memory.write_at(SHARED_MEMORY_HEADER_BYTES, payload)?;
            std::sync::atomic::fence(Ordering::Release);
            memory.write_at(0, &header)?;

            let descriptor = SharedMemoryDescriptor {
                name,
                size_bytes: size as u64,
                header_bytes: SHARED_MEMORY_HEADER_BYTES as u32,
                width,
                height,
                origin_x,
                origin_y,
                format: format.to_string(),
                frame_seq,
            };
            Ok(descriptor)
        }
        #[cfg(not(windows))]
        {
            let _ = (payload, prefix, format, width, height, origin_x, origin_y, frame_seq);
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
                let slots = self
                    .slots
                    .lock()
                    .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
                slots
                    .iter()
                    .find(|slot| slot.name == name)
                    .map(|slot| std::sync::Arc::clone(&slot.memory))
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
        #[cfg(windows)]
        {
            self.slots
                .lock()
                .map(|slots| slots.len())
                .unwrap_or(0)
        }
        #[cfg(not(windows))]
        {
            0
        }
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
