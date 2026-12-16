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
    let local = if path.to_ascii_lowercase().starts_with("file:///") {
        let encoded = path.get(8..)?;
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
        path.to_string()
    };
    let mut file = std::fs::File::open(&local).ok()?;
    let mut hasher = sha2::Sha256::new();
    let mut buffer = [0_u8; 64 * 1024];
    loop {
        let read = file.read(&mut buffer).ok()?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Some(format!("sha256:{:x}", hasher.finalize()))
}

#[cfg(windows)]
fn stable_url_identity(url: &str) -> String {
    // URLs are already immutable document coordinates. Keep the identity explicit rather
    // than pretending a hash of the locator is a content hash.
    format!("url:{}", url)
}

#[cfg(windows)]
fn query_document_identity_now(hwnd_value: isize) -> Option<DocumentIdentity> {
    use uiautomation::patterns::UIValuePattern;
    use uiautomation::types::Handle as UiaHandle;
    use uiautomation::UIAutomation;

    fn walk(
        walker: &uiautomation::UITreeWalker,
        element: &uiautomation::UIElement,
        depth: usize,
        budget: &mut usize,
        best: &mut Option<(u8, String)>,
    ) {
        if *budget == 0 {
            return;
        }
        *budget -= 1;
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
        if depth == 0 || *budget == 0 {
            return;
        }
        if let Ok(child) = walker.get_first_child(element) {
            let mut current = Some(child);
            while let Some(item) = current {
                if *budget == 0 {
                    break;
                }
                walk(walker, &item, depth - 1, budget, best);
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
    walk(&walker, &root, 8, &mut budget, &mut best);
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

/// Non-blocking last-known document identity. Refreshes at most every five seconds per hwnd.
#[cfg(windows)]
pub fn document_identity_async(hwnd_value: isize) -> Option<DocumentIdentity> {
    use std::collections::{HashMap, HashSet};
    use std::sync::{Mutex, OnceLock};
    use std::time::{Duration, Instant};

    #[derive(Default)]
    struct DocumentCache {
        entries: HashMap<isize, (Instant, Option<DocumentIdentity>)>,
        pending: HashSet<isize>,
    }

    static CACHE: OnceLock<Mutex<DocumentCache>> = OnceLock::new();
    let cache = CACHE.get_or_init(|| Mutex::new(DocumentCache::default()));
    let mut should_refresh = false;
    let cached = if let Ok(mut cache) = cache.lock() {
        let cached = cache.entries.get(&hwnd_value).cloned();
        let stale = cached
            .as_ref()
            .map(|(ts, _)| ts.elapsed() >= Duration::from_secs(5))
            .unwrap_or(true);
        if stale && cache.pending.insert(hwnd_value) {
            should_refresh = true;
        }
        cached.and_then(|(_, state)| state)
    } else {
        None
    };
    if should_refresh {
        std::thread::spawn(move || {
            let state = query_document_identity_now(hwnd_value);
            if let Some(cache) = CACHE.get() {
                if let Ok(mut cache) = cache.lock() {
                    cache.entries.insert(hwnd_value, (Instant::now(), state));
                    cache.pending.remove(&hwnd_value);
                }
            }
        });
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
}
