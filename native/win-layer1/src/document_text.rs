//! PDF text-layer direct extraction (issue #89 P2, original #69 Upgrade B).
//!
//! Reading the embedded text/vector layer of a PDF beats OCR on every axis:
//! exact characters, CJK-correct, zero inference latency. `lopdf` is the mature
//! pure-Rust parser (issue #63 policy: no homegrown PDF parsing).

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentTextResult {
    pub path: String,
    pub page_count: u32,
    /// 1-based pages actually extracted.
    pub pages: Vec<u32>,
    pub text: String,
    /// True when the text layer was empty (scanned/image-only PDF) — the caller
    /// should fall back to the OCR path instead of treating this as a failure.
    pub text_layer_empty: bool,
}

/// Extracts the text layer of a local PDF. `pages` are 1-based; an empty list
/// extracts the whole document (capped at 200 pages to bound memory).
pub fn extract_pdf_text(path: &str, pages: &[u32]) -> Result<String, String> {
    let doc = lopdf::Document::load(path).map_err(|err| format!("pdf load failed: {err}"))?;
    let page_count = doc.get_pages().len() as u32;
    let selected: Vec<u32> = if pages.is_empty() {
        (1..=page_count.min(200)).collect()
    } else {
        pages.iter().copied().filter(|p| *p >= 1 && *p <= page_count).collect()
    };
    if selected.is_empty() {
        return Err(format!("no valid pages in selection (document has {page_count} pages)"));
    }
    doc.extract_text(&selected)
        .map_err(|err| format!("pdf text extraction failed: {err}"))
}

pub fn pdf_text_result(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    let doc = lopdf::Document::load(path).map_err(|err| format!("pdf load failed: {err}"))?;
    let page_count = doc.get_pages().len() as u32;
    let selected: Vec<u32> = if pages.is_empty() {
        (1..=page_count.min(200)).collect()
    } else {
        pages.iter().copied().filter(|p| *p >= 1 && *p <= page_count).collect()
    };
    if selected.is_empty() {
        return Err(format!("no valid pages in selection (document has {page_count} pages)"));
    }
    let text = doc
        .extract_text(&selected)
        .map_err(|err| format!("pdf text extraction failed: {err}"))?;
    Ok(DocumentTextResult {
        path: path.to_string(),
        page_count,
        pages: selected,
        text_layer_empty: text.trim().is_empty(),
        text,
    })
}

fn ascii_starts_with_ignore_case(value: &str, prefix: &str) -> bool {
    value.len() >= prefix.len()
        && value.as_bytes()[..prefix.len()].eq_ignore_ascii_case(prefix.as_bytes())
}

fn strip_fragment(value: &str) -> &str {
    match value.find(['#', '?']) {
        Some(idx) => &value[..idx],
        None => value,
    }
}

/// Extracts the local filesystem path from a document URI when it is one.
/// Returns None for URLs and non-PDF documents.
///
/// Supports RFC 8089 `file:///C:/...`, `file://localhost/C:/...` and
/// `file://server/share/...` (authority becomes a UNC path), plus bare
/// Windows/WSL UNC paths such as `\\wsl$\Ubuntu\...` (issue #94/#104/#119).
pub fn local_pdf_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if ascii_starts_with_ignore_case(trimmed, "file:") {
        let after = strip_fragment(&trimmed["file:".len()..]);
        let raw_path = if let Some(after_slashes) = after.strip_prefix("//") {
            let (authority, tail) = match after_slashes.find('/') {
                Some(idx) => (&after_slashes[..idx], &after_slashes[idx..]),
                None => (after_slashes, ""),
            };
            if authority.is_empty() || authority.eq_ignore_ascii_case("localhost") {
                tail.to_string()
            } else {
                // RFC 8089 file://server/share/... maps to a UNC path.
                let mut unc = format!("\\\\{}", authority);
                unc.push_str(&tail.replace('/', "\\"));
                unc
            }
        } else {
            after.to_string()
        };
        let mut decoded = percent_decode(&raw_path);
        // Trim a leading slash before a Windows drive letter (`file:///C:/x` -> `C:/x`).
        let bytes = decoded.as_bytes();
        if bytes.len() >= 3
            && bytes[0] == b'/'
            && bytes[1].is_ascii_alphabetic()
            && bytes[2] == b':'
        {
            decoded.remove(0);
        }
        return decoded.to_lowercase().ends_with(".pdf").then_some(decoded);
    }
    let nofrag = strip_fragment(trimmed);
    let lower = nofrag.to_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return None;
    }
    if lower.ends_with(".pdf") && (nofrag.contains('\\') || nofrag.contains(":/") || nofrag.contains('/')) {
        return Some(nofrag.to_string());
    }
    None
}

fn percent_decode(input: &str) -> String {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let Ok(v) = u8::from_str_radix(&input[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// Normalizes a requested page selection for cache identity (issue #94/#104):
/// [3,1,3] and [1,3] are the same extraction request. Empty stays empty (meaning
/// "whole document", capped at 200 pages).
fn normalized_pages(pages: &[u32]) -> Vec<u32> {
    let mut normalized: Vec<u32> = pages.iter().copied().filter(|page| *page >= 1).collect();
    normalized.sort_unstable();
    normalized.dedup();
    normalized
}

/// Identity of one cached extraction result: the real file version
/// (canonical path + size + nanosecond mtime) plus normalized page selection.
#[derive(Debug, Clone, PartialEq, Eq)]
struct PageCacheKey {
    path: String,
    size: u64,
    mtime_ns: u128,
    pages: Vec<u32>,
}

/// Small true-LRU cache: a hit moves the entry to the most-recent position and an
/// insert evicts the least-recently-used entry (issue #94/#104/#119 — the old
/// HashMap evicted an arbitrary key and included the raw page slice in the key).
struct PageCache {
    capacity: usize,
    entries: Vec<(PageCacheKey, DocumentTextResult)>,
}

impl PageCache {
    fn new(capacity: usize) -> Self {
        Self { capacity: capacity.max(1), entries: Vec::new() }
    }

    fn get(&mut self, key: &PageCacheKey) -> Option<DocumentTextResult> {
        let index = self.entries.iter().position(|(candidate, _)| candidate == key)?;
        let entry = self.entries.remove(index);
        let value = entry.1.clone();
        self.entries.push(entry);
        Some(value)
    }

    fn insert(&mut self, key: PageCacheKey, value: DocumentTextResult) {
        if let Some(index) = self.entries.iter().position(|(candidate, _)| *candidate == key) {
            self.entries.remove(index);
        }
        while self.entries.len() >= self.capacity {
            self.entries.remove(0);
        }
        self.entries.push((key, value));
    }
}

fn stat_page_cache_key(path: &str, pages: &[u32]) -> Result<PageCacheKey, String> {
    let metadata = std::fs::metadata(path).map_err(|err| format!("pdf stat failed: {err}"))?;
    let mtime_ns = metadata
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let canonical = std::fs::canonicalize(path)
        .map(|canonical| canonical.to_string_lossy().into_owned())
        .unwrap_or_else(|_| path.to_string());
    Ok(PageCacheKey {
        path: canonical,
        size: metadata.len(),
        mtime_ns,
        pages: normalized_pages(pages),
    })
}

/// Memoized PDF extraction (issue #94): lopdf parsing is synchronous and heavy
/// (up to 200 pages). Companions re-read the same document constantly while
/// painting, so cache per (path, size, mtime_ns, normalized pages) with a bounded
/// true-LRU; repeat reads become ~0ms.
pub fn pdf_text_result_cached(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<PageCache>> = OnceLock::new();
    let key = stat_page_cache_key(path, pages)?;
    let cache = CACHE.get_or_init(|| Mutex::new(PageCache::new(8)));
    if let Ok(mut guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Ok(hit);
        }
    }
    let result = pdf_text_result(path, &normalized_pages(pages))?;
    if let Ok(mut guard) = cache.lock() {
        guard.insert(key, result.clone());
    }
    Ok(result)
}

/// Async wrapper for IPC handlers (issue #94/#104/#119): lopdf parsing and page
/// extraction run on Tokio's blocking pool so the single control loop can keep
/// serving observe/paint/act while a 200-page PDF is parsed. Callers should await
/// this instead of calling the synchronous variant on the IPC thread.
pub async fn pdf_text_result_cached_async(
    path: String,
    pages: Vec<u32>,
) -> Result<DocumentTextResult, String> {
    tokio::task::spawn_blocking(move || pdf_text_result_cached(&path, &pages))
        .await
        .map_err(|err| format!("pdf text extraction task failed: {err}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_pdf_path_handles_rfc8089_localhost_and_drive_urls() {
        assert_eq!(
            local_pdf_path("file:///C:/Users/me/My%20Paper.pdf#page=3").as_deref(),
            Some("C:/Users/me/My Paper.pdf")
        );
        assert_eq!(
            local_pdf_path("file://localhost/C:/Users/me/paper.pdf").as_deref(),
            Some("C:/Users/me/paper.pdf")
        );
        assert_eq!(
            local_pdf_path("file://localhost/D:/docs/a.pdf?x=1").as_deref(),
            Some("D:/docs/a.pdf")
        );
    }

    #[test]
    fn local_pdf_path_handles_unc_and_wsl_paths() {
        assert_eq!(
            local_pdf_path("file://fileserver/share/reports/a.pdf").as_deref(),
            Some("\\\\fileserver\\share\\reports\\a.pdf")
        );
        assert_eq!(
            local_pdf_path("\\\\wsl$\\Ubuntu\\home\\me\\paper.pdf").as_deref(),
            Some("\\\\wsl$\\Ubuntu\\home\\me\\paper.pdf")
        );
        assert_eq!(
            local_pdf_path("\\\\wsl.localhost\\Ubuntu\\home\\me\\paper.pdf#page=2").as_deref(),
            Some("\\\\wsl.localhost\\Ubuntu\\home\\me\\paper.pdf")
        );
        assert_eq!(local_pdf_path("https://example.com/a.pdf"), None);
        assert_eq!(local_pdf_path("file:///tmp/notes.txt"), None);
    }

    #[test]
    fn normalized_pages_is_order_and_duplicate_insensitive() {
        assert_eq!(normalized_pages(&[3, 1, 3, 2]), vec![1, 2, 3]);
        assert_eq!(normalized_pages(&[0]), Vec::<u32>::new());
        assert_eq!(normalized_pages(&[]), Vec::<u32>::new());
    }

    fn key(path: &str) -> PageCacheKey {
        PageCacheKey { path: path.to_string(), size: 1, mtime_ns: 2, pages: vec![1] }
    }

    fn result(path: &str) -> DocumentTextResult {
        DocumentTextResult {
            path: path.to_string(),
            page_count: 1,
            pages: vec![1],
            text: path.to_string(),
            text_layer_empty: false,
        }
    }

    #[test]
    fn page_cache_is_true_lru() {
        let mut cache = PageCache::new(2);
        cache.insert(key("a"), result("a"));
        cache.insert(key("b"), result("b"));
        // Touch "a" so "b" becomes least-recently-used.
        assert!(cache.get(&key("a")).is_some());
        cache.insert(key("c"), result("c"));
        assert!(cache.get(&key("b")).is_none(), "least recently used entry must be evicted");
        assert!(cache.get(&key("a")).is_some());
        assert!(cache.get(&key("c")).is_some());
    }

    #[test]
    fn page_cache_key_distinguishes_version_and_pages() {
        let base = PageCacheKey { path: "p".into(), size: 10, mtime_ns: 100, pages: vec![1] };
        let newer = PageCacheKey { mtime_ns: 200, ..base.clone() };
        let other_pages = PageCacheKey { pages: vec![1, 2], ..base.clone() };
        assert_ne!(base, newer);
        assert_ne!(base, other_pages);
    }
}
