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

/// Extracts the local filesystem path from a document URI when it is one.
/// Returns None for URLs and non-PDF documents.
pub fn local_pdf_path(uri: &str) -> Option<String> {
    let trimmed = uri.trim();
    if trimmed.starts_with("file:///") || trimmed.starts_with("file://") {
        let mut rest = trimmed.trim_start_matches("file://").trim_start_matches('/').to_string();
        // strip fragment/query — identity layer keeps `#page=N` out already, be safe
        if let Some(idx) = rest.find(['#', '?']) {
            rest.truncate(idx);
        }
        let decoded = percent_decode(&rest);
        return decoded.to_lowercase().ends_with(".pdf").then_some(decoded);
    }
    let nofrag = match trimmed.find(['#', '?']) {
        Some(idx) => &trimmed[..idx],
        None => trimmed,
    };
    if nofrag.to_lowercase().ends_with(".pdf") && (nofrag.contains('\\') || nofrag.contains(":/")) {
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

/// Memoized PDF extraction (issue #94): lopdf parsing is synchronous and heavy
/// (up to 200 pages), and the IPC handler that calls it is on the single control
/// loop. Companions re-read the same document constantly while painting, so cache
/// per (path, mtime+len fingerprint, pages key) — repeat reads become ~0ms and
/// only the first extraction per document version ever blocks.
pub fn pdf_text_result_cached(path: &str, pages: &[u32]) -> Result<DocumentTextResult, String> {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<std::collections::HashMap<String, DocumentTextResult>>> = OnceLock::new();
    let fingerprint = match std::fs::metadata(path) {
        Ok(meta) => {
            let mtime = meta
                .modified()
                .ok()
                .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
                .map(|d| d.as_millis())
                .unwrap_or(0);
            format!("{path}|{}|{mtime}|{pages:?}", meta.len())
        }
        Err(err) => return Err(format!("pdf stat failed: {err}")),
    };
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(hit) = guard.get(&fingerprint) {
            return Ok(hit.clone());
        }
    }
    let result = pdf_text_result(path, pages)?;
    if let Ok(mut guard) = cache.lock() {
        // Bound memory: 8 cached documents is plenty for companion workloads and
        // keeps multi-MB text layers from accumulating forever.
        if guard.len() >= 8 {
            let first_key = guard.keys().next().cloned();
            if let Some(key) = first_key {
                guard.remove(&key);
            }
        }
        guard.insert(fingerprint, result.clone());
    }
    Ok(result)
}
