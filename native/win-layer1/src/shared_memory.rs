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
/// Offset of the 32-bit little-endian seqlock counter inside the 64-byte header
/// (issue #103). Bytes 0..36 are the documented header fields (`frameSeq` stays at
/// 28..36 so existing runtime parsers keep working); bytes 36..40 carry the odd/even
/// publish sequence and bytes 40..64 are the optional generic frame metadata tail
/// (round 30 proposal 44). A reader samples the sequence before and after
/// copying: odd means a publish is in flight, a changed even value means the copy
/// raced a publish and must be retried.
pub const SHARED_MEMORY_SEQLOCK_OFFSET: usize = 36;
/// Bytes of the header covered by the frame fields (magic..frameSeq). The seqlock
/// counter at [36..40] is written separately so publishing the header never resets it.
pub const SHARED_MEMORY_FIELDS_BYTES: usize = SHARED_MEMORY_SEQLOCK_OFFSET;
/// Byte offset of the optional generic frame metadata tail. The legacy `[0..40)`
/// header layout stays byte-for-byte unchanged (`[36..40)` is the seqlock, never
/// metadata); the tail occupies the formerly zero `[40..64)` region.
pub const SHARED_MEMORY_METADATA_OFFSET: usize = 40;
/// `qpc_tick: u64` at `[40..48)`: producer performance-counter sample (0 = unknown).
pub const SHARED_MEMORY_QPC_TICK_OFFSET: usize = 40;
/// `source_hwnd: u64` at `[48..56)`: source window handle bit pattern (0 = none).
pub const SHARED_MEMORY_SOURCE_HWND_OFFSET: usize = 48;
/// `kind_and_flags: u32` at `[56..60)`: capture kind/flags bitfield (0 = unspecified).
pub const SHARED_MEMORY_KIND_AND_FLAGS_OFFSET: usize = 56;
/// Reserved tail word at `[60..64)`: always published as zero.
pub const SHARED_MEMORY_METADATA_RESERVED_OFFSET: usize = 60;
/// Total bytes of the metadata tail (`[40..64)`), including the reserved zero word.
pub const SHARED_MEMORY_METADATA_BYTES: usize =
    SHARED_MEMORY_HEADER_BYTES - SHARED_MEMORY_METADATA_OFFSET;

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

/// Generic, producer-optional frame metadata stored in the header tail `[40..64)`.
/// Every field defaults to zero, so legacy publishers that call [`encode_shared_memory_header`]
/// or [`SharedMemoryBroker::publish`] keep emitting the exact previous header bytes.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SharedMemoryFrameMetadata {
    /// Producer performance-counter tick at publication (0 = unknown).
    pub qpc_tick: u64,
    /// Originating top-level window handle as a u64 bit pattern (0 = none).
    pub source_hwnd: u64,
    /// Producer-defined capture kind/flags bitfield (0 = unspecified).
    pub kind_and_flags: u32,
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

/// Encodes the 24-byte metadata tail exactly as it is published at `[40..64)`.
/// Bytes `[60..64)` are reserved and always zero, independent of the caller.
pub fn encode_shared_memory_frame_metadata(
    metadata: &SharedMemoryFrameMetadata,
) -> [u8; SHARED_MEMORY_METADATA_BYTES] {
    let mut tail = [0u8; SHARED_MEMORY_METADATA_BYTES];
    tail[0..8].copy_from_slice(&metadata.qpc_tick.to_le_bytes());
    tail[8..16].copy_from_slice(&metadata.source_hwnd.to_le_bytes());
    tail[16..20].copy_from_slice(&metadata.kind_and_flags.to_le_bytes());
    tail
}

/// Decodes the metadata tail from a complete 64-byte header snapshot. Returns
/// `None` when the slice is too short to contain the documented tail.
pub fn decode_shared_memory_frame_metadata(
    header: &[u8],
) -> Option<SharedMemoryFrameMetadata> {
    if header.len() < SHARED_MEMORY_HEADER_BYTES {
        return None;
    }
    let tail = &header[SHARED_MEMORY_METADATA_OFFSET..SHARED_MEMORY_HEADER_BYTES];
    Some(SharedMemoryFrameMetadata {
        qpc_tick: u64::from_le_bytes(tail[0..8].try_into().ok()?),
        source_hwnd: u64::from_le_bytes(tail[8..16].try_into().ok()?),
        kind_and_flags: u32::from_le_bytes(tail[16..20].try_into().ok()?),
    })
}

/// Encodes a full header with generic frame metadata in the `[40..64)` tail.
/// The legacy `[0..40)` bytes are identical to [`encode_shared_memory_header`].
#[allow(clippy::too_many_arguments)]
pub fn encode_shared_memory_header_with_metadata(
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    payload_bytes: u32,
    frame_seq: u64,
    metadata: SharedMemoryFrameMetadata,
) -> [u8; SHARED_MEMORY_HEADER_BYTES] {
    let mut header = encode_shared_memory_header(
        width,
        height,
        origin_x,
        origin_y,
        payload_bytes,
        frame_seq,
    );
    header[SHARED_MEMORY_METADATA_OFFSET..]
        .copy_from_slice(&encode_shared_memory_frame_metadata(&metadata));
    header
}

#[cfg(windows)]
/// Resolves the process token's real user SID into a protected DACL that grants
/// generic-all to exactly that account (same-user processes only). Fails closed
/// (issue #92): callers must treat `Err` as "do not create the object", never as a
/// reason to fall back to a default or `OW` descriptor.
pub(crate) fn current_user_sddl() -> Result<String, String> {
    use windows::Win32::Security::Authorization::ConvertSidToStringSidW;
    use windows::Win32::Security::{
        GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER,
    };
    use windows::Win32::Foundation::{CloseHandle, LocalFree, HANDLE};
    use windows::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};
    unsafe {
        let mut token = HANDLE::default();
        OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token)
            .map_err(|err| format!("OpenProcessToken failed: {err}"))?;
        let result = (|| -> Result<String, String> {
            let mut needed = 0u32;
            let _ = GetTokenInformation(token, TokenUser, None, 0, &mut needed);
            if needed == 0 {
                return Err("GetTokenInformation(TokenUser) returned no size".into());
            }
            let mut buf = vec![0u8; needed as usize];
            GetTokenInformation(
                token,
                TokenUser,
                Some(buf.as_mut_ptr() as *mut core::ffi::c_void),
                needed,
                &mut needed,
            )
            .map_err(|err| format!("GetTokenInformation(TokenUser) failed: {err}"))?;
            let user = &*(buf.as_ptr() as *const TOKEN_USER);
            let mut sid_ptr = windows::core::PWSTR::null();
            ConvertSidToStringSidW(user.User.Sid, &mut sid_ptr)
                .map_err(|err| format!("ConvertSidToStringSidW failed: {err}"))?;
            let sid = sid_ptr
                .to_string()
                .map_err(|_| "user SID is not valid UTF-16".to_string());
            let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(
                sid_ptr.as_ptr() as *mut core::ffi::c_void,
            )));
            let sid = sid?;
            if sid.is_empty() {
                return Err("user SID string is empty".into());
            }
            Ok(format!("D:P(A;;GA;;;{sid})"))
        })();
        let _ = CloseHandle(token);
        result
    }
}

#[cfg(windows)]
mod platform {
    use super::SHARED_MEMORY_SEQLOCK_OFFSET;
    use std::sync::atomic::Ordering;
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
                // Fail closed (issue #92/#103): a SID/SDDL resolution failure must
                // never silently downgrade to a permissive/default descriptor.
                let sddl_text = super::current_user_sddl()?;
                let sddl: Vec<u16> = format!("{sddl_text}\0").encode_utf16().collect();
                let mut sd = windows::Win32::Security::PSECURITY_DESCRIPTOR(std::ptr::null_mut());
                ConvertStringSecurityDescriptorToSecurityDescriptorW(
                    PCWSTR::from_raw(sddl.as_ptr()),
                    1, // SDDL_REVISION_1
                    &mut sd,
                    None,
                )
                .map_err(|err| {
                    format!("ConvertStringSecurityDescriptorToSecurityDescriptorW failed: {err}")
                })?;
                // RAII free: every error path (including CreateFileMappingW failure)
                // must release the descriptor (previously `?` leaked it).
                struct SecurityDescriptorGuard(windows::Win32::Security::PSECURITY_DESCRIPTOR);
                impl Drop for SecurityDescriptorGuard {
                    fn drop(&mut self) {
                        if !self.0 .0.is_null() {
                            unsafe {
                                let _ = LocalFree(Some(windows::Win32::Foundation::HLOCAL(self.0 .0)));
                            }
                        }
                    }
                }
                let _sd_guard = SecurityDescriptorGuard(sd);
                let attrs = SECURITY_ATTRIBUTES {
                    nLength: std::mem::size_of::<SECURITY_ATTRIBUTES>() as u32,
                    lpSecurityDescriptor: sd.0,
                    bInheritHandle: false.into(),
                };
                let handle = CreateFileMappingW(
                    INVALID_HANDLE_VALUE,
                    Some(&attrs),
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
            // Seqlock snapshot (issue #103): a publish may be racing this copy.
            // Retry until the sequence is unchanged and even; the bound only guards
            // against a wedged writer so the caller never spins forever.
            let mut fallback = Vec::new();
            for attempt in 0..65_536 {
                let before = self.seqlock_load(Ordering::Acquire);
                if before & 1 == 1 {
                    // A writer is copying a multi-megabyte payload: yield instead of
                    // burning a full core, and keep retrying long enough for that copy
                    // to finish rather than giving up early with an empty snapshot.
                    std::thread::yield_now();
                    continue;
                }
                let mut bytes = vec![0u8; self.size];
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        self.view.Value.cast::<u8>(),
                        bytes.as_mut_ptr(),
                        self.size,
                    );
                }
                std::sync::atomic::fence(Ordering::Acquire);
                let after = self.seqlock_load(Ordering::Acquire);
                if before == after {
                    return bytes;
                }
                if attempt == 65_535 {
                    fallback = bytes;
                }
                std::thread::yield_now();
            }
            fallback
        }

        pub(crate) fn seqlock_load(&self, order: Ordering) -> u32 {
            unsafe {
                (self
                    .view
                    .Value
                    .cast::<u8>()
                    .add(SHARED_MEMORY_SEQLOCK_OFFSET) as *const std::sync::atomic::AtomicU32)
                    .as_ref()
                    .expect("seqlock offset inside mapping")
                    .load(order)
            }
        }

        pub(crate) fn seqlock_store(&self, value: u32, order: Ordering) {
            unsafe {
                (self
                    .view
                    .Value
                    .cast::<u8>()
                    .add(SHARED_MEMORY_SEQLOCK_OFFSET) as *const std::sync::atomic::AtomicU32)
                    .as_ref()
                    .expect("seqlock offset inside mapping")
                    .store(value, order)
            }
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
    /// Serializes publications that picked this slot (issue #103). The previous code
    /// released the broker mutex before copying payload bytes, so two concurrent
    /// publishers could write the same mapping at once (torn frames / data race).
    write_lock: std::sync::Arc<Mutex<()>>,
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
    /// Backward-compatible entry point: the optional header-tail metadata is all zero.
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
        self.publish_with_metadata(
            prefix,
            format,
            width,
            height,
            origin_x,
            origin_y,
            frame_seq,
            payload,
            SharedMemoryFrameMetadata::default(),
        )
    }

    /// Same publication path as [`Self::publish`], plus generic frame metadata written
    /// into the header tail (`[40..64)`). The tail is published inside the same
    /// odd/even seqlock window as the legacy `[0..36)` fields, so a reader that accepts
    /// a stable sequence sees one coherent snapshot of both header regions.
    #[allow(clippy::too_many_arguments)]
    pub fn publish_with_metadata(
        &self,
        prefix: &str,
        format: &str,
        width: u32,
        height: u32,
        origin_x: i32,
        origin_y: i32,
        frame_seq: u64,
        payload: &[u8],
        metadata: SharedMemoryFrameMetadata,
    ) -> Result<SharedMemoryDescriptor, String> {
        if payload.len() > u32::MAX as usize - SHARED_MEMORY_HEADER_BYTES {
            return Err("shared memory payload is too large".into());
        }
        let size = SHARED_MEMORY_HEADER_BYTES + payload.len();

        #[cfg(windows)]
        {
            let header = encode_shared_memory_header_with_metadata(
                width,
                height,
                origin_x,
                origin_y,
                payload.len() as u32,
                frame_seq,
                metadata,
            );
            // Strict byte budget (issue #103): a single publication may not exceed it
            // either — refusing is safer than letting the ring grow past 96MB.
            if size > SHARED_MEMORY_BYTE_BUDGET {
                return Err(format!(
                    "shared memory publication {size} bytes exceeds the {SHARED_MEMORY_BYTE_BUDGET} byte budget"
                ));
            }
            let (name, memory, write_lock) = {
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
                let mut live_bytes: usize = slots.iter().map(|slot| slot.capacity).sum();
                let pool_full = slots.len() >= SHARED_MEMORY_RING_SLOTS
                    || live_bytes.saturating_add(size) > SHARED_MEMORY_BYTE_BUDGET;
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
                match pick {
                    Some(idx) => {
                        let slot = &mut slots[idx];
                        slot.last_published = Instant::now();
                        (
                            slot.name.clone(),
                            std::sync::Arc::clone(&slot.memory),
                            std::sync::Arc::clone(&slot.write_lock),
                        )
                    }
                    None => {
                        // Enforce both budgets with a while loop (issue #103): evict the
                        // oldest slots until a fresh mapping fits. The old single-shot
                        // recycle ignored the new payload's larger capacity and could
                        // leave the total above the 96MB budget.
                        while !slots.is_empty()
                            && (slots.len() >= SHARED_MEMORY_RING_SLOTS
                                || live_bytes.saturating_add(size) > SHARED_MEMORY_BYTE_BUDGET)
                        {
                            let oldest = slots
                                .iter()
                                .enumerate()
                                .min_by_key(|(_, slot)| slot.last_published)
                                .map(|(idx, _)| idx)
                                .unwrap_or(0);
                            live_bytes = live_bytes.saturating_sub(slots.remove(oldest).capacity);
                        }
                        let generation =
                            NEXT_RING_GENERATION.fetch_add(1, Ordering::Relaxed);
                        // Grow/recycle with a NEW unique name — a client holding the
                        // previous mapping keeps its (stale but consistent) pages
                        // instead of seeing the object swapped under it.
                        let name = format!(
                            "Local\\inframe-{prefix}-{}-s{}-g{generation}",
                            std::process::id(),
                            slots.len()
                        );
                        let memory = OwnedSharedMemory::create(&name, size)?;
                        let write_lock = std::sync::Arc::new(Mutex::new(()));
                        let slot = RingSlot {
                            name: name.clone(),
                            capacity: size,
                            memory: std::sync::Arc::new(memory),
                            last_published: Instant::now(),
                            write_lock: std::sync::Arc::clone(&write_lock),
                        };
                        slots.push(slot);
                        (
                            name,
                            std::sync::Arc::clone(
                                &slots.last().expect("slot just pushed").memory,
                            ),
                            write_lock,
                        )
                    }
                }
            };

            // Per-slot write lock: only one publisher mutates this mapping at a time
            // (issue #103). Readers rely on the seqlock below.
            let _write_guard = write_lock
                .lock()
                .map_err(|_| "ring slot write lock poisoned".to_string())?;

            // Seqlock publication (issue #103):
            // 1. store an odd sequence so seqlock readers know a publish is in flight,
            // 2. poison the header magic so non-seqlock readers also reject the frame,
            // 3. copy payload, 4. write the header tail metadata (40..64) and the legacy
            // header fields (0..36, magic last) while the sequence is odd,
            // 5. store the next even sequence with Release ordering.
            // `frameSeq` keeps its documented offset (28..36); the sequence lives in
            // the previously reserved 36..40 bytes so runtime parsers stay compatible.
            let odd = memory.seqlock_load(Ordering::Relaxed).wrapping_add(1) | 1;
            memory.seqlock_store(odd, Ordering::Release);
            let write_result = (|| -> Result<(), String> {
                memory.write_at(0, &[0u8; 4])?;
                std::sync::atomic::fence(Ordering::Release);
                memory.write_at(SHARED_MEMORY_HEADER_BYTES, payload)?;
                std::sync::atomic::fence(Ordering::Release);
                // Tail metadata is part of the same seqlock publish window. Write it
                // before the legacy fields (magic last) so even a reader that only
                // checks magic cannot observe a half-populated metadata tail.
                memory.write_at(
                    SHARED_MEMORY_METADATA_OFFSET,
                    &header[SHARED_MEMORY_METADATA_OFFSET..],
                )?;
                std::sync::atomic::fence(Ordering::Release);
                memory.write_at(0, &header[..SHARED_MEMORY_FIELDS_BYTES])?;
                std::sync::atomic::fence(Ordering::Release);
                Ok(())
            })();
            // Always publish an even sequence, even on failure, so readers never wedge.
            memory.seqlock_store(odd.wrapping_add(1), Ordering::Release);
            write_result?;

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
            let _ = (
                payload,
                prefix,
                format,
                width,
                height,
                origin_x,
                origin_y,
                frame_seq,
                metadata,
            );
            Err("Windows CreateFileMapping shared memory is only available on Windows".into())
        }
    }

    /// Copies a retained mapping back into the daemon. This is used only when a portal
    /// patch needs durable pixels after the short control-plane publication TTL; clients
    /// still consume the normal zero-copy mapping path directly.
    pub fn read(&self, name: &str) -> Result<Option<Vec<u8>>, String> {
        #[cfg(windows)]
        {
            self.retire_expired();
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
            self.retire_expired();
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

    /// Drops mappings whose retention window elapsed (issue #103 cleanup). Callers
    /// that already hold an `Arc` keep their mapping alive until they finish reading.
    #[cfg(windows)]
    fn retire_expired(&self) {
        if let Ok(mut slots) = self.slots.lock() {
            slots.retain(|slot| slot.last_published.elapsed() < self.ttl);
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
        // The seqlock counter occupies 36..40 and is not part of the frame fields.
        assert_eq!(SHARED_MEMORY_SEQLOCK_OFFSET, 36);
        assert_eq!(header[SHARED_MEMORY_SEQLOCK_OFFSET..40], [0, 0, 0, 0]);
        // Legacy callers (no metadata argument) leave the entire tail zero.
        assert_eq!(header[40..64], [0u8; SHARED_MEMORY_METADATA_BYTES]);
    }

    #[test]
    fn shared_memory_tail_metadata_roundtrips_at_documented_offsets() {
        assert_eq!(SHARED_MEMORY_QPC_TICK_OFFSET, 40);
        assert_eq!(SHARED_MEMORY_SOURCE_HWND_OFFSET, 48);
        assert_eq!(SHARED_MEMORY_KIND_AND_FLAGS_OFFSET, 56);
        assert_eq!(SHARED_MEMORY_METADATA_RESERVED_OFFSET, 60);
        assert_eq!(SHARED_MEMORY_METADATA_BYTES, 24);

        let metadata = SharedMemoryFrameMetadata {
            qpc_tick: 0x1122_3344_5566_7788,
            source_hwnd: 0x99aa_bbcc_ddee_ff00,
            kind_and_flags: 0xa1b2_c3d4,
        };
        let legacy = encode_shared_memory_header(512, 256, -10, 20, 1024, 77);
        let header =
            encode_shared_memory_header_with_metadata(512, 256, -10, 20, 1024, 77, metadata);
        // The legacy [0..40) layout stays byte-for-byte identical (including seqlock space).
        assert_eq!(
            header[..SHARED_MEMORY_SEQLOCK_OFFSET],
            legacy[..SHARED_MEMORY_SEQLOCK_OFFSET]
        );
        assert_eq!(header[SHARED_MEMORY_SEQLOCK_OFFSET..40], [0u8; 4]);
        assert_eq!(header[40..48], metadata.qpc_tick.to_le_bytes());
        assert_eq!(header[48..56], metadata.source_hwnd.to_le_bytes());
        assert_eq!(header[56..60], metadata.kind_and_flags.to_le_bytes());
        assert_eq!(header[60..64], [0u8; 4]);
        assert_eq!(decode_shared_memory_frame_metadata(&header), Some(metadata));
        assert_eq!(decode_shared_memory_frame_metadata(&header[..63]), None);
        // Old callers without metadata leave the entire tail zero.
        assert_eq!(
            legacy[SHARED_MEMORY_METADATA_OFFSET..],
            [0u8; SHARED_MEMORY_METADATA_BYTES]
        );
    }

    #[cfg(windows)]
    #[test]
    fn publish_read_roundtrip_uses_same_user_dacl_and_even_seqlock() {
        let broker = SharedMemoryBroker::new();
        let payload = vec![7u8; 64];
        let descriptor = broker
            .publish("test", "mask8", 8, 8, -4, 6, 42, &payload)
            .expect("same-user DACL publication must succeed");
        assert_eq!(descriptor.frame_seq, 42);
        let bytes = broker
            .read(&descriptor.name)
            .expect("read must not fail")
            .expect("mapping must be retained");
        assert_eq!(bytes.len(), SHARED_MEMORY_HEADER_BYTES + payload.len());
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), SHARED_MEMORY_MAGIC);
        assert_eq!(u64::from_le_bytes(bytes[28..36].try_into().unwrap()), 42);
        assert_eq!(&bytes[SHARED_MEMORY_HEADER_BYTES..], &payload[..]);
        let seq = u32::from_le_bytes(
            bytes[SHARED_MEMORY_SEQLOCK_OFFSET..40].try_into().unwrap(),
        );
        assert_eq!(seq % 2, 0, "seqlock must rest on an even sequence after publish");
        assert_eq!(bytes[40..64], [0u8; SHARED_MEMORY_METADATA_BYTES]);

        // Fill the 8-slot ring and publish beyond it so a slot is reused: the seqlock
        // sequence must keep advancing on that mapping (never reset by the header write).
        let mut last = descriptor;
        for frame_seq in 43..53u64 {
            last = broker
                .publish("test", "mask8", 8, 8, -4, 6, frame_seq, &payload)
                .expect("follow-up publication must succeed");
        }
        let bytes = broker
            .read(&last.name)
            .expect("read must not fail")
            .expect("mapping must be retained");
        let seq2 = u32::from_le_bytes(
            bytes[SHARED_MEMORY_SEQLOCK_OFFSET..40].try_into().unwrap(),
        );
        assert_eq!(seq2 % 2, 0);
        assert!(
            seq2 > seq,
            "a reused ring slot must advance its seqlock (first {seq}, reused {seq2})"
        );
        assert_eq!(u64::from_le_bytes(bytes[28..36].try_into().unwrap()), 52);
        // The ring never exceeds its slot cap.
        assert!(broker.retained_count() <= 8);
    }

    #[cfg(windows)]
    #[test]
    fn publish_with_metadata_writes_tail_fields_inside_even_seqlock() {
        let broker = SharedMemoryBroker::new();
        let payload = vec![3u8; 48];
        let metadata = SharedMemoryFrameMetadata {
            qpc_tick: 0x0102_0304_0506_0708,
            source_hwnd: 0x1122_3344_5566_7788,
            kind_and_flags: 0xaabb_ccdd,
        };
        let descriptor = broker
            .publish_with_metadata(
                "test-meta",
                "bgra8",
                8,
                8,
                -4,
                6,
                43,
                &payload,
                metadata,
            )
            .expect("metadata publication must succeed");
        let bytes = broker
            .read(&descriptor.name)
            .expect("read must not fail")
            .expect("mapping must be retained");
        assert_eq!(bytes.len(), SHARED_MEMORY_HEADER_BYTES + payload.len());
        // Legacy [0..40) fields stay at their documented offsets.
        assert_eq!(u32::from_le_bytes(bytes[0..4].try_into().unwrap()), SHARED_MEMORY_MAGIC);
        assert_eq!(
            u32::from_le_bytes(bytes[4..8].try_into().unwrap()),
            SHARED_MEMORY_VERSION
        );
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), 8);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), 8);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), -4);
        assert_eq!(i32::from_le_bytes(bytes[20..24].try_into().unwrap()), 6);
        assert_eq!(
            u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            payload.len() as u32
        );
        assert_eq!(u64::from_le_bytes(bytes[28..36].try_into().unwrap()), 43);
        // Tail metadata at the documented offsets, reserved word always zero.
        assert_eq!(bytes[40..48], metadata.qpc_tick.to_le_bytes());
        assert_eq!(bytes[48..56], metadata.source_hwnd.to_le_bytes());
        assert_eq!(bytes[56..60], metadata.kind_and_flags.to_le_bytes());
        assert_eq!(bytes[60..64], [0u8; 4]);
        assert_eq!(decode_shared_memory_frame_metadata(&bytes), Some(metadata));
        let seq = u32::from_le_bytes(bytes[36..40].try_into().unwrap());
        assert_eq!(seq % 2, 0, "stable snapshot must observe the even seqlock");
        assert_eq!(&bytes[SHARED_MEMORY_HEADER_BYTES..], &payload[..]);

        // The old publish entry point keeps emitting a zero tail.
        let legacy = broker
            .publish("test-meta-old", "mask8", 8, 8, 0, 0, 44, &payload)
            .expect("legacy publication must succeed");
        let bytes = broker
            .read(&legacy.name)
            .unwrap()
            .expect("mapping must be retained");
        assert_eq!(u64::from_le_bytes(bytes[28..36].try_into().unwrap()), 44);
        assert_eq!(bytes[40..64], [0u8; SHARED_MEMORY_METADATA_BYTES]);
        assert_eq!(
            decode_shared_memory_frame_metadata(&bytes),
            Some(SharedMemoryFrameMetadata::default())
        );
    }

    #[cfg(windows)]
    #[test]
    fn concurrent_publish_keeps_legacy_and_tail_metadata_consistent() {
        use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};
        use std::sync::Arc;

        let broker = Arc::new(SharedMemoryBroker::new());
        let payload = vec![0x5au8; 32];
        let metadata_for = |n: u64| SharedMemoryFrameMetadata {
            qpc_tick: n,
            source_hwnd: n.wrapping_add(0x1000),
            kind_and_flags: (n as u32) & 0xff,
        };
        let mut names = Vec::new();
        for n in 0..8u64 {
            let descriptor = broker
                .publish_with_metadata(
                    "test-meta-race",
                    "bgra8",
                    8,
                    8,
                    0,
                    0,
                    n,
                    &payload,
                    metadata_for(n),
                )
                .expect("initial publication must succeed");
            names.push(descriptor.name);
        }
        assert_eq!(broker.retained_count(), 8);

        let start = Arc::new(AtomicBool::new(false));
        let ready = Arc::new(AtomicBool::new(false));
        let stop = Arc::new(AtomicBool::new(false));
        let reader = {
            let broker = Arc::clone(&broker);
            let names = names.clone();
            let start = Arc::clone(&start);
            let ready = Arc::clone(&ready);
            let stop = Arc::clone(&stop);
            std::thread::spawn(move || {
                while !start.load(AtomicOrdering::Acquire) {
                    std::thread::yield_now();
                }
                ready.store(true, AtomicOrdering::Release);
                let mut samples = 0usize;
                loop {
                    for name in &names {
                        let Some(bytes) = broker.read(name).expect("read must not fail") else {
                            continue;
                        };
                        if bytes.len() < SHARED_MEMORY_HEADER_BYTES {
                            continue;
                        }
                        let frame_seq = u64::from_le_bytes(bytes[28..36].try_into().unwrap());
                        let metadata = decode_shared_memory_frame_metadata(&bytes).unwrap();
                        assert_eq!(
                            metadata.qpc_tick, frame_seq,
                            "tail qpc_tick must match legacy frameSeq after a stable seqlock"
                        );
                        assert_eq!(metadata.source_hwnd, frame_seq.wrapping_add(0x1000));
                        assert_eq!(metadata.kind_and_flags, (frame_seq as u32) & 0xff);
                        assert_eq!(bytes[60..64], [0u8; 4], "reserved tail must stay zero");
                        assert_eq!(
                            u32::from_le_bytes(bytes[0..4].try_into().unwrap()),
                            SHARED_MEMORY_MAGIC
                        );
                        samples += 1;
                    }
                    if stop.load(AtomicOrdering::Acquire) {
                        break;
                    }
                    std::thread::yield_now();
                }
                samples
            })
        };

        start.store(true, AtomicOrdering::Release);
        while !ready.load(AtomicOrdering::Acquire) {
            std::thread::yield_now();
        }
        for n in 8..2100u64 {
            broker
                .publish_with_metadata(
                    "test-meta-race",
                    "bgra8",
                    8,
                    8,
                    0,
                    0,
                    n,
                    &payload,
                    metadata_for(n),
                )
                .expect("publication must succeed");
            if n % 16 == 0 {
                std::thread::yield_now();
            }
        }
        stop.store(true, AtomicOrdering::Release);
        let samples = reader.join().expect("reader thread must not panic");
        assert!(
            samples >= names.len(),
            "reader must observe at least one stable snapshot per slot (got {samples})"
        );
    }
}
