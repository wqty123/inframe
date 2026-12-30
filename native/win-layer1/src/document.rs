//! Best-effort document identity probing for host windows.
//!
//! Browser/PDF document identity is not exposed uniformly through Win32. A background worker
//! inspects a bounded shallow UIA slice for plausible URL or local-document values and caches
//! the result so IPC/rendering never wait on a cross-process tree scan.

#[cfg(windows)]
use std::time::{Duration, Instant};

/// True when a UIA value looks like a document locator rather than arbitrary user text.
pub fn plausible_document_uri(value: &str) -> Option<String> {
    let trimmed = value.trim().trim_matches(|ch| ch == '\0');
    if trimmed.len() < 4 || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    if lower.starts_with("http://")
        || lower.starts_with("https://")
        || lower.starts_with("file:///")
    {
        return Some(trimmed.to_string());
    }
    let has_document_extension = [
        ".pdf", ".doc", ".docx", ".ppt", ".pptx", ".xls", ".xlsx", ".txt", ".md", ".html", ".htm",
        ".epub",
    ]
    .iter()
    .any(|suffix| lower.ends_with(suffix));
    if !has_document_extension {
        return None;
    }
    let bytes = trimmed.as_bytes();
    let drive_path = bytes.len() > 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/');
    if drive_path || trimmed.starts_with(r"\\") {
        return Some(trimmed.to_string());
    }
    None
}

#[cfg(windows)]
#[derive(Debug, Clone, Default)]
pub struct DocumentIdentity {
    pub uri: Option<String>,
    pub hash: Option<String>,
}

/// 64 KiB blocks read from the head and tail of a candidate document. One
/// thread-local buffer is reused so the 5s identity refresh does not allocate two
/// fresh 64 KiB Vecs per cache miss (issue #144).
#[cfg(windows)]
const FINGERPRINT_BLOCK_BYTES: usize = 64 * 1024;
#[cfg(windows)]
thread_local! {
    static FINGERPRINT_BLOCK: std::cell::RefCell<Vec<u8>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

/// Fixed-capacity least-recently-used cache (issue #144). PRINT_CACHE used to
/// `clear()` once it grew past 64 entries, cold-starting every still-warm
/// fingerprint; this evicts only the least-recently-used entry instead.
#[cfg(windows)]
#[derive(Debug)]
struct LruCache<K, V> {
    capacity: usize,
    tick: u64,
    entries: std::collections::HashMap<K, (V, u64)>,
}

#[cfg(windows)]
impl<K: std::hash::Hash + Eq, V> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            tick: 0,
            entries: std::collections::HashMap::new(),
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    fn bump(&mut self) -> u64 {
        self.tick = self.tick.wrapping_add(1);
        self.tick
    }

    /// Returns a clone of the value and marks the entry most recently used.
    fn get(&mut self, key: &K) -> Option<V>
    where
        V: Clone,
    {
        let stamp = self.bump();
        match self.entries.get_mut(key) {
            Some((value, last_used)) => {
                *last_used = stamp;
                Some(value.clone())
            }
            None => None,
        }
    }

    /// Inserts or refreshes `key`, evicting only the least recently used entry
    /// when the fixed capacity is exceeded.
    fn insert(&mut self, key: K, value: V) {
        let stamp = self.bump();
        if let Some((slot_value, last_used)) = self.entries.get_mut(&key) {
            *slot_value = value;
            *last_used = stamp;
            return;
        }
        if self.entries.len() >= self.capacity {
            if let Some(oldest) = self.entries.values().map(|(_, stamp)| *stamp).min() {
                self.entries.retain(|_, (_, stamp)| *stamp != oldest);
            }
        }
        self.entries.insert(key, (value, stamp));
    }
}

#[cfg(windows)]
const PRINT_CACHE_CAPACITY: usize = 64;

/// Shared (path, size, mtime) -> fingerprint cache; fixed at PRINT_CACHE_CAPACITY with
/// true-LRU eviction (issue #144).
#[cfg(windows)]
static PRINT_CACHE: std::sync::OnceLock<
    std::sync::Mutex<LruCache<(String, u64, i64), String>>,
> = std::sync::OnceLock::new();

/// Upper bound on Edit/ComboBox candidates materialized from one cached batch.
#[cfg(windows)]
const MAX_DOCUMENT_CANDIDATES: usize = 160;

#[cfg(windows)]
fn sha256_file_fingerprint(path: &str) -> Option<String> {
    use sha2::Digest;
    use std::io::{Read, Seek, SeekFrom};

    // UIA sometimes presents a file:// URL rather than a native drive path.
    // Fragments and queries are page-level coordinates, not document identity
    // (issue #76): `file:///C:/paper.pdf#page=3` is the same document as `#page=5`,
    // and feeding the fragment into File::open fails outright anyway.
    let stripped = path
        .split('#')
        .next()
        .unwrap_or(path)
        .split('?')
        .next()
        .unwrap_or(path);
    let local = if stripped.to_ascii_lowercase().starts_with("file:///") {
        let encoded = stripped.get(8..)?;
        let bytes = encoded.as_bytes().to_vec();
        let mut decoded = Vec::with_capacity(bytes.len());
        let mut index = 0;
        while index < bytes.len() {
            if bytes[index] == b'%' && index + 2 < bytes.len() {
                let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok()?;
                if let Ok(value) = u8::from_str_radix(hex, 16) {
                    decoded.push(value);
                    index += 3;
                    continue;
                }
            }
            decoded.push(bytes[index]);
            index += 1;
        }
        String::from_utf8(decoded).ok()?.replace('/', "\\")
    } else {
        stripped.to_string()
    };
    // Fast composite fingerprint (issue #76): hashing the whole file re-read hundreds of
    // megabytes from disk every 5 seconds on large PDFs. Head+tail+size+mtime is
    // collision-resistant enough for identity pinning and costs ~zero I/O — and the
    // result is cached per (path,size,mtime) so unchanged files never even re-read the
    // head/tail blocks.
    let meta = std::fs::metadata(&local).ok()?;
    let size = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    let cache_key = (local.clone(), size, mtime_ns);
    let cache = PRINT_CACHE
        .get_or_init(|| std::sync::Mutex::new(LruCache::new(PRINT_CACHE_CAPACITY)));
    if let Ok(mut guard) = cache.lock() {
        if let Some(hit) = guard.get(&cache_key) {
            return Some(hit);
        }
    }
    let mut file = std::fs::File::open(&local).ok()?;
    let mut hasher = sha2::Sha256::new();
    FINGERPRINT_BLOCK.with(|cell| {
        let mut block = cell.borrow_mut();
        if block.len() < FINGERPRINT_BLOCK_BYTES {
            block.resize(FINGERPRINT_BLOCK_BYTES, 0);
        }
        let head_len = file.read(&mut block[..FINGERPRINT_BLOCK_BYTES]).unwrap_or(0);
        hasher.update(&block[..head_len]);
        if size > FINGERPRINT_BLOCK_BYTES as u64 {
            let _ = file.seek(SeekFrom::End(-(FINGERPRINT_BLOCK_BYTES as i64)));
            let tail_len = file.read(&mut block[..FINGERPRINT_BLOCK_BYTES]).unwrap_or(0);
            hasher.update(&block[..tail_len]);
        }
    });
    hasher.update(size.to_le_bytes());
    let fingerprint = format!("fp:{:x}", hasher.finalize());
    if let Ok(mut guard) = cache.lock() {
        guard.insert(cache_key, fingerprint.clone());
    }
    Some(fingerprint)
}

#[cfg(windows)]
fn stable_url_identity(url: &str) -> String {
    // Fragments/#page=/#p= are page-level coordinates, not identity (issue #76):
    // flipping from #page=1 to #page=5 must not orphan the spatial memory of the
    // same paper.
    let canonical = url.split('#').next().unwrap_or(url);
    let Some((base, query)) = canonical.split_once('?') else {
        return format!("url:{}", canonical);
    };
    // Issue #144: only known tracking/view parameters are page-level noise. The old
    // code dropped the whole query string, collapsing e.g. YouTube watch?v=A and
    // watch?v=B onto one identity. Keep everything else, canonicalized by sorting
    // parameters by name so ?b=2&a=1 and ?a=1&b=2 still compare equal.
    let mut kept: Vec<(&str, &str)> = Vec::new();
    for pair in query.split('&').filter(|pair| !pair.is_empty()) {
        let name = pair.split('=').next().unwrap_or(pair);
        let lower = name.to_ascii_lowercase();
        let viewed = lower.starts_with("utm_")
            || matches!(
                lower.as_str(),
                "fbclid" | "gclid" | "ref" | "page" | "p" | "t"
            );
        if !viewed {
            kept.push((name, pair));
        }
    }
    if kept.is_empty() {
        return format!("url:{}", base);
    }
    kept.sort_by(|a, b| a.0.cmp(b.0).then_with(|| a.1.cmp(b.1)));
    let query = kept
        .iter()
        .map(|(_, pair)| *pair)
        .collect::<Vec<_>>()
        .join("&");
    format!("url:{}?{}", base, query)
}

/// Hard cap on document UIA worker threads abandoned while blocked in a
/// cross-process call (issue #144, mirroring selection.rs). The active worker is
/// not counted, so at most MAX_ABANDONED_DOCUMENT_WORKERS + 1 can be alive.
#[cfg(windows)]
const MAX_ABANDONED_DOCUMENT_WORKERS: usize = 2;
/// First breaker window once the abandoned-worker cap is reached. Each further
/// capped abandonment episode doubles it until DOCUMENT_BREAKER_BACKOFF_MAX_MS.
#[cfg(windows)]
const DOCUMENT_BREAKER_BACKOFF_BASE_MS: u64 = 3_000;
#[cfg(windows)]
const DOCUMENT_BREAKER_BACKOFF_MAX_MS: u64 = 60_000;

/// Exponential breaker window for consecutive capped abandonment episodes.
#[cfg(windows)]
fn document_breaker_backoff_ms(consecutive_trips: u32) -> u64 {
    let shift = consecutive_trips.min(16);
    DOCUMENT_BREAKER_BACKOFF_BASE_MS
        .saturating_mul(1u64 << shift)
        .min(DOCUMENT_BREAKER_BACKOFF_MAX_MS)
}

/// Pure state machine for the document UIA worker pool (issue #144). It knows
/// nothing about COM or threads so the cap and breaker behaviour can be
/// unit-tested against a synthetic clock.
#[cfg(windows)]
#[derive(Debug, Default)]
struct DocumentWorkerGate {
    /// Worker ids that were abandoned while still blocked.
    abandoned_workers: Vec<u64>,
    /// An open breaker rejects new workers until this instant.
    breaker_until: Option<Instant>,
    /// Consecutive capped abandonment episodes (backoff exponent).
    consecutive_trips: u32,
}

#[cfg(windows)]
impl DocumentWorkerGate {
    fn abandoned_count(&self) -> usize {
        self.abandoned_workers.len()
    }

    /// Whether a new worker may be started now. An open breaker and the hard
    /// abandoned-worker cap both veto a spawn.
    fn can_spawn(&self, now: Instant) -> bool {
        !self.breaker_until.is_some_and(|until| now < until)
            && self.abandoned_count() < MAX_ABANDONED_DOCUMENT_WORKERS
    }

    /// Record that `worker_id` was abandoned. Returns true while a replacement
    /// may be spawned immediately; at the cap it trips the breaker.
    fn on_abandon(&mut self, now: Instant, worker_id: u64) -> bool {
        if !self.abandoned_workers.contains(&worker_id) {
            self.abandoned_workers.push(worker_id);
        }
        if self.abandoned_count() < MAX_ABANDONED_DOCUMENT_WORKERS {
            return true;
        }
        self.trip(now);
        false
    }

    /// The thread owning `worker_id` finally returned and exited, freeing its slot.
    fn on_exit(&mut self, worker_id: u64) {
        self.abandoned_workers.retain(|id| *id != worker_id);
    }

    /// A fresh document result arrived: reset the breaker and its backoff (the
    /// hard abandoned-thread count stays in place).
    fn on_success(&mut self) {
        self.breaker_until = None;
        self.consecutive_trips = 0;
    }

    fn trip(&mut self, now: Instant) {
        let backoff = Duration::from_millis(document_breaker_backoff_ms(self.consecutive_trips));
        self.breaker_until = Some(now + backoff);
        self.consecutive_trips = self.consecutive_trips.saturating_add(1);
    }
}

#[cfg(windows)]
fn cached_runtime_id(element: &uiautomation::UIElement) -> Option<Vec<i32>> {
    use uiautomation::types::UIProperty;
    use uiautomation::variants::Value as UiaVariantValue;

    match element
        .get_cached_property_value(UIProperty::RuntimeId)
        .ok()?
        .get_value()
        .ok()?
    {
        UiaVariantValue::ArrayI4(ids) => Some(ids),
        _ => None,
    }
}

#[cfg(windows)]
fn query_document_identity_now(
    automation: &uiautomation::UIAutomation,
    hwnd_value: isize,
) -> Option<DocumentIdentity> {
    use uiautomation::types::{ControlType, Handle as UiaHandle, TreeScope, UIProperty};

    // Only shallow shell chrome (Edit/ComboBox outside a Document subtree) is
    // trusted (issue #104): page content and document bodies can contain editable
    // text fields holding arbitrary URLs or file-like strings, which would let
    // hostKey hijack a document identity. Password inputs are always skipped; an
    // errored IsPassword read fails closed.
    //
    // Issue #144: replace the up-to-160-node walker (a cross-process RPC for every
    // node/property) with one typed, cached batch. Only Edit/ComboBox candidates are
    // materialized, with ControlType/IsPassword/ValueValue/RuntimeId prefetched
    // together; every read below is a cached getter, never a live property call.
    let cache_request = automation.create_cache_request().ok()?;
    for property in [
        UIProperty::ControlType,
        UIProperty::IsPassword,
        UIProperty::ValueValue,
        UIProperty::RuntimeId,
    ] {
        cache_request.add_property(property).ok()?;
    }

    let root = automation
        .element_from_handle_build_cache(UiaHandle::from(hwnd_value), &cache_request)
        .ok()?;
    if matches!(root.get_cached_control_type(), Ok(ControlType::Document)) {
        // The old walker treated a Document root as "under document" for every
        // descendant and skipped all shell-role values.
        return None;
    }
    let edit_condition = automation
        .create_property_condition(
            UIProperty::ControlType,
            (ControlType::Edit as i32).into(),
            None,
        )
        .ok()?;
    let combo_condition = automation
        .create_property_condition(
            UIProperty::ControlType,
            (ControlType::ComboBox as i32).into(),
            None,
        )
        .ok()?;
    let shell_condition = automation
        .create_or_condition(edit_condition, combo_condition)
        .ok()?;
    let candidates = root
        .find_all_build_cache(TreeScope::Subtree, &shell_condition, &cache_request)
        .ok()?;

    // Exclude every Edit/ComboBox below a Document subtree using cached RuntimeIds
    // rather than trusting page/document text.
    let document_condition = automation
        .create_property_condition(
            UIProperty::ControlType,
            (ControlType::Document as i32).into(),
            None,
        )
        .ok()?;
    let documents = root
        .find_all_build_cache(TreeScope::Descendants, &document_condition, &cache_request)
        .ok()?;
    let mut excluded_runtime_ids: std::collections::HashSet<Vec<i32>> =
        std::collections::HashSet::new();
    for document in &documents {
        let nested = document
            .find_all_build_cache(TreeScope::Subtree, &shell_condition, &cache_request)
            .ok()?;
        for element in nested {
            excluded_runtime_ids.insert(cached_runtime_id(&element)?);
        }
    }

    let mut best: Option<(u8, String)> = None;
    for candidate in candidates.into_iter().take(MAX_DOCUMENT_CANDIDATES) {
        let Some(runtime_id) = cached_runtime_id(&candidate) else {
            continue;
        };
        if excluded_runtime_ids.contains(&runtime_id) {
            continue;
        }
        // Never read a value out of a password box; an errored cached IsPassword
        // read fails closed (treated as protected).
        if candidate.is_cached_password().unwrap_or(true) {
            continue;
        }
        let value = candidate
            .get_cached_property_value(UIProperty::ValueValue)
            .ok()
            .and_then(|variant| variant.get_string().ok());
        let Some(value) = value else {
            continue;
        };
        if let Some(uri) = plausible_document_uri(&value) {
            let rank = if uri.to_ascii_lowercase().starts_with("http") {
                3
            } else if uri.to_ascii_lowercase().starts_with("file") {
                2
            } else {
                1
            };
            if best
                .as_ref()
                .map(|(best_rank, _)| rank > *best_rank)
                .unwrap_or(true)
            {
                best = Some((rank, uri));
            }
        }
    }
    let (_, uri) = best?;
    let lower = uri.to_ascii_lowercase();
    let hash = if lower.starts_with("http://") || lower.starts_with("https://") {
        Some(stable_url_identity(&uri))
    } else {
        sha256_file_fingerprint(&uri).or_else(|| Some(format!("path:{uri}")))
    };
    Some(DocumentIdentity {
        uri: Some(uri),
        hash,
    })
}

/// Bounded identity cache size; dead HWNDs are pruned on every refresh (issue #104/#119).
#[cfg(windows)]
const MAX_DOCUMENT_CACHE_ENTRIES: usize = 64;

/// True when the window still exists. Reused HWNDs must never inherit stale identity.
#[cfg(windows)]
fn hwnd_is_alive(hwnd: isize) -> bool {
    if hwnd == 0 {
        return false;
    }
    unsafe {
        windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(
            windows::Win32::Foundation::HWND(hwnd as *mut core::ffi::c_void),
        ))
        .as_bool()
    }
}

/// Non-blocking last-known document identity. Refreshes at most every five seconds per hwnd.
/// Queries run on one resident COM MTA worker (issue #104) instead of a fresh OS
/// thread per refresh; a 3s pending watchdog lets a wedged cross-process UIA call be
/// abandoned so it can never block refreshes for that hwnd forever.
#[cfg(windows)]
pub fn document_identity_async(hwnd_value: isize) -> Option<DocumentIdentity> {
    use std::collections::HashMap;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, MutexGuard, OnceLock};

    #[derive(Default)]
    struct DocumentCache {
        entries: HashMap<isize, (Instant, Option<DocumentIdentity>)>,
        /// hwnd -> (queued_at, generation) for an in-flight query.
        pending: HashMap<isize, (Instant, u64)>,
        next_generation: u64,
    }

    struct WorkerHandle {
        id: u64,
        tx: Sender<(isize, u64)>,
    }

    /// Frees the worker's abandoned slot even if the thread panics.
    struct WorkerExitGuard(u64);
    impl Drop for WorkerExitGuard {
        fn drop(&mut self) {
            lock_gate().on_exit(self.0);
        }
    }

    static CACHE: OnceLock<Mutex<DocumentCache>> = OnceLock::new();
    static WORKER: OnceLock<Mutex<Option<WorkerHandle>>> = OnceLock::new();
    static GATE: OnceLock<Mutex<DocumentWorkerGate>> = OnceLock::new();
    static NEXT_WORKER_ID: AtomicU64 = AtomicU64::new(1);
    fn cache() -> &'static Mutex<DocumentCache> {
        CACHE.get_or_init(|| Mutex::new(DocumentCache::default()))
    }
    fn worker_slot() -> &'static Mutex<Option<WorkerHandle>> {
        WORKER.get_or_init(|| Mutex::new(None))
    }
    fn gate() -> &'static Mutex<DocumentWorkerGate> {
        GATE.get_or_init(|| Mutex::new(DocumentWorkerGate::default()))
    }
    fn lock_gate() -> MutexGuard<'static, DocumentWorkerGate> {
        gate()
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
    fn store(hwnd: isize, generation: u64, state: Option<DocumentIdentity>) {
        let accepted = if let Ok(mut cache) = cache().lock() {
            // Generation guard: a wedged query that completes after its watchdog fired
            // must not overwrite or clear the replacement query's state.
            if cache.pending.get(&hwnd).map(|(_, gen)| *gen) == Some(generation) {
                cache.pending.remove(&hwnd);
                cache.entries.insert(hwnd, (Instant::now(), state));
                true
            } else {
                false
            }
        } else {
            false
        };
        if accepted {
            lock_gate().on_success();
        }
    }
    fn dispatch(hwnd: isize, generation: u64) -> bool {
        let mut slot = match worker_slot().lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(handle) = slot.as_ref() {
            if handle.tx.send((hwnd, generation)).is_ok() {
                return true;
            }
            *slot = None;
        }
        // Lock order is worker slot -> gate everywhere (see document_identity_async),
        // so the worker's exit guard cannot race the cap check.
        let can_spawn = {
            let gate = lock_gate();
            gate.can_spawn(Instant::now())
        };
        if !can_spawn {
            return false;
        }
        let worker_id = NEXT_WORKER_ID.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel::<(isize, u64)>();
        let spawned = std::thread::Builder::new()
            .name("inframe-document-uia".into())
            .spawn(move || {
                let _exit = WorkerExitGuard(worker_id);
                let initialized = unsafe {
                    windows::Win32::System::Com::CoInitializeEx(
                        None,
                        windows::Win32::System::Com::COINIT_MULTITHREADED,
                    )
                    .is_ok()
                };
                // One UIAutomation for the worker's whole lifetime (issue #144): the
                // old query created a fresh UIAutomation (CoCreateInstance) on every
                // 5s refresh. new_direct reuses the CoInitializeEx above.
                let automation = if initialized {
                    uiautomation::UIAutomation::new_direct().ok()
                } else {
                    None
                };
                while let Ok((hwnd, generation)) = rx.recv() {
                    let state = match automation.as_ref() {
                        Some(automation) => query_document_identity_now(automation, hwnd),
                        None => None,
                    };
                    store(hwnd, generation, state);
                }
                drop(automation);
                if initialized {
                    unsafe { windows::Win32::System::Com::CoUninitialize(); }
                }
            });
        match spawned {
            Ok(_) => {
                let _ = tx.send((hwnd, generation));
                *slot = Some(WorkerHandle { id: worker_id, tx });
                true
            }
            Err(_) => false,
        }
    }

    if !hwnd_is_alive(hwnd_value) {
        // Dead-HWND cleanup (issue #104/#119): drop any cached identity and pending query
        // for a vanished window so a recycled HWND never inherits stale data.
        if let Ok(mut cache) = cache().lock() {
            cache.entries.remove(&hwnd_value);
            cache.pending.remove(&hwnd_value);
        }
        return None;
    }
    let mut request: Option<(isize, u64)> = None;
    let mut abandon_worker = false;
    let cached = if let Ok(mut cache) = cache().lock() {
        let dead: Vec<isize> = cache
            .entries
            .keys()
            .copied()
            .filter(|hwnd| !hwnd_is_alive(*hwnd))
            .collect();
        for hwnd in dead {
            cache.entries.remove(&hwnd);
            cache.pending.remove(&hwnd);
        }
        if cache.entries.len() > MAX_DOCUMENT_CACHE_ENTRIES {
            let mut by_age: Vec<(isize, Instant)> = cache
                .entries
                .iter()
                .map(|(hwnd, (ts, _))| (*hwnd, *ts))
                .collect();
            by_age.sort_by_key(|(_, ts)| *ts);
            for (hwnd, _) in by_age
                .into_iter()
                .take(cache.entries.len() - MAX_DOCUMENT_CACHE_ENTRIES)
            {
                cache.entries.remove(&hwnd);
            }
        }
        // Pending 3s watchdog (issue #104): clear a wedged query so a fresh one can be
        // queued. The stale worker result is ignored by the generation check.
        let stale_pending = cache
            .pending
            .get(&hwnd_value)
            .is_some_and(|(queued, _)| queued.elapsed() >= Duration::from_secs(3));
        if stale_pending {
            cache.pending.remove(&hwnd_value);
            // Abandon the wedged worker (issue #127): a hung cross-process UIA call must
            // not block replacement queries behind it; the old thread exits on its own
            // once the call returns and its stale result is rejected by the generation guard.
            abandon_worker = true;
        }
        let cached = cache.entries.get(&hwnd_value).cloned();
        let stale = cached
            .as_ref()
            .map(|(ts, _)| ts.elapsed() >= Duration::from_secs(5))
            .unwrap_or(true);
        if stale && !cache.pending.contains_key(&hwnd_value) {
            cache.next_generation = cache.next_generation.wrapping_add(1);
            let generation = cache.next_generation;
            cache.pending.insert(hwnd_value, (Instant::now(), generation));
            request = Some((hwnd_value, generation));
        }
        cached.and_then(|(_, state)| state)
    } else {
        None
    };
    if abandon_worker {
        // Take the handle and record the abandonment while holding the slot lock: the
        // worker's exit guard (which frees this id from the gate) runs only after the
        // dropped Sender is observed, so the id cannot be lost (issue #144).
        let mut slot = match worker_slot().lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(handle) = slot.take() {
            lock_gate().on_abandon(Instant::now(), handle.id);
            // handle drops here, dropping its Sender.
        }
    }
    if let Some((hwnd, generation)) = request {
        if !dispatch(hwnd, generation) {
            if let Ok(mut cache) = cache().lock() {
                if cache.pending.get(&hwnd).map(|(_, gen)| *gen) == Some(generation) {
                    cache.pending.remove(&hwnd);
                }
            }
        }
    }
    cached
}

#[cfg(not(windows))]
#[derive(Debug, Clone, Default)]
pub struct DocumentIdentity {
    pub uri: Option<String>,
    pub hash: Option<String>,
}

#[cfg(not(windows))]
pub fn document_identity_async(_hwnd_value: isize) -> Option<DocumentIdentity> {
    None
}

#[cfg(test)]
mod tests {
    use super::plausible_document_uri;

    #[test]
    fn document_uri_classifier_accepts_urls_and_document_paths_only() {
        assert_eq!(
            plausible_document_uri("https://example.test/paper.pdf#p=3"),
            Some("https://example.test/paper.pdf#p=3".into())
        );
        assert_eq!(
            plausible_document_uri(r"D:\docs\paper.pdf"),
            Some(r"D:\docs\paper.pdf".into())
        );
        assert_eq!(
            plausible_document_uri(r"\\server\share\paper.docx"),
            Some(r"\\server\share\paper.docx".into())
        );
        assert_eq!(plausible_document_uri("ordinary editable text"), None);
        assert_eq!(plausible_document_uri("D:\\docs\\archive.zip"), None);
    }

    #[test]
    fn document_identity_dead_hwnd_is_none() {
        assert!(super::document_identity_async(0).is_none());
        #[cfg(windows)]
        assert!(super::document_identity_async(0x7fff_ffff).is_none());
    }

    #[cfg(windows)]
    mod windows_only {
        use super::super::{
            document_breaker_backoff_ms, stable_url_identity, DocumentWorkerGate, LruCache,
        };
        use std::time::{Duration, Instant};

        #[test]
        fn stable_url_identity_keeps_identity_query_params() {
            let a = stable_url_identity("https://www.youtube.com/watch?v=A");
            let b = stable_url_identity("https://www.youtube.com/watch?v=B");
            assert_ne!(a, b, "watch?v=A and watch?v=B are different documents");
            assert_eq!(a, "url:https://www.youtube.com/watch?v=A");
        }

        #[test]
        fn stable_url_identity_strips_only_known_tracking_view_params() {
            assert_eq!(
                stable_url_identity("https://example.test/paper.pdf?utm_source=x#page=3"),
                stable_url_identity("https://example.test/paper.pdf#page=8")
            );
            assert_eq!(
                stable_url_identity("https://example.test/paper.pdf?utm_source=x#page=3"),
                "url:https://example.test/paper.pdf"
            );
            assert_eq!(
                stable_url_identity(
                    "https://example.test/w?utm_campaign=a&fbclid=b&gclid=c&ref=d&page=4&p=5&t=30#p=9"
                ),
                "url:https://example.test/w"
            );
            assert_eq!(
                stable_url_identity(
                    "https://example.test/view?doc=5&utm_medium=email&id=7&t=30&page=2"
                ),
                "url:https://example.test/view?doc=5&id=7"
            );
            assert_eq!(
                stable_url_identity("https://example.test/w?UTM_Source=x&v=1"),
                "url:https://example.test/w?v=1"
            );
        }

        #[test]
        fn stable_url_identity_is_order_insensitive() {
            assert_eq!(
                stable_url_identity("https://example.test/w?b=2&a=1"),
                stable_url_identity("https://example.test/w?a=1&b=2")
            );
            assert_eq!(
                stable_url_identity("https://example.test/w?b=2&a=1"),
                "url:https://example.test/w?a=1&b=2"
            );
        }

        #[test]
        fn document_worker_gate_caps_abandoned_workers_and_honours_the_breaker() {
            let t0 = Instant::now();
            let mut gate = DocumentWorkerGate::default();
            assert_eq!(gate.abandoned_count(), 0);
            assert!(gate.can_spawn(t0));

            // First abandoned worker: a replacement is allowed immediately.
            assert!(gate.on_abandon(t0, 1));
            assert_eq!(gate.abandoned_count(), 1);
            assert!(gate.can_spawn(t0));

            // The same worker is only counted once.
            assert!(gate.on_abandon(t0, 1));
            assert_eq!(gate.abandoned_count(), 1);

            // Second abandoned worker reaches the hard cap and trips the breaker.
            assert!(!gate.on_abandon(t0, 2));
            assert_eq!(gate.abandoned_count(), 2);
            assert!(!gate.can_spawn(t0));

            // After the 3s breaker window the cap still blocks a third spawn.
            assert!(!gate.can_spawn(t0 + Duration::from_secs(10)));

            // Only an abandoned thread actually exiting frees a slot.
            gate.on_exit(99);
            assert_eq!(gate.abandoned_count(), 2);
            gate.on_exit(2);
            assert_eq!(gate.abandoned_count(), 1);
            assert!(!gate.can_spawn(t0));
            assert!(gate.can_spawn(t0 + Duration::from_secs(3)));
        }

        #[test]
        fn document_worker_gate_backoff_grows_and_success_resets_it() {
            let t0 = Instant::now();
            let mut gate = DocumentWorkerGate::default();
            assert!(gate.on_abandon(t0, 1));
            assert!(!gate.on_abandon(t0, 2));
            gate.on_exit(2);
            // First trip: 3s window.
            assert!(!gate.can_spawn(t0 + Duration::from_millis(2_999)));
            assert!(gate.can_spawn(t0 + Duration::from_millis(3_000)));

            let t1 = t0 + Duration::from_millis(3_000);
            assert!(!gate.on_abandon(t1, 3));
            assert!(!gate.can_spawn(t1 + Duration::from_millis(5_999)));
            gate.on_exit(3);
            assert!(gate.can_spawn(t1 + Duration::from_millis(6_000)));

            let t2 = t1 + Duration::from_millis(6_000);
            assert!(!gate.on_abandon(t2, 4));
            assert!(!gate.can_spawn(t2 + Duration::from_millis(11_999)));
            gate.on_exit(4);
            assert!(gate.can_spawn(t2 + Duration::from_millis(12_000)));

            // A fresh result clears the breaker and restarts the backoff.
            gate.on_success();
            assert_eq!(gate.abandoned_count(), 1);
            assert!(gate.can_spawn(t2));
            assert!(!gate.on_abandon(t2, 5));
            gate.on_exit(5);
            assert!(!gate.can_spawn(t2 + Duration::from_millis(2_999)));
            assert!(gate.can_spawn(t2 + Duration::from_millis(3_000)));
        }

        #[test]
        fn document_breaker_backoff_sequence_is_bounded_exponential() {
            assert_eq!(document_breaker_backoff_ms(0), 3_000);
            assert_eq!(document_breaker_backoff_ms(1), 6_000);
            assert_eq!(document_breaker_backoff_ms(2), 12_000);
            assert_eq!(document_breaker_backoff_ms(3), 24_000);
            assert_eq!(document_breaker_backoff_ms(4), 48_000);
            assert_eq!(document_breaker_backoff_ms(5), 60_000);
            assert_eq!(document_breaker_backoff_ms(u32::MAX), 60_000);
        }

        #[test]
        fn print_cache_evicts_only_the_least_recently_used_entry() {
            let mut cache = LruCache::new(64);
            for i in 0..64u32 {
                cache.insert(i, i);
            }
            assert_eq!(cache.len(), 64);

            // Refresh 0 so 1 becomes the least recently used entry.
            assert_eq!(cache.get(&0), Some(0));
            cache.insert(64, 64);
            assert_eq!(cache.len(), 64, "fixed capacity must hold");
            assert_eq!(cache.get(&1), None, "LRU entry must be evicted");
            assert_eq!(cache.get(&0), Some(0));
            assert_eq!(cache.get(&64), Some(64));

            // Touching 2 keeps it when the next insertion evicts 3.
            assert_eq!(cache.get(&2), Some(2));
            cache.insert(65, 65);
            assert_eq!(cache.len(), 64);
            assert_eq!(cache.get(&3), None);
            assert_eq!(cache.get(&2), Some(2));

            // Updating an existing key refreshes recency without growing the cache.
            cache.insert(2, 200);
            assert_eq!(cache.len(), 64);
            assert_eq!(cache.get(&2), Some(200));
        }

        #[test]
        fn print_cache_keeps_64_most_recent_fingerprints_across_many_files() {
            let dir = tempfile::tempdir().unwrap();
            for i in 0..65u32 {
                let path = dir.path().join(format!("doc-{i}.pdf"));
                std::fs::write(&path, format!("payload-{i}")).unwrap();
                let path = path.to_string_lossy().into_owned();
                assert!(super::super::sha256_file_fingerprint(&path).is_some());
            }
            let len = super::super::PRINT_CACHE
                .get()
                .expect("fingerprint cache initialized")
                .lock()
                .unwrap()
                .len();
            assert_eq!(len, 64, "65 files must evict LRU, not clear the cache");
        }
    }
}
