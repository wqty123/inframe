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
/// Default seqlock snapshot retry bound before reporting a wedged/racing writer (Refs #373).
pub const DEFAULT_SEQLOCK_READ_ATTEMPTS: u32 = 65_536;

/// Explicit failure returned when `OwnedSharedMemory::read` cannot observe a clean
/// even seqlock generation within its bounded retry budget (Refs #373). Returning an
/// explicit error prevents callers from silently consuming an empty `Vec` or a torn frame.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SharedMemoryReadError {
    WriterWedged {
        attempts: u32,
        last_seqlock: u32,
    },
    RetriesExhausted {
        attempts: u32,
        before_seqlock: u32,
        after_seqlock: u32,
    },
}

impl std::fmt::Display for SharedMemoryReadError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::WriterWedged {
                attempts,
                last_seqlock,
            } => write!(
                f,
                "shared memory writer wedged in odd seqlock {last_seqlock} across {attempts} attempts"
            ),
            Self::RetriesExhausted {
                attempts,
                before_seqlock,
                after_seqlock,
            } => write!(
                f,
                "shared memory seqlock retries exhausted after {attempts} attempts (last race {before_seqlock} -> {after_seqlock})"
            ),
        }
    }
}

impl std::error::Error for SharedMemoryReadError {}

// ---- Round104: descriptor/name/layout validation ----

/// Maximum accepted shared-memory object name length (bytes). Generated names
/// are normally ~35-50 bytes; 256 stays comfortably below the Win32 object-name
/// limit while rejecting attacker-sized strings.
pub const SHARED_MEMORY_MAX_NAME_BYTES: usize = 256;
/// Maximum accepted channel prefix length before the generated name suffix.
pub const SHARED_MEMORY_MAX_PREFIX_BYTES: usize = 64;
const SHARED_MEMORY_NAME_PREFIX: &str = "Local\\newtype-";

fn shared_memory_name_chars_are_safe(suffix: &str) -> bool {
    !suffix.is_empty()
        && suffix
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-' || byte == b'_' || byte == b'.')
}

/// Strict shared-memory object-name grammar: the fixed `Local\newtype-`
/// namespace plus an ASCII identifier-ish suffix. Empty/over-long names,
/// path separators (including an extra backslash), control characters and
/// whitespace are rejected without echoing the rejected value.
///
/// Note the single namespace backslash in `Local\newtype-` is required by the
/// mapping name produced by [`SharedMemoryBroker::publish_with_metadata`]; no
/// other `\`/`/` or `:` is allowed anywhere.
pub fn validate_shared_memory_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("invalid shared memory name: empty".into());
    }
    if name.len() > SHARED_MEMORY_MAX_NAME_BYTES {
        return Err("invalid shared memory name: exceeds maximum length".into());
    }
    let Some(suffix) = name.strip_prefix(SHARED_MEMORY_NAME_PREFIX) else {
        return Err("invalid shared memory name: must use the Local\\newtype- namespace".into());
    };
    if !shared_memory_name_chars_are_safe(suffix) {
        return Err("invalid shared memory name: forbidden character".into());
    }
    Ok(())
}

fn validate_shared_memory_prefix(prefix: &str) -> Result<(), String> {
    if prefix.is_empty() || prefix.len() > SHARED_MEMORY_MAX_PREFIX_BYTES {
        return Err("invalid shared memory prefix length".into());
    }
    if !shared_memory_name_chars_are_safe(prefix) {
        return Err("invalid shared memory prefix character".into());
    }
    Ok(())
}

/// Bytes per pixel for the two formats this daemon publishes. Unknown formats
/// fail closed instead of guessing a stride.
pub fn shared_memory_format_bytes_per_pixel(format: &str) -> Option<u32> {
    match format {
        "bgra8" => Some(4),
        "mask8" => Some(1),
        _ => None,
    }
}

/// Checked row stride (`width * bytes_per_pixel`) for a tight image layout.
pub fn checked_shared_memory_stride_bytes(width: u32, bytes_per_pixel: u32) -> Option<u64> {
    u64::from(width).checked_mul(u64::from(bytes_per_pixel))
}

/// Checked tight payload size (`width * bytes_per_pixel * height`). Uses u64
/// arithmetic throughout and returns None on any overflow (including the common
/// `u32::MAX * u32::MAX * 4` overflow of a naive 32-bit multiply).
pub fn checked_shared_memory_payload_bytes(
    width: u32,
    height: u32,
    bytes_per_pixel: u32,
) -> Option<u64> {
    checked_shared_memory_stride_bytes(width, bytes_per_pixel)?.checked_mul(u64::from(height))
}

#[derive(Debug, Clone, Serialize, PartialEq)]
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

/// Round104: validate a decoded descriptor before any consumer computes a
/// payload layout from it. Unknown formats fail closed; width/height must be
/// non-zero; width*bytes_per_pixel*height is checked in u64; size_bytes must
/// cover the 64-byte header plus that geometry and fit the u32 mapping limit.
pub fn validate_shared_memory_descriptor(descriptor: &SharedMemoryDescriptor) -> Result<(), String> {
    validate_shared_memory_name(&descriptor.name)?;
    if descriptor.header_bytes != SHARED_MEMORY_HEADER_BYTES as u32 {
        return Err("invalid shared memory descriptor: headerBytes must be 64".into());
    }
    if descriptor.width == 0 || descriptor.height == 0 {
        return Err("invalid shared memory descriptor: zero width or height".into());
    }
    let Some(bytes_per_pixel) = shared_memory_format_bytes_per_pixel(&descriptor.format) else {
        return Err("invalid shared memory descriptor: unsupported format".into());
    };
    let Some(payload) = checked_shared_memory_payload_bytes(
        descriptor.width,
        descriptor.height,
        bytes_per_pixel,
    ) else {
        return Err("invalid shared memory descriptor: geometry arithmetic overflow".into());
    };
    if payload > u32::MAX as u64 {
        return Err("invalid shared memory descriptor: payload exceeds u32 header field".into());
    }
    let required = (SHARED_MEMORY_HEADER_BYTES as u64)
        .checked_add(payload)
        .ok_or_else(|| "invalid shared memory descriptor: size arithmetic overflow".to_string())?;
    if descriptor.size_bytes < required {
        return Err("invalid shared memory descriptor: sizeBytes is smaller than header + geometry".into());
    }
    if descriptor.size_bytes > u32::MAX as u64 {
        return Err("invalid shared memory descriptor: sizeBytes exceeds the mapping limit".into());
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharedMemoryDescriptorWire {
    name: String,
    size_bytes: u64,
    header_bytes: u32,
    width: u32,
    height: u32,
    origin_x: i32,
    origin_y: i32,
    format: String,
    frame_seq: u64,
}

impl<'de> Deserialize<'de> for SharedMemoryDescriptor {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let wire = SharedMemoryDescriptorWire::deserialize(deserializer)?;
        let descriptor = Self {
            name: wire.name,
            size_bytes: wire.size_bytes,
            header_bytes: wire.header_bytes,
            width: wire.width,
            height: wire.height,
            origin_x: wire.origin_x,
            origin_y: wire.origin_y,
            format: wire.format,
            frame_seq: wire.frame_seq,
        };
        validate_shared_memory_descriptor(&descriptor)
            .map_err(serde::de::Error::custom)?;
        Ok(descriptor)
    }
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
            super::validate_shared_memory_name(name)?;
            if size < super::SHARED_MEMORY_HEADER_BYTES || size > u32::MAX as usize {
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

        pub fn read(&self) -> Result<Vec<u8>, super::SharedMemoryReadError> {
            self.read_with_attempts(super::DEFAULT_SEQLOCK_READ_ATTEMPTS)
        }

        pub fn read_with_attempts(
            &self,
            max_attempts: u32,
        ) -> Result<Vec<u8>, super::SharedMemoryReadError> {
            self.read_with_attempts_and_hook(max_attempts, || {})
        }

        pub(crate) fn read_with_attempts_and_hook<F: FnMut()>(
            &self,
            max_attempts: u32,
            mut mid_copy_hook: F,
        ) -> Result<Vec<u8>, super::SharedMemoryReadError> {
            // Seqlock snapshot (issue #103 / Refs #373): retry until the sequence is
            // unchanged and even. If retries exhaust or a writer stays wedged in an
            // odd generation, fail closed with an explicit error instead of returning
            // an empty Vec or potentially torn frame bytes.
            let attempts = max_attempts.max(1);
            let mut saw_even = false;
            let mut last_before = 0u32;
            let mut last_after = 0u32;
            for _ in 0..attempts {
                let before = self.seqlock_load(Ordering::Acquire);
                last_before = before;
                if before & 1 == 1 {
                    std::thread::yield_now();
                    continue;
                }
                saw_even = true;
                let mut bytes = vec![0u8; self.size];
                unsafe {
                    std::ptr::copy_nonoverlapping(
                        self.view.Value.cast::<u8>(),
                        bytes.as_mut_ptr(),
                        self.size,
                    );
                }
                mid_copy_hook();
                std::sync::atomic::fence(Ordering::Acquire);
                let after = self.seqlock_load(Ordering::Acquire);
                last_after = after;
                if before == after {
                    return Ok(bytes);
                }
                std::thread::yield_now();
            }
            if !saw_even {
                Err(super::SharedMemoryReadError::WriterWedged {
                    attempts,
                    last_seqlock: last_before,
                })
            } else {
                Err(super::SharedMemoryReadError::RetriesExhausted {
                    attempts,
                    before_seqlock: last_before,
                    after_seqlock: last_after,
                })
            }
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
            let Some(end) = offset.checked_add(bytes.len()) else {
                return Err(format!(
                    "shared memory payload {} at offset {} overflows the address space",
                    bytes.len(),
                    offset
                ));
            };
            if end > self.size {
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
/// pinned up to 2.1GB of page file. A 120MB aggregate budget bounds memory regardless of
/// frame size mix while comfortably holding several full-screen captures.
/// Round 35 ADR-4a splits this aggregate budget into explicit channel lanes below.
/// Round 38 ADR-7 raises the aggregate to 120MiB so the roi lane can retain a full
/// 4K BGRA region (33.18MB + 64B header) instead of rejecting it with -32030.
pub const SHARED_MEMORY_BYTE_BUDGET: usize = 120 * 1024 * 1024;

/// Per-channel lane byte budgets (round 35 ADR-4a). They sum to the aggregate
/// SHARED_MEMORY_BYTE_BUDGET, so enforcing each lane's budget is what bounds the
/// whole process to <=120MiB (72 + 36 + 8 + 4 = 120). The frame lane holds two 4K
/// BGRA frames (2 x 33.18MB); the roi lane holds a full 4K BGRA region
/// (3840x2160x4 + 64B header = 33.18MB, or 1440p at 14.75MB) with headroom; the
/// mask8 lane holds one full-screen 4K 8-bit mask (or two smaller ones); the
/// default lane keeps the legacy eight tiny slots for arbitrary/test prefixes.
pub const SHARED_MEMORY_FRAME_LANE_BYTES: usize = 72 * 1024 * 1024;
pub const SHARED_MEMORY_ROI_LANE_BYTES: usize = 36 * 1024 * 1024;
pub const SHARED_MEMORY_MASK8_LANE_BYTES: usize = 8 * 1024 * 1024;
pub const SHARED_MEMORY_DEFAULT_LANE_BYTES: usize = 4 * 1024 * 1024;

/// Per-channel shared-memory lanes (round 35 ADR-4a). Each lane has its own slot
/// count and byte budget; eviction, budget enforcement and slot reuse never cross
/// lanes, so a burst of 4K frames cannot drop a retained mask8/roi publication.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum SharedMemoryLane {
    /// Window/screen BGRA frames published under "frame" / "window-capture".
    Frame,
    /// Region-of-interest BGRA frames published under "roi" / "capture-roi".
    Roi,
    /// 8-bit masks published under "mask8" / "sam-mask".
    Mask8,
    /// Any other prefix (legacy callers, tests). Shares one 8-slot lane.
    Default,
}

impl SharedMemoryLane {
    pub const ALL: [Self; 4] = [Self::Frame, Self::Roi, Self::Mask8, Self::Default];

    /// Canonical channel prefixes plus their documented aliases select a lane;
    /// every other prefix stays in the shared default/other lane, preserving the
    /// legacy 8-slot behavior for arbitrary callers.
    pub fn for_prefix(prefix: &str) -> Self {
        match prefix {
            "frame" | "window-capture" => Self::Frame,
            "roi" | "capture-roi" => Self::Roi,
            "mask8" | "sam-mask" => Self::Mask8,
            _ => Self::Default,
        }
    }

    pub const fn label(self) -> &'static str {
        match self {
            Self::Frame => "frame",
            Self::Roi => "roi",
            Self::Mask8 => "mask8",
            Self::Default => "default",
        }
    }

    /// Explicit per-lane slot cap.
    pub const fn slot_limit(self) -> usize {
        match self {
            Self::Frame => 2,
            Self::Roi => 2,
            Self::Mask8 => 2,
            Self::Default => 8,
        }
    }

    /// Explicit per-lane byte budget.
    pub const fn byte_budget(self) -> usize {
        match self {
            Self::Frame => SHARED_MEMORY_FRAME_LANE_BYTES,
            Self::Roi => SHARED_MEMORY_ROI_LANE_BYTES,
            Self::Mask8 => SHARED_MEMORY_MASK8_LANE_BYTES,
            Self::Default => SHARED_MEMORY_DEFAULT_LANE_BYTES,
        }
    }
}

/// Per-lane diagnostics snapshot: retained mappings versus the lane's limits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SharedMemoryLaneStats {
    pub lane: SharedMemoryLane,
    pub retained_slots: usize,
    pub retained_bytes: usize,
    pub slot_limit: usize,
    pub byte_budget: usize,
}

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
    /// Channel lane that owns this slot; eviction is restricted to the same lane.
    lane: SharedMemoryLane,
    /// Exact publication prefix that created this mapping. Reuse is restricted to
    /// the same prefix so the prefix embedded in name never drifts.
    prefix: String,
}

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
        validate_shared_memory_prefix(prefix)?;
        if width == 0 || height == 0 {
            return Err("shared memory width and height must be non-zero".into());
        }
        let Some(bytes_per_pixel) = shared_memory_format_bytes_per_pixel(format) else {
            return Err("shared memory format is unsupported".into());
        };
        let Some(expected_payload) = checked_shared_memory_payload_bytes(width, height, bytes_per_pixel) else {
            return Err("shared memory geometry arithmetic overflow".into());
        };
        if expected_payload > u32::MAX as u64 {
            return Err("shared memory geometry exceeds the u32 payload field".into());
        }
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
            // Strict byte budget (issue #103), now per lane (round 35 ADR-4a): a
            // single publication may not exceed its lane budget either — refusing is
            // safer than letting the lane grow past its share of the 120MiB total.
            let lane = SharedMemoryLane::for_prefix(prefix);
            let lane_budget = lane.byte_budget();
            if size > lane_budget || size > SHARED_MEMORY_BYTE_BUDGET {
                return Err(format!(
                    "shared memory publication {size} bytes exceeds the {} lane's {lane_budget} byte budget",
                    lane.label()
                ));
            }
            let (name, memory, write_lock) = {
                let mut slots = self
                    .slots
                    .lock()
                    .map_err(|_| "shared memory broker mutex poisoned".to_string())?;
                // TTL retire first: stale slots free capacity for reuse below.
                slots.retain(|slot| slot.last_published.elapsed() < self.ttl);
                // Lane-local accounting: both the slot cap and the byte budget apply
                // only to slots in this channel lane, so a burst of 4K frames can
                // never evict a retained mask8/roi slot. A slot is reusable only if
                // it belongs to the same lane AND was created by the exact same
                // prefix: the mapping name embeds the prefix and must never drift.
                let lane_usage = |slots: &[RingSlot]| -> (usize, usize) {
                    slots.iter().filter(|slot| slot.lane == lane).fold(
                        (0usize, 0usize),
                        |(count, bytes), slot| {
                            (count + 1, bytes.saturating_add(slot.capacity))
                        },
                    )
                };
                let (lane_slots, live_bytes) = lane_usage(&slots);
                let lane_full = lane_slots >= lane.slot_limit()
                    || live_bytes.saturating_add(size) > lane_budget;
                // Lane discipline: prefer creating a fresh slot until the lane is
                // full — clients need the TTL window to open+read a publication
                // before its slot is recycled. Only once at slot-capacity or
                // byte-budget do we reuse the least-recently-published same-prefix
                // slot that fits, giving zero kernel-object churn on steady state.
                let pick = if lane_full {
                    slots
                        .iter()
                        .enumerate()
                        .filter(|(_, slot)| {
                            slot.lane == lane
                                && slot.prefix == prefix
                                && slot.capacity >= size
                        })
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
                        // Enforce the lane's budgets with a loop (issue #103): evict
                        // only the oldest slots of THIS lane until a fresh mapping
                        // fits. Other lanes are never touched.
                        loop {
                            let (lane_slots, live_bytes) = lane_usage(&slots);
                            if lane_slots == 0
                                || (lane_slots < lane.slot_limit()
                                    && live_bytes.saturating_add(size) <= lane_budget)
                            {
                                break;
                            }
                            let oldest = slots
                                .iter()
                                .enumerate()
                                .filter(|(_, slot)| slot.lane == lane)
                                .min_by_key(|(_, slot)| slot.last_published)
                                .map(|(idx, _)| idx)
                                .expect("lane is non-empty");
                            slots.remove(oldest);
                        }
                        let generation =
                            NEXT_RING_GENERATION.fetch_add(1, Ordering::Relaxed);
                        // Grow/recycle with a NEW unique name — a client holding the
                        // previous mapping keeps its (stale but consistent) pages
                        // instead of seeing the object swapped under it.
                        let name = format!(
                            "Local\\newtype-{prefix}-{}-s{}-g{generation}",
                            std::process::id(),
                            slots.len()
                        );
                        validate_shared_memory_name(&name)?;
                        let memory = OwnedSharedMemory::create(&name, size)?;
                        let write_lock = std::sync::Arc::new(Mutex::new(()));
                        let slot = RingSlot {
                            name: name.clone(),
                            capacity: size,
                            memory: std::sync::Arc::new(memory),
                            last_published: Instant::now(),
                            write_lock: std::sync::Arc::clone(&write_lock),
                            lane,
                            prefix: prefix.to_string(),
                        };
                        slots.push(slot);
                        debug_assert!(
                            slots.iter().map(|slot| slot.capacity).sum::<usize>()
                                <= SHARED_MEMORY_BYTE_BUDGET,
                            "shared memory lanes must never exceed the aggregate 120MiB budget"
                        );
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
            validate_shared_memory_name(name)?;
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
            match memory {
                Some(memory) => memory
                    .read()
                    .map(Some)
                    .map_err(|err| format!("shared memory {name} seqlock read failed: {err}")),
                None => Ok(None),
            }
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

    /// Total bytes of all retained mappings across every lane. Never exceeds
    /// SHARED_MEMORY_BYTE_BUDGET.
    pub fn retained_bytes(&self) -> usize {
        #[cfg(windows)]
        {
            self.retire_expired();
            self.slots
                .lock()
                .map(|slots| slots.iter().map(|slot| slot.capacity).sum())
                .unwrap_or(0)
        }
        #[cfg(not(windows))]
        {
            0
        }
    }

    /// Per-lane diagnostics: retained slot count/bytes next to each lane's explicit
    /// limits. Useful for asserting cross-lane isolation and aggregate budgets.
    pub fn lane_stats(&self) -> [SharedMemoryLaneStats; 4] {
        #[cfg(windows)]
        {
            self.retire_expired();
            let mut stats = SharedMemoryLane::ALL.map(|lane| SharedMemoryLaneStats {
                lane,
                retained_slots: 0,
                retained_bytes: 0,
                slot_limit: lane.slot_limit(),
                byte_budget: lane.byte_budget(),
            });
            if let Ok(slots) = self.slots.lock() {
                for slot in slots.iter() {
                    if let Some(stat) = stats.iter_mut().find(|stat| stat.lane == slot.lane) {
                        stat.retained_slots += 1;
                        stat.retained_bytes += slot.capacity;
                    }
                }
            }
            stats
        }
        #[cfg(not(windows))]
        {
            SharedMemoryLane::ALL.map(|lane| SharedMemoryLaneStats {
                lane,
                retained_slots: 0,
                retained_bytes: 0,
                slot_limit: lane.slot_limit(),
                byte_budget: lane.byte_budget(),
            })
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

    #[test]
    fn shared_memory_lane_budgets_sum_to_global_120mib_budget() {
        assert_eq!(SHARED_MEMORY_BYTE_BUDGET, 120 * 1024 * 1024);
        let total: usize = SharedMemoryLane::ALL
            .iter()
            .map(|lane| lane.byte_budget())
            .sum();
        assert_eq!(total, SHARED_MEMORY_BYTE_BUDGET);
        assert_eq!(SHARED_MEMORY_FRAME_LANE_BYTES, 72 * 1024 * 1024);
        assert_eq!(SHARED_MEMORY_ROI_LANE_BYTES, 36 * 1024 * 1024);
        assert_eq!(SHARED_MEMORY_MASK8_LANE_BYTES, 8 * 1024 * 1024);
        assert_eq!(SHARED_MEMORY_DEFAULT_LANE_BYTES, 4 * 1024 * 1024);
        assert_eq!(SharedMemoryLane::Frame.slot_limit(), 2);
        assert_eq!(SharedMemoryLane::Roi.slot_limit(), 2);
        assert_eq!(SharedMemoryLane::Mask8.slot_limit(), 2);
        assert_eq!(SharedMemoryLane::Default.slot_limit(), 8);

        // Canonical production prefixes and their documented aliases.
        assert_eq!(SharedMemoryLane::for_prefix("window-capture"), SharedMemoryLane::Frame);
        assert_eq!(SharedMemoryLane::for_prefix("frame"), SharedMemoryLane::Frame);
        assert_eq!(SharedMemoryLane::for_prefix("capture-roi"), SharedMemoryLane::Roi);
        assert_eq!(SharedMemoryLane::for_prefix("roi"), SharedMemoryLane::Roi);
        assert_eq!(SharedMemoryLane::for_prefix("sam-mask"), SharedMemoryLane::Mask8);
        assert_eq!(SharedMemoryLane::for_prefix("mask8"), SharedMemoryLane::Mask8);
        assert_eq!(SharedMemoryLane::for_prefix("test"), SharedMemoryLane::Default);
        assert_eq!(SharedMemoryLane::for_prefix("test-meta-race"), SharedMemoryLane::Default);

        // Two 4K BGRA frame slots fit inside the frame lane, a full-screen 4K 8-bit
        // mask fits inside the mask8 lane, and a full 4K / 1440p BGRA region fits
        // inside the roi lane (round 38 ADR-7: 12MiB rejected both).
        let frame_4k = 3840 * 2160 * 4 + SHARED_MEMORY_HEADER_BYTES;
        assert!(frame_4k * 2 <= SharedMemoryLane::Frame.byte_budget());
        let mask_4k = 3840 * 2160 + SHARED_MEMORY_HEADER_BYTES;
        assert!(mask_4k <= SharedMemoryLane::Mask8.byte_budget());
        let roi_4k = 3840 * 2160 * 4 + SHARED_MEMORY_HEADER_BYTES;
        assert!(roi_4k <= SharedMemoryLane::Roi.byte_budget());
        assert!(roi_4k > 12 * 1024 * 1024, "the old 12MiB roi budget rejected 4K");
        assert!(roi_4k * 2 > SharedMemoryLane::Roi.byte_budget());
        let roi_1440p = 2560 * 1440 * 4 + SHARED_MEMORY_HEADER_BYTES;
        assert!(roi_1440p <= SharedMemoryLane::Roi.byte_budget());
        assert!(roi_1440p > 12 * 1024 * 1024, "the old 12MiB roi budget rejected 1440p");
    }

    /// Publishes a full BGRA ROI at the given resolution and verifies the snapshot
    /// reads back byte-for-byte with intact geometry and an even seqlock.
    #[cfg(windows)]
    fn assert_roi_bgra_publish_readable(prefix: &str, width: u32, height: u32, fill: u8) {
        let broker = SharedMemoryBroker::new();
        let payload_len = width as usize * height as usize * 4;
        let payload = vec![fill; payload_len];
        let descriptor = broker
            .publish(prefix, "bgra8", width, height, 10, 20, 7, &payload)
            .unwrap_or_else(|err| {
                panic!("{width}x{height} BGRA roi publication must succeed: {err}")
            });
        assert_eq!(descriptor.width, width);
        assert_eq!(descriptor.height, height);
        assert_eq!(
            descriptor.size_bytes as usize,
            SHARED_MEMORY_HEADER_BYTES + payload_len
        );
        assert!(descriptor.name.contains(prefix));

        let bytes = broker
            .read(&descriptor.name)
            .expect("read must not fail")
            .expect("roi mapping must be retained");
        assert_eq!(bytes.len(), SHARED_MEMORY_HEADER_BYTES + payload_len);
        assert_eq!(
            u32::from_le_bytes(bytes[0..4].try_into().unwrap()),
            SHARED_MEMORY_MAGIC
        );
        assert_eq!(u32::from_le_bytes(bytes[8..12].try_into().unwrap()), width);
        assert_eq!(u32::from_le_bytes(bytes[12..16].try_into().unwrap()), height);
        assert_eq!(i32::from_le_bytes(bytes[16..20].try_into().unwrap()), 10);
        assert_eq!(i32::from_le_bytes(bytes[20..24].try_into().unwrap()), 20);
        assert_eq!(
            u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            payload_len as u32
        );
        assert_eq!(u64::from_le_bytes(bytes[28..36].try_into().unwrap()), 7);
        assert_eq!(
            u32::from_le_bytes(bytes[SHARED_MEMORY_SEQLOCK_OFFSET..40].try_into().unwrap()) % 2,
            0
        );
        assert_eq!(&bytes[SHARED_MEMORY_HEADER_BYTES..], payload.as_slice());

        let stats = broker.lane_stats();
        let roi = stats
            .iter()
            .find(|stat| stat.lane == SharedMemoryLane::Roi)
            .expect("roi lane must be reported");
        assert_eq!(roi.retained_slots, 1);
        assert_eq!(roi.retained_bytes, SHARED_MEMORY_HEADER_BYTES + payload_len);
        assert!(roi.retained_bytes <= roi.byte_budget);
        assert_eq!(roi.byte_budget, SHARED_MEMORY_ROI_LANE_BYTES);
        assert_eq!(
            stats.iter().map(|stat| stat.retained_bytes).sum::<usize>(),
            broker.retained_bytes()
        );
        assert!(broker.retained_bytes() <= SHARED_MEMORY_BYTE_BUDGET);
    }

    #[cfg(windows)]
    #[test]
    fn roi_1440p_bgra_publish_succeeds_and_is_readable() {
        assert_roi_bgra_publish_readable("capture-roi", 2560, 1440, 0x3c);
    }

    #[cfg(windows)]
    #[test]
    fn roi_4k_bgra_publish_succeeds_and_is_readable() {
        assert_roi_bgra_publish_readable("roi", 3840, 2160, 0x5d);
    }

    #[cfg(windows)]
    #[test]
    fn four_k_frame_pressure_keeps_full_4k_roi_and_mask8_and_lane_stats_within_120mib() {
        let broker = SharedMemoryBroker::new();
        let mask_payload = vec![0xa5u8; 3840 * 2160];
        let roi_payload = vec![0x4du8; 3840 * 2160 * 4];
        assert!(SHARED_MEMORY_HEADER_BYTES + roi_payload.len() > 12 * 1024 * 1024);
        let mask = broker
            .publish("sam-mask", "mask8", 3840, 2160, 10, 20, 1, &mask_payload)
            .expect("4K mask8 publication must succeed");
        let roi = broker
            .publish("capture-roi", "bgra8", 3840, 2160, 10, 20, 1, &roi_payload)
            .expect("4K bgra8 roi publication must succeed");

        let frame_payload = vec![0x5bu8; 3840 * 2160 * 4];
        let mut frame_names: Vec<String> = Vec::new();
        // Continuous 4K frame pressure: more publications than the two-slot lane
        // holds, so the frame lane must recycle its own slots repeatedly.
        for frame_seq in 0..8u64 {
            let frame = broker
                .publish(
                    "window-capture",
                    "bgra8",
                    3840,
                    2160,
                    0,
                    0,
                    frame_seq,
                    &frame_payload,
                )
                .expect("4K frame publication must succeed");
            frame_names.push(frame.name);
        }
        assert_ne!(frame_names[0], frame_names[1]);
        assert!(
            frame_names[2..]
                .iter()
                .all(|name| frame_names[..2].contains(name)),
            "frame lane must recycle only its two own slots: {frame_names:?}"
        );

        let stats = broker.lane_stats();
        let lane_stat = |lane: SharedMemoryLane| {
            *stats
                .iter()
                .find(|stat| stat.lane == lane)
                .expect("all lanes reported")
        };
        assert_eq!(lane_stat(SharedMemoryLane::Frame).retained_slots, 2);
        assert_eq!(lane_stat(SharedMemoryLane::Roi).retained_slots, 1);
        assert_eq!(lane_stat(SharedMemoryLane::Mask8).retained_slots, 1);
        assert_eq!(lane_stat(SharedMemoryLane::Default).retained_slots, 0);

        let roi_stat = lane_stat(SharedMemoryLane::Roi);
        assert_eq!(
            roi_stat.retained_bytes,
            SHARED_MEMORY_HEADER_BYTES + roi_payload.len()
        );
        assert_eq!(roi_stat.byte_budget, 36 * 1024 * 1024);
        assert!(roi_stat.retained_bytes <= roi_stat.byte_budget);

        // Every lane stays within its own slot and byte budget, the per-lane budgets
        // sum to the 120MiB aggregate, and retained bytes never exceed that aggregate.
        let mut budget_sum = 0usize;
        let mut retained_sum = 0usize;
        for stat in stats {
            assert_eq!(stat.byte_budget, stat.lane.byte_budget());
            assert_eq!(stat.slot_limit, stat.lane.slot_limit());
            assert!(
                stat.retained_slots <= stat.slot_limit,
                "{:?} exceeded its slot limit: {stat:?}",
                stat.lane
            );
            assert!(
                stat.retained_bytes <= stat.byte_budget,
                "{:?} exceeded its byte budget: {stat:?}",
                stat.lane
            );
            budget_sum += stat.byte_budget;
            retained_sum += stat.retained_bytes;
        }
        assert_eq!(budget_sum, SHARED_MEMORY_BYTE_BUDGET);
        assert_eq!(budget_sum, 120 * 1024 * 1024);
        assert_eq!(retained_sum, broker.retained_bytes());
        assert!(broker.retained_bytes() <= SHARED_MEMORY_BYTE_BUDGET);
        assert_eq!(broker.retained_count(), 4);

        // Both 4K ROI and mask8 slots survive the frame churn and read back intact.
        let mask_bytes = broker
            .read(&mask.name)
            .expect("read must not fail")
            .expect("mask8 must survive 4K frame pressure");
        assert_eq!(mask_bytes.len(), SHARED_MEMORY_HEADER_BYTES + mask_payload.len());
        assert_eq!(&mask_bytes[SHARED_MEMORY_HEADER_BYTES..], mask_payload.as_slice());
        let roi_bytes = broker
            .read(&roi.name)
            .expect("read must not fail")
            .expect("4K roi must survive 4K frame pressure");
        assert_eq!(roi_bytes.len(), SHARED_MEMORY_HEADER_BYTES + roi_payload.len());
        assert_eq!(&roi_bytes[SHARED_MEMORY_HEADER_BYTES..], roi_payload.as_slice());
        assert_eq!(u32::from_le_bytes(roi_bytes[8..12].try_into().unwrap()), 3840);
        assert_eq!(u32::from_le_bytes(roi_bytes[12..16].try_into().unwrap()), 2160);
        let frame_stat = lane_stat(SharedMemoryLane::Frame);
        assert_eq!(
            frame_stat.retained_bytes,
            2 * (SHARED_MEMORY_HEADER_BYTES + frame_payload.len())
        );
        assert_eq!(
            lane_stat(SharedMemoryLane::Mask8).retained_bytes,
            SHARED_MEMORY_HEADER_BYTES + mask_payload.len()
        );
    }

    #[cfg(windows)]
    #[test]
    fn four_k_frame_pressure_evicts_only_frame_lane_and_keeps_mask8_roi_readable() {
        let broker = SharedMemoryBroker::new();
        let mask_payload = vec![0xa5u8; 256 * 1024];
        let roi_payload = vec![0x3cu8; 512 * 1024];
        let mask = broker
            .publish("sam-mask", "mask8", 512, 512, 10, 20, 1, &mask_payload)
            .expect("mask8 publication must succeed");
        let roi = broker
            .publish("capture-roi", "bgra8", 256, 512, 10, 20, 1, &roi_payload)
            .expect("roi publication must succeed");
        assert!(mask.name.starts_with("Local\\newtype-sam-mask-"));
        assert!(roi.name.starts_with("Local\\newtype-capture-roi-"));
        assert_ne!(mask.name, roi.name);

        let frame_payload = vec![0x5bu8; 3840 * 2160 * 4];
        let mut frame_names: Vec<String> = Vec::new();
        for frame_seq in 0..6u64 {
            let frame = broker
                .publish(
                    "window-capture",
                    "bgra8",
                    3840,
                    2160,
                    0,
                    0,
                    frame_seq,
                    &frame_payload,
                )
                .expect("4K frame publication must succeed");
            assert!(frame.name.starts_with("Local\\newtype-window-capture-"));
            frame_names.push(frame.name);
        }
        assert_ne!(frame_names[0], frame_names[1]);
        assert!(
            frame_names[2..]
                .iter()
                .all(|name| frame_names[..2].contains(name)),
            "frame lane must keep reusing its two same-prefix names: {frame_names:?}"
        );

        let stats = broker.lane_stats();
        let lane_stat = |lane: SharedMemoryLane| {
            *stats
                .iter()
                .find(|stat| stat.lane == lane)
                .expect("all lanes reported")
        };
        let frame_stat = lane_stat(SharedMemoryLane::Frame);
        assert_eq!(frame_stat.retained_slots, 2);
        assert_eq!(
            frame_stat.retained_bytes,
            2 * (SHARED_MEMORY_HEADER_BYTES + frame_payload.len())
        );
        assert!(frame_stat.retained_bytes <= frame_stat.byte_budget);
        assert_eq!(lane_stat(SharedMemoryLane::Mask8).retained_slots, 1);
        assert_eq!(lane_stat(SharedMemoryLane::Roi).retained_slots, 1);
        assert_eq!(lane_stat(SharedMemoryLane::Default).retained_slots, 0);
        assert_eq!(broker.retained_count(), 4);
        assert!(broker.retained_bytes() <= SHARED_MEMORY_BYTE_BUDGET);

        // Valid mask8 and roi slots survive 4K frame pressure and read back intact.
        let mask_bytes = broker
            .read(&mask.name)
            .expect("read must not fail")
            .expect("mask8 slot must survive 4K frame pressure");
        assert_eq!(&mask_bytes[SHARED_MEMORY_HEADER_BYTES..], mask_payload.as_slice());
        assert_eq!(
            decode_shared_memory_frame_metadata(&mask_bytes),
            Some(SharedMemoryFrameMetadata::default())
        );
        let roi_bytes = broker
            .read(&roi.name)
            .expect("read must not fail")
            .expect("roi slot must survive 4K frame pressure");
        assert_eq!(&roi_bytes[SHARED_MEMORY_HEADER_BYTES..], roi_payload.as_slice());

        // A single publication over its lane's byte budget is refused outright and
        // must not evict the valid slots that are already retained.
        let oversize = vec![0u8; SHARED_MEMORY_MASK8_LANE_BYTES];
        let err = broker
            .publish("sam-mask", "mask8", 1, 1, 0, 0, 99, &oversize)
            .expect_err("publication above the mask8 lane budget must fail");
        assert!(err.contains("mask8 lane"), "unexpected error: {err}");
        assert!(broker.read(&mask.name).unwrap().is_some());
        assert!(broker.read(&roi.name).unwrap().is_some());
    }

    #[cfg(windows)]
    #[test]
    fn same_lane_slot_reuse_requires_same_prefix_and_names_never_drift() {
        let broker = SharedMemoryBroker::new();
        let payload = vec![0x77u8; 4096];
        let wc1 = broker
            .publish("window-capture", "bgra8", 64, 16, 0, 0, 1, &payload)
            .unwrap();
        let wc2 = broker
            .publish("window-capture", "bgra8", 64, 16, 0, 0, 2, &payload)
            .unwrap();
        assert_ne!(wc1.name, wc2.name);
        // The frame lane is full (2 slots). Its alias shares the lane, but it must
        // not adopt a window-capture-named slot: the new name keeps its own prefix.
        let frame = broker
            .publish("frame", "bgra8", 64, 16, 0, 0, 3, &payload)
            .unwrap();
        assert!(frame.name.starts_with("Local\\newtype-frame-"));
        assert_ne!(frame.name, wc1.name);
        assert_ne!(frame.name, wc2.name);
        // A window-capture publication reuses a window-capture slot if one survived,
        // never the frame-prefixed slot.
        let wc3 = broker
            .publish("window-capture", "bgra8", 64, 16, 0, 0, 4, &payload)
            .unwrap();
        assert!(wc3.name.starts_with("Local\\newtype-window-capture-"));
        assert!(wc3.name == wc1.name || wc3.name == wc2.name);

        // mask8 has its own lane: it never reuses a frame-prefixed mapping name.
        let mask1 = broker
            .publish("mask8", "mask8", 64, 64, 0, 0, 5, &payload)
            .unwrap();
        assert!(mask1.name.starts_with("Local\\newtype-mask8-"));
        assert_ne!(mask1.name, wc3.name);
        assert_ne!(mask1.name, frame.name);
        let mask2 = broker
            .publish("mask8", "mask8", 64, 64, 0, 0, 6, &payload)
            .unwrap();
        assert_ne!(mask1.name, mask2.name);
        let mask3 = broker
            .publish("mask8", "mask8", 64, 64, 0, 0, 7, &payload)
            .unwrap();
        assert!(mask3.name == mask1.name || mask3.name == mask2.name);
        assert!(mask3.name.starts_with("Local\\newtype-mask8-"));
        assert!(broker.read(&frame.name).unwrap().is_some());
        assert!(broker.read(&wc3.name).unwrap().is_some());
        assert!(broker.read(&mask3.name).unwrap().is_some());
    }

    #[cfg(windows)]
    #[test]
    fn concurrent_mixed_lane_writes_stay_within_lane_and_global_byte_budgets() {
        use std::collections::HashMap;
        use std::sync::mpsc;
        use std::sync::{Arc, Barrier};
        use std::time::Duration;

        let broker = Arc::new(SharedMemoryBroker::new());
        let frame_payload = Arc::new(vec![0x11u8; 3840 * 2160 * 4]);
        let roi_payload = Arc::new(vec![0x22u8; 6 * 1024 * 1024 - SHARED_MEMORY_HEADER_BYTES]);
        let mask_payload = Arc::new(vec![0x33u8; 4 * 1024 * 1024 - SHARED_MEMORY_HEADER_BYTES]);
        let default_payload = Arc::new(vec![0x44u8; 512 * 1024 - SHARED_MEMORY_HEADER_BYTES]);

        let barrier = Arc::new(Barrier::new(5));
        let (done_tx, done_rx) = mpsc::channel::<(SharedMemoryLane, SharedMemoryDescriptor)>();
        let specs: [(&'static str, &'static str, u32, u32, Arc<Vec<u8>>, u64); 4] = [
            ("window-capture", "bgra8", 3840, 2160, Arc::clone(&frame_payload), 12),
            ("capture-roi", "bgra8", 1024, 1536, Arc::clone(&roi_payload), 24),
            ("sam-mask", "mask8", 2048, 2048, Arc::clone(&mask_payload), 24),
            (
                "test-lane-concurrent",
                "bgra8",
                8,
                8,
                Arc::clone(&default_payload),
                64,
            ),
        ];

        let mut writers = Vec::new();
        for (prefix, format, width, height, payload, rounds) in specs {
            let broker = Arc::clone(&broker);
            let barrier = Arc::clone(&barrier);
            let done_tx = done_tx.clone();
            writers.push(std::thread::spawn(move || {
                barrier.wait();
                let mut last = None;
                for frame_seq in 0..rounds {
                    last = Some(
                        broker
                            .publish(
                                prefix,
                                format,
                                width,
                                height,
                                0,
                                0,
                                frame_seq,
                                payload.as_slice(),
                            )
                            .expect("mixed lane publication must succeed"),
                    );
                }
                done_tx
                    .send((SharedMemoryLane::for_prefix(prefix), last.expect("rounds > 0")))
                    .expect("completion channel must stay open");
            }));
        }
        drop(done_tx);
        barrier.wait();

        let mut last_by_lane: HashMap<SharedMemoryLane, SharedMemoryDescriptor> = HashMap::new();
        let mut peak_total = 0usize;
        while last_by_lane.len() < 4 {
            let total = broker.retained_bytes();
            peak_total = peak_total.max(total);
            assert!(
                total <= SHARED_MEMORY_BYTE_BUDGET,
                "concurrent mixed writes must never exceed the global 120MiB budget (saw {total})"
            );
            match done_rx.recv_timeout(Duration::from_millis(10)) {
                Ok((lane, descriptor)) => {
                    last_by_lane.insert(lane, descriptor);
                }
                Err(mpsc::RecvTimeoutError::Timeout) => std::thread::yield_now(),
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
            }
        }
        for writer in writers {
            writer.join().expect("mixed lane writer must not panic");
        }
        assert_eq!(last_by_lane.len(), 4, "all four lane writers must finish");

        let stats = broker.lane_stats();
        for stat in stats {
            assert!(
                stat.retained_slots <= stat.slot_limit,
                "{:?} exceeded its slot limit: {stat:?}",
                stat.lane
            );
            assert!(
                stat.retained_bytes <= stat.byte_budget,
                "{:?} exceeded its byte budget: {stat:?}",
                stat.lane
            );
        }
        let lane_stat = |lane: SharedMemoryLane| {
            *stats
                .iter()
                .find(|stat| stat.lane == lane)
                .expect("all lanes reported")
        };
        assert_eq!(lane_stat(SharedMemoryLane::Frame).retained_slots, 2);
        assert_eq!(lane_stat(SharedMemoryLane::Roi).retained_slots, 2);
        assert_eq!(lane_stat(SharedMemoryLane::Mask8).retained_slots, 2);
        assert_eq!(lane_stat(SharedMemoryLane::Default).retained_slots, 8);
        let total = broker.retained_bytes();
        assert_eq!(
            stats.iter().map(|stat| stat.retained_bytes).sum::<usize>(),
            total
        );
        peak_total = peak_total.max(total);
        assert!(total <= SHARED_MEMORY_BYTE_BUDGET);
        assert!(peak_total <= SHARED_MEMORY_BYTE_BUDGET);

        let payload_for = |lane: SharedMemoryLane| match lane {
            SharedMemoryLane::Frame => &frame_payload,
            SharedMemoryLane::Roi => &roi_payload,
            SharedMemoryLane::Mask8 => &mask_payload,
            SharedMemoryLane::Default => &default_payload,
        };
        for (lane, descriptor) in &last_by_lane {
            let bytes = broker
                .read(&descriptor.name)
                .expect("read must not fail")
                .expect("last descriptor of every lane must remain retained");
            assert_eq!(
                &bytes[SHARED_MEMORY_HEADER_BYTES..],
                payload_for(*lane).as_slice(),
                "{lane:?} payload must read back intact"
            );
        }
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

    #[test]
    fn round104_name_and_checked_layout_helpers_fail_closed() {
        assert!(validate_shared_memory_name("Local\\newtype-test-123-s0-g1").is_ok());
        assert!(validate_shared_memory_name(&format!("Local\\newtype-{}-1-s0-g1", "a".repeat(200))).is_ok());
        assert!(validate_shared_memory_name(&format!("Local\\newtype-{}", "a".repeat(300))).is_err());
        for bad in [
            "", "Local\\newtype-", "Local\\newtype-a/b", "Local\\newtype-a\\b",
            "Local\\newtype-a:b", "Local\\newtype-a b", "Local\\newtype-a\nb",
            "Local\\newtype-a\u{0000}b", "Local\\newtype-a\u{007f}b", "Global\\newtype-a",
            "/tmp/a", "a", "Local\\newtype-a/../b",
        ] {
            assert!(validate_shared_memory_name(bad).is_err(), "name {bad:?}");
        }
        assert!(validate_shared_memory_prefix("test-meta").is_ok());
        for bad in ["", "a/b", "a\\b", "a:b", "a\nb", "a b", "a\u{0000}b"] {
            assert!(validate_shared_memory_prefix(bad).is_err(), "prefix {bad:?}");
        }
        assert!(validate_shared_memory_prefix(&"a".repeat(65)).is_err());
        assert_eq!(shared_memory_format_bytes_per_pixel("bgra8"), Some(4));
        assert_eq!(shared_memory_format_bytes_per_pixel("mask8"), Some(1));
        assert_eq!(shared_memory_format_bytes_per_pixel("rgba8"), None);
        assert_eq!(checked_shared_memory_stride_bytes(3840, 4), Some(15_360));
        assert_eq!(checked_shared_memory_payload_bytes(3840, 2160, 4), Some(33_177_600));
        assert_eq!(checked_shared_memory_payload_bytes(1, 1, 0), Some(0));
        assert_eq!(checked_shared_memory_payload_bytes(u32::MAX, u32::MAX, 1), Some(u64::from(u32::MAX) * u64::from(u32::MAX)));
        assert_eq!(checked_shared_memory_payload_bytes(u32::MAX, u32::MAX, 4), None);
        assert_eq!(checked_shared_memory_payload_bytes(u32::MAX, 1, 4), Some(u64::from(u32::MAX) * 4));
    }

    #[test]
    fn round104_descriptor_deserialization_rejects_malformed_names_sizes_and_geometry() {
        let good = serde_json::json!({
            "name": "Local\\newtype-test-123-s0-g1", "sizeBytes": 80, "headerBytes": 64,
            "width": 2, "height": 2, "originX": -10, "originY": 20, "format": "bgra8", "frameSeq": 9
        });
        let descriptor: SharedMemoryDescriptor = serde_json::from_value(good.clone()).unwrap();
        assert!(validate_shared_memory_descriptor(&descriptor).is_ok());
        let out = serde_json::to_value(&descriptor).unwrap();
        assert_eq!(out, good);
        let out_text = out.to_string();
        assert!(!out_text.contains("handle") && !out_text.contains("view"), "descriptor wire must not expose handles");
        let mut mask_ok = good.clone();
        mask_ok["name"] = serde_json::json!("Local\\newtype-mask8-123-s0-g1");
        mask_ok["sizeBytes"] = serde_json::json!(128);
        mask_ok["width"] = serde_json::json!(8);
        mask_ok["height"] = serde_json::json!(8);
        mask_ok["format"] = serde_json::json!("mask8");
        assert!(serde_json::from_value::<SharedMemoryDescriptor>(mask_ok).is_ok());
        let mut cases: Vec<(&str, serde_json::Value)> = Vec::new();
        let mut v = good.clone(); v["width"] = serde_json::json!(0); cases.push(("zero width", v));
        let mut v = good.clone(); v["height"] = serde_json::json!(0); cases.push(("zero height", v));
        let mut v = good.clone(); v["headerBytes"] = serde_json::json!(63); cases.push(("wrong headerBytes", v));
        let mut v = good.clone(); v["sizeBytes"] = serde_json::json!(79); cases.push(("too-small sizeBytes", v));
        let mut v = good.clone(); v["sizeBytes"] = serde_json::json!(4_294_967_296u64); cases.push(("sizeBytes beyond u32", v));
        let mut v = good.clone(); v["format"] = serde_json::json!("rgba8"); cases.push(("unknown format", v));
        let mut v = good.clone(); v["width"] = serde_json::json!(u32::MAX); v["height"] = serde_json::json!(u32::MAX); cases.push(("geometry multiply overflow", v));
        let mut v = good.clone(); v["width"] = serde_json::json!(4_000_000u64); v["height"] = serde_json::json!(1000); v["sizeBytes"] = serde_json::json!(u32::MAX as u64); cases.push(("payload beyond u32 field", v));
        let mut v = good.clone(); v["width"] = serde_json::json!(-1); cases.push(("negative width", v));
        let mut v = good.clone(); v["sizeBytes"] = serde_json::json!(-1); cases.push(("negative size", v));
        let mut v = good.clone(); v.as_object_mut().unwrap().remove("format"); cases.push(("missing format", v));
        for (label, payload) in cases {
            assert!(serde_json::from_value::<SharedMemoryDescriptor>(payload).is_err(), "{label}");
        }
        for name in ["", "../evil", "Local\\newtype-test/evil", "Local\\newtype-test\u{0000}", "Local\\newtype-"] {
            let mut v = good.clone(); v["name"] = serde_json::json!(name);
            assert!(serde_json::from_value::<SharedMemoryDescriptor>(v).is_err(), "name {name:?}");
        }
        let mut long = good.clone();
        long["name"] = serde_json::json!(format!("Local\\newtype-{}", "a".repeat(300)));
        assert!(serde_json::from_value::<SharedMemoryDescriptor>(long).is_err());
        let mut padded = good;
        padded["sizeBytes"] = serde_json::json!(128);
        assert!(serde_json::from_value::<SharedMemoryDescriptor>(padded).is_ok(), "padding beyond tight geometry is tolerated");
    }

    #[cfg(windows)]
    #[test]
    fn round104_publish_rejects_invalid_names_zero_dims_bad_format_and_overflow_preserving_state() {
        let broker = SharedMemoryBroker::new();
        let baseline = broker.publish("test-round104", "mask8", 2, 2, 0, 0, 1, &[1u8, 2, 3, 4]).unwrap();
        let before_count = broker.retained_count();
        let before_bytes = broker.retained_bytes();
        let bad_prefixes = ["", "../escape", "a/b", "a\\b", "a:b", "a\nb", "a b"];
        for prefix in bad_prefixes {
            assert!(broker.publish(prefix, "bgra8", 1, 1, 0, 0, 1, &[0u8; 4]).is_err(), "prefix {prefix:?}");
        }
        let too_long = "a".repeat(65);
        assert!(broker.publish(&too_long, "bgra8", 1, 1, 0, 0, 1, &[0u8; 4]).is_err());
        assert!(broker.publish("test-round104", "bgra8", 0, 1, 0, 0, 1, &[0u8; 4]).is_err());
        assert!(broker.publish("test-round104", "bgra8", 1, 0, 0, 0, 1, &[0u8; 4]).is_err());
        assert!(broker.publish("test-round104", "rgba8", 1, 1, 0, 0, 1, &[0u8; 4]).is_err());
        assert!(broker.publish("test-round104", "bgra8", u32::MAX, u32::MAX, 0, 0, 1, &[0u8; 4]).is_err());
        assert!(broker.publish("test-round104", "bgra8", 4_000_000, 1000, 0, 0, 1, &[0u8; 4]).is_err());
        assert_eq!(broker.retained_count(), before_count, "denials must not evict retained slots");
        assert_eq!(broker.retained_bytes(), before_bytes);
        assert!(broker.read(&baseline.name).unwrap().is_some());
        assert!(broker.read("../not-a-name").is_err());
        assert!(broker.read("").is_err());
    }

    #[cfg(windows)]
    #[test]
    fn round104_owned_mapping_rejects_bad_names_subheader_sizes_and_checked_write_offsets() {
        let name = format!("Local\\newtype-round104-{}-s0-g0", std::process::id());
        assert!(OwnedSharedMemory::create("", 64).is_err());
        assert!(OwnedSharedMemory::create("Local\\newtype-test/evil", 64).is_err());
        assert!(OwnedSharedMemory::create(&name, 0).is_err());
        assert!(OwnedSharedMemory::create(&name, 63).is_err());
        assert!(OwnedSharedMemory::create(&name, u32::MAX as usize + 1).is_err());
        let memory = OwnedSharedMemory::create(&name, SHARED_MEMORY_HEADER_BYTES).unwrap();
        assert!(memory.write_at(SHARED_MEMORY_HEADER_BYTES, &[]).is_ok());
        assert!(memory.write_at(SHARED_MEMORY_HEADER_BYTES + 1, &[]).is_err());
        assert!(memory.write_at(SHARED_MEMORY_HEADER_BYTES, &[1]).is_err());
        assert!(memory.write_at(usize::MAX, &[1]).is_err());
        assert!(memory.write_at(usize::MAX - 1, &[1, 2]).is_err());
        assert!(memory.write_at(SHARED_MEMORY_HEADER_BYTES - 1, &[1]).is_ok());
        drop(memory);
        // After Drop unmaps/closes exactly once, the same valid name can be created again.
        let again = OwnedSharedMemory::create(&name, SHARED_MEMORY_HEADER_BYTES).unwrap();
        drop(again);
    }

    #[cfg(windows)]
    #[test]
    fn seqlock_wedged_or_exhausted_read_returns_explicit_error_never_empty_or_torn() {
        let name = format!("Local\\newtype-shm373-{}-s0-g0", std::process::id());
        let memory = OwnedSharedMemory::create(&name, SHARED_MEMORY_HEADER_BYTES + 16).unwrap();
        memory.write_at(SHARED_MEMORY_HEADER_BYTES, &[0xAA; 16]).unwrap();
        memory.seqlock_store(2, Ordering::Release);
        let good = memory.read_with_attempts(4).expect("stable even seqlock must read");
        assert_eq!(&good[SHARED_MEMORY_HEADER_BYTES..], &[0xAA; 16]);

        memory.seqlock_store(3, Ordering::Release);
        let err = memory
            .read_with_attempts(4)
            .expect_err("wedged odd seqlock must error");
        assert_eq!(
            err,
            SharedMemoryReadError::WriterWedged {
                attempts: 4,
                last_seqlock: 3,
            }
        );

        memory.seqlock_store(4, Ordering::Release);
        let seq = std::cell::Cell::new(4u32);
        let race_err = memory
            .read_with_attempts_and_hook(3, || {
                let next = seq.get() + 2;
                seq.set(next);
                memory.seqlock_store(next, Ordering::Release);
            })
            .expect_err("perpetual writer race must error instead of returning torn frame");
        assert_eq!(
            race_err,
            SharedMemoryReadError::RetriesExhausted {
                attempts: 3,
                before_seqlock: 8,
                after_seqlock: 10,
            }
        );
    }
}
