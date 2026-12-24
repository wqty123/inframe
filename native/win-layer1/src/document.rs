//! Best-effort document identity probing for host windows.
//!
//! Browser/PDF document identity is not exposed uniformly through Win32. A background worker
//! inspects a bounded shallow UIA slice for plausible URL or local-document values and caches
//! the result so IPC/rendering never wait on a cross-process tree scan.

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

#[cfg(windows)]
fn sha256_file_fingerprint(path: &str) -> Option<String> {
    use sha2::Digest;
    use std::io::Read;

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
    use std::sync::{Mutex, OnceLock};
    static PRINT_CACHE: OnceLock<Mutex<std::collections::HashMap<(String, u64, i64), String>>> = OnceLock::new();
    let meta = std::fs::metadata(&local).ok()?;
    let size = meta.len();
    let mtime_ns = meta
        .modified()
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i64)
        .unwrap_or(0);
    let cache_key = (local.clone(), size, mtime_ns);
    let cache = PRINT_CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&cache_key) {
            return Some(hit.clone());
        }
    }
    use std::io::{Seek, SeekFrom};
    let mut file = std::fs::File::open(&local).ok()?;
    let mut hasher = sha2::Sha256::new();
    let mut head = vec![0_u8; 64 * 1024];
    let head_len = file.read(&mut head).unwrap_or(0);
    hasher.update(&head[..head_len]);
    if size > 64 * 1024 {
        let _ = file.seek(SeekFrom::End(-(64 * 1024)));
        let mut tail = vec![0_u8; 64 * 1024];
        let tail_len = file.read(&mut tail).unwrap_or(0);
        hasher.update(&tail[..tail_len]);
    }
    hasher.update(size.to_le_bytes());
    let fingerprint = format!("fp:{:x}", hasher.finalize());
    if let Ok(mut guard) = cache.lock() {
        if guard.len() > 64 {
            guard.clear();
        }
        guard.insert(cache_key, fingerprint.clone());
    }
    Some(fingerprint)
}

#[cfg(windows)]
fn stable_url_identity(url: &str) -> String {
    // Fragments/queries are page-level coordinates, not identity (issue #76): flipping
    // from #page=1 to #page=5 must not orphan the spatial memory of the same paper.
    let canonical = url.split('#').next().unwrap_or(url);
    let canonical = canonical.split('?').next().unwrap_or(canonical);
    format!("url:{}", canonical)
}

#[cfg(windows)]
fn query_document_identity_now(hwnd_value: isize) -> Option<DocumentIdentity> {
    use uiautomation::patterns::UIValuePattern;
    use uiautomation::types::Handle as UiaHandle;
    use uiautomation::types::ControlType;
    use uiautomation::UIAutomation;

    /// Recursively walks the top shell looking for the address bar / document path.
    /// Only shallow chrome controls (Edit/ComboBox outside a Document subtree) are
    /// trusted (issue #104): page content and document bodies can contain editable
    /// text fields holding arbitrary URLs or file-like strings, which would let
    /// `hostKey` hijack a document identity. Password inputs are always skipped.
    #[allow(clippy::too_many_arguments)]
    fn walk(
        walker: &uiautomation::UITreeWalker,
        element: &uiautomation::UIElement,
        level: usize,
        max_level: usize,
        under_document: bool,
        budget: &mut usize,
        best: &mut Option<(u8, String)>,
    ) {
        if *budget == 0 || level > max_level {
            return;
        }
        *budget -= 1;
        let control_type = element.get_control_type().ok();
        let is_document = matches!(control_type, Some(ControlType::Document));
        let shell_role = matches!(control_type, Some(ControlType::Edit | ControlType::ComboBox));
        if shell_role && !under_document && !is_document {
            // Never read a selection/value out of a password box; an errored
            // `IsPassword` query fails closed (treated as protected).
            let is_password = element.is_password().unwrap_or(true);
            if !is_password {
                if let Ok(pattern) = element.get_pattern::<UIValuePattern>() {
                    if let Ok(value) = pattern.get_value() {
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
                                *best = Some((rank, uri));
                            }
                        }
                    }
                }
            }
        }
        if level == max_level || *budget == 0 {
            return;
        }
        let children_under_document = under_document || is_document;
        if let Ok(child) = walker.get_first_child(element) {
            let mut current = Some(child);
            while let Some(item) = current {
                if *budget == 0 {
                    break;
                }
                walk(
                    walker,
                    &item,
                    level + 1,
                    max_level,
                    children_under_document,
                    budget,
                    best,
                );
                current = walker.get_next_sibling(&item).ok();
            }
        }
    }

    let automation = UIAutomation::new().ok()?;
    let root = automation
        .element_from_handle(UiaHandle::from(hwnd_value))
        .ok()?;
    let walker = automation.create_tree_walker().ok()?;
    // Address bars and PDF path controls are normally shallow shell chrome. Bound both depth
    // and element count: this is identity metadata, not a full UIA scene scan.
    let mut budget = 160_usize;
    let mut best = None;
    // Top-shell bound: address bars/path boxes live within a few levels of the root.
    walk(&walker, &root, 0, 5, false, &mut budget, &mut best);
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
    use std::sync::mpsc::{self, Sender};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct DocumentCache {
        entries: HashMap<isize, (Instant, Option<DocumentIdentity>)>,
        /// hwnd -> (queued_at, generation) for an in-flight query.
        pending: HashMap<isize, (Instant, u64)>,
        next_generation: u64,
    }

    static CACHE: OnceLock<Mutex<DocumentCache>> = OnceLock::new();
    static WORKER: OnceLock<Mutex<Option<Sender<(isize, u64)>>>> = OnceLock::new();
    fn cache() -> &'static Mutex<DocumentCache> {
        CACHE.get_or_init(|| Mutex::new(DocumentCache::default()))
    }
    fn worker_slot() -> &'static Mutex<Option<Sender<(isize, u64)>>> {
        WORKER.get_or_init(|| Mutex::new(None))
    }
    fn store(hwnd: isize, generation: u64, state: Option<DocumentIdentity>) {
        if let Ok(mut cache) = cache().lock() {
            // Generation guard: a wedged query that completes after its watchdog fired
            // must not overwrite or clear the replacement query's state.
            if cache.pending.get(&hwnd).map(|(_, gen)| *gen) == Some(generation) {
                cache.pending.remove(&hwnd);
                cache.entries.insert(hwnd, (Instant::now(), state));
            }
        }
    }
    fn dispatch(hwnd: isize, generation: u64) -> bool {
        let mut slot = match worker_slot().lock() {
            Ok(slot) => slot,
            Err(poisoned) => poisoned.into_inner(),
        };
        if let Some(tx) = slot.as_ref() {
            if tx.send((hwnd, generation)).is_ok() {
                return true;
            }
            *slot = None;
        }
        let (tx, rx) = mpsc::channel::<(isize, u64)>();
        let spawned = std::thread::Builder::new()
            .name("inframe-document-uia".into())
            .spawn(move || {
                let initialized = unsafe {
                    windows::Win32::System::Com::CoInitializeEx(
                        None,
                        windows::Win32::System::Com::COINIT_MULTITHREADED,
                    )
                    .is_ok()
                };
                while let Ok((hwnd, generation)) = rx.recv() {
                    let state = query_document_identity_now(hwnd);
                    store(hwnd, generation, state);
                }
                if initialized {
                    unsafe { windows::Win32::System::Com::CoUninitialize(); }
                }
            });
        match spawned {
            Ok(_) => {
                let _ = tx.send((hwnd, generation));
                *slot = Some(tx);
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
        if let Ok(mut slot) = worker_slot().lock() {
            *slot = None;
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
}
