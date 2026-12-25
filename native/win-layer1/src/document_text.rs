//! PDF text-layer direct extraction (issue #89 P2, original #69 Upgrade B).
//!
//! Reading the embedded text/vector layer of a PDF beats OCR on every axis:
//! exact characters, CJK-correct, zero inference latency. `lopdf` is the mature
//! pure-Rust parser (issue #63 policy: no homegrown PDF parsing).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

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
    let selected = selected_pages(page_count, pages);
    if selected.is_empty() {
        return Err(format!("no valid pages in selection (document has {page_count} pages)"));
    }
    doc.extract_text(&selected)
        .map_err(|err| format!("pdf text extraction failed: {err}"))
}

pub fn pdf_text_result(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    let doc = lopdf::Document::load(path).map_err(|err| format!("pdf load failed: {err}"))?;
    let page_count = doc.get_pages().len() as u32;
    let selected = selected_pages(page_count, pages);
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

/// Small true-LRU cache: a hit moves the entry to the most-recent position and an
/// insert evicts the least-recently-used entry (issue #94/#104/#119/#139).
struct LruCache<K, V> {
    capacity: usize,
    entries: Vec<(K, V)>,
}

impl<K: PartialEq, V: Clone> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self { capacity: capacity.max(1), entries: Vec::new() }
    }

    fn get(&mut self, key: &K) -> Option<V> {
        let index = self.entries.iter().position(|(candidate, _)| candidate == key)?;
        let entry = self.entries.remove(index);
        let value = entry.1.clone();
        self.entries.push(entry);
        Some(value)
    }

    fn insert(&mut self, key: K, value: V) {
        if let Some(index) = self.entries.iter().position(|(candidate, _)| *candidate == key) {
            self.entries.remove(index);
        }
        while self.entries.len() >= self.capacity {
            self.entries.remove(0);
        }
        self.entries.push((key, value));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }
}

/// Maximum number of parsed PDF documents (book handles) kept in the LRU.
/// Issue #139 proposal 18 asks for 4-8 books; six covers alternating between a
/// handful of open papers while bounding retained memory.
const DOCUMENT_CACHE_CAPACITY: usize = 6;

/// Per-page text strings are much smaller than a parsed book, but still bounded:
/// 512 pages spans two 200-page documents plus page-turn/overlap traffic.
const PAGE_CACHE_CAPACITY: usize = 512;

/// Identity of one parsed PDF version: canonical path + size + nanosecond mtime.
/// Rewriting the file on disk changes `size`/`mtime_ns`, which starts a new
/// version automatically (issue #139 - document-handle LRU).
#[derive(Debug, Clone, PartialEq, Eq)]
struct FileVersion {
    path: String,
    size: u64,
    mtime_ns: u128,
}

/// Identity of one cached single page: (file version, 1-based page number).
#[derive(Debug, Clone, PartialEq, Eq)]
struct PageCacheKey {
    file_version: FileVersion,
    page: u32,
}

/// Bounded cache of parsed document handles plus per-page text fragments.
///
/// Previously one whole result was keyed by (file, page selection), so turning
/// from page 1 to page 2 re-parsed the PDF and a [1, 2] request missed a [1]
/// hit. Now one parsed `lopdf::Document` is kept per file version (LRU, 4-8
/// books) and each page's text is cached on its own (bounded LRU).
struct PdfTextCache {
    documents: Mutex<LruCache<FileVersion, Arc<lopdf::Document>>>,
    pages: Mutex<LruCache<PageCacheKey, Arc<str>>>,
    /// Cache-miss observability for tests: parsing/extraction only happen here.
    document_loads: AtomicU64,
    page_extractions: AtomicU64,
}

impl PdfTextCache {
    fn new(document_capacity: usize, page_capacity: usize) -> Self {
        Self {
            documents: Mutex::new(LruCache::new(document_capacity)),
            pages: Mutex::new(LruCache::new(page_capacity)),
            document_loads: AtomicU64::new(0),
            page_extractions: AtomicU64::new(0),
        }
    }

    fn new_default() -> Self {
        Self::new(DOCUMENT_CACHE_CAPACITY, PAGE_CACHE_CAPACITY)
    }

    /// Returns the cached handle for the file's current version, parsing it only
    /// on a miss. Cache locks are never held across `Document::load`.
    fn document_for(&self, path: &str) -> Result<(FileVersion, Arc<lopdf::Document>), String> {
        let version = file_version_of(path)?;
        if let Ok(mut guard) = self.documents.lock() {
            if let Some(document) = guard.get(&version) {
                return Ok((version, document));
            }
        }
        let document = Arc::new(
            lopdf::Document::load(path).map_err(|err| format!("pdf load failed: {err}"))?,
        );
        self.document_loads.fetch_add(1, Ordering::Relaxed);
        // Only memoize if the file did not change while it was being parsed;
        // otherwise the next call reloads under the new version.
        if file_version_of(path).ok().as_ref() == Some(&version) {
            if let Ok(mut guard) = self.documents.lock() {
                guard.insert(version.clone(), document.clone());
            }
        }
        Ok((version, document))
    }

    /// Extracts one page's text, hitting the per-version page cache when
    /// possible. The cache lock is never held across `Document::extract_text`.
    fn page_text(
        &self,
        file_version: &FileVersion,
        document: &lopdf::Document,
        page: u32,
    ) -> Result<Arc<str>, String> {
        let key = PageCacheKey { file_version: file_version.clone(), page };
        if let Ok(mut guard) = self.pages.lock() {
            if let Some(hit) = guard.get(&key) {
                return Ok(hit);
            }
        }
        let text: Arc<str> = document
            .extract_text(&[page])
            .map_err(|err| format!("pdf text extraction failed: {err}"))?
            .into();
        self.page_extractions.fetch_add(1, Ordering::Relaxed);
        if let Ok(mut guard) = self.pages.lock() {
            guard.insert(key, text.clone());
        }
        Ok(text)
    }
}

/// Resolves a requested page selection against `page_count`: an empty list means
/// the whole document (capped at 200 pages); otherwise keep only valid 1-based
/// pages in caller order.
fn selected_pages(page_count: u32, pages: &[u32]) -> Vec<u32> {
    if pages.is_empty() {
        (1..=page_count.min(200)).collect()
    } else {
        pages.iter().copied().filter(|page| *page >= 1 && *page <= page_count).collect()
    }
}

fn file_version_of(path: &str) -> Result<FileVersion, String> {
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
    Ok(FileVersion { path: canonical, size: metadata.len(), mtime_ns })
}

fn pdf_text_result_cached_in(
    cache: &PdfTextCache,
    path: &str,
    pages: &[u32],
) -> Result<DocumentTextResult, String> {
    let (file_version, document) = cache.document_for(path)?;
    let page_count = document.get_pages().len() as u32;
    // Preserve the pre-#139 cached semantics: [3, 1, 3] is the same request as
    // [1, 3] (ascending, deduplicated), independent of the per-page cache keys.
    let mut selected = selected_pages(page_count, pages);
    selected.sort_unstable();
    selected.dedup();
    if selected.is_empty() {
        return Err(format!(
            "no valid pages in selection (document has {page_count} pages)"
        ));
    }
    // Compose the requested selection from per-page cache entries. A page turn
    // (`[1]` -> `[2]`) reuses the parsed handle; an overlapping range (`[1]` ->
    // `[1, 2]`) extracts only the page that is not cached yet.
    let mut text = String::new();
    for page in &selected {
        text.push_str(&cache.page_text(&file_version, &document, *page)?);
    }
    Ok(DocumentTextResult {
        path: path.to_string(),
        page_count,
        pages: selected,
        text_layer_empty: text.trim().is_empty(),
        text,
    })
}

/// Memoized PDF extraction (issue #94/#139): parse each file version at most
/// once (bounded document-handle LRU) and cache single-page text per file
/// version so page turns and overlapping page ranges avoid re-parsing the PDF.
pub fn pdf_text_result_cached(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    static CACHE: OnceLock<PdfTextCache> = OnceLock::new();
    let cache = CACHE.get_or_init(PdfTextCache::new_default);
    pdf_text_result_cached_in(cache, path, pages)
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

    fn file_version(path: &str) -> FileVersion {
        FileVersion { path: path.to_string(), size: 1, mtime_ns: 2 }
    }

    #[test]
    fn file_version_distinguishes_path_size_and_mtime() {
        let base = file_version("p");
        assert_ne!(base, FileVersion { size: 2, ..base.clone() });
        assert_ne!(base, FileVersion { mtime_ns: 3, ..base.clone() });
        assert_ne!(base, FileVersion { path: "q".into(), ..base.clone() });
    }

    #[test]
    fn document_handle_cache_is_true_lru() {
        let mut cache: LruCache<FileVersion, Arc<str>> = LruCache::new(2);
        cache.insert(file_version("a"), Arc::from("a"));
        cache.insert(file_version("b"), Arc::from("b"));
        assert!(cache.get(&file_version("a")).is_some());
        cache.insert(file_version("c"), Arc::from("c"));
        assert!(
            cache.get(&file_version("b")).is_none(),
            "least recently used document must be evicted"
        );
        assert!(cache.get(&file_version("a")).is_some());
        assert!(cache.get(&file_version("c")).is_some());
        assert_eq!(cache.len(), 2);
    }

    #[test]
    fn document_cache_capacity_is_in_requested_four_to_eight_range() {
        assert!((4..=8).contains(&DOCUMENT_CACHE_CAPACITY));
        assert_eq!(DOCUMENT_CACHE_CAPACITY, 6);
    }

    /// Builds a tiny valid PDF with one text line per page. Tests never rely on
    /// real PDFs outside the repo: every fixture is generated into the temp dir.
    fn build_test_pdf(page_texts: &[&str]) -> Vec<u8> {
        let page_count = page_texts.len();
        let first_page_id = 3usize;
        let first_content_id = first_page_id + page_count;
        let font_id = first_content_id + page_count;
        let mut objects: Vec<String> = Vec::new();
        let kids = (0..page_count)
            .map(|index| format!("{} 0 R", first_page_id + index))
            .collect::<Vec<_>>()
            .join(" ");
        objects.push("<< /Type /Catalog /Pages 2 0 R >>".to_string());
        objects.push(format!("<< /Type /Pages /Kids [{kids}] /Count {page_count} >>"));
        for index in 0..page_count {
            objects.push(format!(
                "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {} 0 R >>",
                first_content_id + index
            ));
        }
        for text in page_texts {
            let content = format!("BT /F1 12 Tf 72 720 Td ({text}) Tj ET");
            objects.push(format!(
                "<< /Length {} >>\nstream\n{}\nendstream",
                content.len(),
                content
            ));
        }
        objects.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string());

        let mut pdf = Vec::new();
        pdf.extend_from_slice(b"%PDF-1.4\n");
        let mut offsets = vec![0usize; objects.len() + 1];
        for (index, body) in objects.iter().enumerate() {
            offsets[index + 1] = pdf.len();
            pdf.extend_from_slice(format!("{} 0 obj\n{}\nendobj\n", index + 1, body).as_bytes());
        }
        let xref_offset = pdf.len();
        pdf.extend_from_slice(format!("xref\n0 {}\n", objects.len() + 1).as_bytes());
        pdf.extend_from_slice(b"0000000000 65535 f \n");
        for offset in &offsets[1..] {
            pdf.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        pdf.extend_from_slice(
            format!(
                "trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n",
                objects.len() + 1
            )
            .as_bytes(),
        );
        pdf
    }

    fn temp_pdf_path(tag: &str) -> std::path::PathBuf {
        static NEXT: AtomicU64 = AtomicU64::new(0);
        let sequence = NEXT.fetch_add(1, Ordering::Relaxed);
        std::env::temp_dir().join(format!(
            "inframe-doctext-{}-{tag}-{sequence}.pdf",
            std::process::id()
        ))
    }

    #[test]
    fn page_turn_and_overlapping_range_reuse_cache() {
        let path = temp_pdf_path("turns");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta", "gamma"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        let page_one = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(page_one.page_count, 3);
        assert_eq!(page_one.pages, vec![1]);
        assert_eq!(page_one.text.trim(), "alpha");
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 1);

        // Page turn: same document handle, only page 2's text is extracted.
        let page_two = pdf_text_result_cached_in(&cache, &path_str, &[2]).unwrap();
        assert_eq!(page_two.text.trim(), "beta");
        assert_eq!(
            cache.document_loads.load(Ordering::Relaxed),
            1,
            "page turn must reuse the parsed handle"
        );
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);

        // Repeating page 1 is a single-page cache hit.
        let page_one_again = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(page_one_again.text, page_one.text);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);

        // Overlapping range [1, 2, 3] only extracts the missing page 3.
        let all = pdf_text_result_cached_in(&cache, &path_str, &[1, 2, 3]).unwrap();
        assert_eq!(all.text, "alpha\nbeta\ngamma\n");
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(
            all.text,
            lopdf::Document::load(&path).unwrap().extract_text(&[1, 2, 3]).unwrap()
        );
        assert_eq!(cache.pages.lock().unwrap().len(), 3);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn cached_result_invalidates_when_size_or_mtime_changes() {
        let path = temp_pdf_path("version");
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        std::fs::write(&path, build_test_pdf(&["alpha", "omega"])).unwrap();
        let before = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(before.text.trim(), "alpha");
        let before_version = file_version_of(&path_str).unwrap();
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 1);

        // Same-size rewrite: both words are five bytes, so only content/mtime
        // changes. Force a later mtime to avoid filesystem timestamp granularity.
        std::fs::write(&path, build_test_pdf(&["omega", "alpha"])).unwrap();
        std::fs::OpenOptions::new()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(30))
            .unwrap();
        let after_version = file_version_of(&path_str).unwrap();
        assert_eq!(
            after_version.size, before_version.size,
            "the same-size rewrite must only change mtime"
        );
        assert_ne!(after_version.mtime_ns, before_version.mtime_ns);
        let after = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(after.text.trim(), "omega");
        assert_eq!(
            cache.document_loads.load(Ordering::Relaxed),
            2,
            "mtime change must reload the document"
        );
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 2);

        // Size change: a different document (1 page) is loaded and cached under
        // its own version instead of serving the stale page text.
        std::fs::write(&path, build_test_pdf(&["beta"])).unwrap();
        let resized = pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        assert_eq!(resized.page_count, 1);
        assert_eq!(resized.text.trim(), "beta");
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 3);
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn page_text_cache_is_true_lru_and_only_extracts_misses() {
        let path = temp_pdf_path("page-lru");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta", "gamma"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 2);

        for page in [1u32, 2] {
            pdf_text_result_cached_in(&cache, &path_str, &[page]).unwrap();
        }
        // Touch page 1 so page 2 becomes the LRU entry, then insert page 3.
        pdf_text_result_cached_in(&cache, &path_str, &[1]).unwrap();
        pdf_text_result_cached_in(&cache, &path_str, &[3]).unwrap();
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 3);
        assert_eq!(cache.pages.lock().unwrap().len(), 2);
        assert_eq!(cache.document_loads.load(Ordering::Relaxed), 1);
        // Page 2 was evicted: asking for it again must extract it again.
        pdf_text_result_cached_in(&cache, &path_str, &[2]).unwrap();
        assert_eq!(cache.page_extractions.load(Ordering::Relaxed), 4);

        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn cached_selection_filters_and_normalizes_pages() {
        let path = temp_pdf_path("selection");
        std::fs::write(&path, build_test_pdf(&["alpha", "beta"])).unwrap();
        let path_str = path.to_string_lossy().into_owned();
        let cache = PdfTextCache::new(2, 8);

        let selected = pdf_text_result_cached_in(&cache, &path_str, &[2, 0, 9]).unwrap();
        assert_eq!(selected.pages, vec![2]);
        assert_eq!(selected.text.trim(), "beta");
        assert!(pdf_text_result_cached_in(&cache, &path_str, &[0, 9]).is_err());
        // [3, 1, 3] and [1, 3] stay the same extraction request, as before #139.
        let normalized = pdf_text_result_cached_in(&cache, &path_str, &[2, 1, 2]).unwrap();
        assert_eq!(normalized.pages, vec![1, 2]);
        assert_eq!(normalized.text, "alpha\nbeta\n");
        // Empty selection means the whole document (same rule as uncached).
        let whole = pdf_text_result_cached_in(&cache, &path_str, &[]).unwrap();
        assert_eq!(whole.pages, vec![1, 2]);
        assert_eq!(whole.text, "alpha\nbeta\n");
        assert!(!whole.text_layer_empty);

        let _ = std::fs::remove_file(&path);
    }
}
