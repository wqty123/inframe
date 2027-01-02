//! Vector diagram rasterization (issue #70): `svg` format renders through the pure-Rust
//! resvg/tiny-skia pipeline — fully offline, no JS runtime, no WebView2 dependency.
//! Output feeds the existing premultiplied-BGRA image compositing path, so diagrams get
//! the same antialiased GPU presentation as every other overlay surface.
//!
//! Issue #137 proposal 13 P2 adds a Direct2D `ID2D1DeviceContext5` SVG fast path for
//! documents inside Direct2D's static SVG 1.1 subset. A conservative feature precheck
//! (`svg_gpu_blockers`) keeps everything Direct2D would silently ignore — text, filters,
//! masks, markers, images, external references, scripts — on the unchanged resvg CPU
//! rasterizer, and any device/document failure falls back to CPU automatically.

use crate::protocol::ImagePayload;
use std::collections::hash_map::DefaultHasher;
use std::collections::HashMap;
use std::hash::{Hash, Hasher};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};

/// The system font database is scanned once on a background thread — never on the render
/// thread. Scanning `C:\Windows\Fonts` inline costs 250-800ms per SVG cache miss
/// (issue #72): streaming diagram deltas would freeze the whole overlay every frame.
static FONTDB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();
/// Single-flight gate: without this every render during the scan window spawns yet
/// another full disk sweep (10-30 concurrent scans on a streaming diagram, issue #74).
static FONTDB_LOADING: AtomicBool = AtomicBool::new(false);

/// Kick off the one-time background scan. Called eagerly at overlay thread startup so
/// the first user-facing SVG almost always finds the database warm.
pub fn prewarm_fontdb() {
    ensure_fontdb_loading();
}

fn ensure_fontdb_loading() {
    if FONTDB.get().is_none()
        && FONTDB_LOADING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .is_ok()
    {
        let _ = std::thread::Builder::new()
            .name("newtype-fontdb-loader".into())
            .spawn(|| {
                let mut db = resvg::usvg::fontdb::Database::new();
                db.load_system_fonts();
                let _ = FONTDB.set(Arc::new(db));
                // Text appears from the next repaint onward — wake the overlay now.
                #[cfg(windows)]
                crate::overlay::request_repaint();
            })
            .expect("spawn newtype-fontdb-loader worker thread");
    }
}

/// Returns the shared database plus readiness. Callers must NOT cache rasterizations
/// produced before readiness: the fontless first render would otherwise poison the
/// content-keyed cache permanently (issue #74).
fn shared_fontdb() -> (Arc<resvg::usvg::fontdb::Database>, bool) {
    if let Some(db) = FONTDB.get() {
        return (Arc::clone(db), true);
    }
    ensure_fontdb_loading();
    (Arc::new(resvg::usvg::fontdb::Database::new()), false)
}

/// Rasterize an SVG document into premultiplied BGRA pixels scaled to fit (w, h).
/// Routes eligible simple vector documents through the Direct2D SVG fast path and
/// everything else through the resvg CPU rasterizer. Returns the payload plus
/// font-database readiness; None when the document fails to parse or the target size
/// is degenerate.
pub fn rasterize_svg(svg: &str, width: u32, height: u32) -> Option<(ImagePayload, bool)> {
    rasterize_svg_with(svg, width, height, gpu_svg_env_enabled(), gpu_rasterize)
}

/// Which rasterizer handles an SVG document (issue #137 proposal 13 P2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SvgRenderRoute {
    /// Direct2D `ID2D1SvgDocument` (hardware device, WARP software device as backstop).
    GpuSvg,
    /// The existing resvg/tiny-skia CPU rasterizer and its 64MB-budget cache.
    CpuResvg,
}

/// Pure GPU/CPU route decision: the Direct2D SVG path is only used when GPU rendering
/// is available AND the document stays inside Direct2D's supported static SVG 1.1
/// subset. Direct2D silently drops elements it does not know (most notably `<text>`),
/// so a partial document must never take the fast path — it falls back to resvg.
pub(crate) fn choose_svg_route(svg: &str, gpu_available: bool) -> SvgRenderRoute {
    if gpu_available && svg_gpu_blockers(svg).is_empty() {
        SvgRenderRoute::GpuSvg
    } else {
        SvgRenderRoute::CpuResvg
    }
}

/// Explicit kill switch / A-B lever for the Direct2D SVG path. Unset means enabled
/// (with automatic CPU fallback); 0/false/off/no forces the resvg rasterizer.
fn gpu_svg_env_enabled() -> bool {
    gpu_svg_flag_enabled(std::env::var("NEWTYPE_DIAGRAM_GPU").ok().as_deref())
}

fn gpu_svg_flag_enabled(value: Option<&str>) -> bool {
    !matches!(
        value.map(|v| v.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

/// Shared entry point for the GPU/CPU route. `gpu_render` is injected so tests can
/// simulate a failing/unavailable device without touching D3D, and so the production
/// path (device-context SVG) and the fallback path stay one code path.
fn rasterize_svg_with<G>(
    svg: &str,
    width: u32,
    height: u32,
    gpu_available: bool,
    gpu_render: G,
) -> Option<(ImagePayload, bool)>
where
    G: FnOnce(&str, u32, u32) -> Option<ImagePayload>,
{
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    if choose_svg_route(svg, gpu_available) == SvgRenderRoute::GpuSvg {
        if let Some(payload) = gpu_render(svg, width, height) {
            // The D2D path uses DirectWrite's system fonts directly, so its result is
            // never fontless and is safe to put in the content-keyed cache.
            return Some((payload, true));
        }
        // Any device or document failure falls through to the unchanged CPU path.
    }
    rasterize_svg_cpu(svg, width, height)
}

/// CPU rasterization through resvg/tiny-skia — the always-available fallback.
fn rasterize_svg_cpu(svg: &str, width: u32, height: u32) -> Option<(ImagePayload, bool)> {
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    let mut opt = resvg::usvg::Options::default();
    // System fonts are required for any SVG containing text: agents emit labels inside
    // nodes, and without the host font database they silently drop out of the render.
    // The database is shared process-wide (Arc clone ~free); see FONTDB above.
    let (fontdb, fonts_ready) = shared_fontdb();
    opt.fontdb = fontdb;
    let tree = resvg::usvg::Tree::from_str(svg, &opt).ok()?;
    let size = tree.size();
    if size.width() <= 0.0 || size.height() <= 0.0 {
        return None;
    }
    // Fit-preserving scale: the diagram fills the card without distortion.
    let scale = (width as f32 / size.width()).min(height as f32 / size.height());
    let out_w = ((size.width() * scale).ceil() as u32).max(1);
    let out_h = ((size.height() * scale).ceil() as u32).max(1);
    let mut pixmap = resvg::tiny_skia::Pixmap::new(out_w, out_h)?;
    let transform = resvg::tiny_skia::Transform::from_scale(scale, scale);
    resvg::render(&tree, transform, &mut pixmap.as_mut());
    // tiny-skia pixels are premultiplied RGBA; the overlay pipeline wants premultiplied BGRA.
    // `take()` hands back the rasterizer's own allocation so the swap below is in place
    // (issue #137 proposal 13) — no full-image `to_vec()` copy at 4K.
    let bgra = take_bgra_pixels(pixmap);
    Some((
        ImagePayload {
            width: out_w,
            height: out_h,
            bgra: bgra.into(),
        },
        fonts_ready,
    ))
}

/// Convert tiny-skia's premultiplied RGBA pixmap into the overlay's premultiplied BGRA
/// layout. Consumes the pixmap via `Pixmap::take()` and swaps the R/B bytes of every
/// pixel in place, so no temporary full-image copy is allocated.
fn take_bgra_pixels(pixmap: resvg::tiny_skia::Pixmap) -> Vec<u8> {
    let mut bgra = pixmap.take();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    bgra
}

/// Why an SVG document must stay on the resvg CPU rasterizer.
///
/// Direct2D's `ID2D1SvgDocument` implements a static SVG 1.1 subset and ignores
/// anything outside it — `<text>`, markers, masks, filters and patterns disappear
/// silently — and it never resolves external resources. A partial render is worse
/// than a slower complete one, so every such document is routed to CPU.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SvgGpuBlocker {
    Filter,
    ForeignObject,
    Image,
    Text,
    Script,
    Animation,
    StyleSheet,
    Mask,
    Marker,
    Pattern,
    ExternalReference,
    EventHandler,
    DangerousMarkup,
    RelativeLength,
    UnsupportedElement,
}

fn push_blocker(list: &mut Vec<SvgGpuBlocker>, blocker: SvgGpuBlocker) {
    if !list.contains(&blocker) {
        list.push(blocker);
    }
}

/// Elements Direct2D documents as part of its standalone SVG support. Anything not
/// on this allowlist (including future/unknown SVG 2 elements) is a CPU candidate.
fn classify_svg_element(name: &str) -> Option<SvgGpuBlocker> {
    match name {
        "filter" => Some(SvgGpuBlocker::Filter),
        "foreignobject" => Some(SvgGpuBlocker::ForeignObject),
        "image" => Some(SvgGpuBlocker::Image),
        "text" | "tspan" | "textpath" => Some(SvgGpuBlocker::Text),
        "script" => Some(SvgGpuBlocker::Script),
        "style" => Some(SvgGpuBlocker::StyleSheet),
        "mask" => Some(SvgGpuBlocker::Mask),
        "marker" => Some(SvgGpuBlocker::Marker),
        "pattern" => Some(SvgGpuBlocker::Pattern),
        "animate" | "animatetransform" | "animatemotion" | "set" | "discard" => {
            Some(SvgGpuBlocker::Animation)
        }
        // Filter primitives are never meaningful as standalone elements either.
        name if name.starts_with("fe") => Some(SvgGpuBlocker::Filter),
        "svg" | "g" | "defs" | "desc" | "title" | "clippath" | "circle" | "ellipse" | "line"
        | "path" | "polygon" | "polyline" | "rect" | "lineargradient" | "radialgradient"
        | "stop" | "use" => None,
        _ => Some(SvgGpuBlocker::UnsupportedElement),
    }
}

/// Scan one tag body (the text between `<` and `>`) for element/attribute blockers.
/// Deliberately a small forgiving scanner rather than a full XML parser: a false
/// blocker only costs a CPU fallback, a missed blocker would render a broken diagram.
fn scan_svg_tag(inner: &str, blockers: &mut Vec<SvgGpuBlocker>) {
    let inner = inner.strip_prefix('/').unwrap_or(inner);
    let inner = inner.trim_end_matches('/').trim();
    if inner.is_empty() {
        return;
    }
    let (name, attrs) = match inner.find(char::is_whitespace) {
        Some(pos) => (&inner[..pos], &inner[pos..]),
        None => (inner, ""),
    };
    if let Some(blocker) = classify_svg_element(name) {
        push_blocker(blockers, blocker);
    }
    let bytes = attrs.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        while i < bytes.len() && (bytes[i].is_ascii_whitespace() || bytes[i] == b'/') {
            i += 1;
        }
        if i >= bytes.len() {
            break;
        }
        let name_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let attr_name = &attrs[name_start..i];
        if attr_name.is_empty() {
            i += 1;
            continue;
        }
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = "";
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let value_start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = &attrs[value_start..i];
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let value_start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                value = &attrs[value_start..i];
            }
        }
        check_svg_attribute(attr_name, value, blockers);
    }
}

fn check_svg_attribute(name: &str, value: &str, blockers: &mut Vec<SvgGpuBlocker>) {
    // Inline event handlers (onclick, onload, ...) — scripting is never supported.
    if name.len() > 2 && name.starts_with("on") && name.as_bytes()[2].is_ascii_alphabetic() {
        push_blocker(blockers, SvgGpuBlocker::EventHandler);
    }
    match name {
        "filter" => push_blocker(blockers, SvgGpuBlocker::Filter),
        "mask" => push_blocker(blockers, SvgGpuBlocker::Mask),
        "marker" | "marker-start" | "marker-mid" | "marker-end" => {
            push_blocker(blockers, SvgGpuBlocker::Marker)
        }
        "href" | "xlink:href" => {
            // External document/resource references never resolve in Direct2D SVG.
            if !value.trim().starts_with('#') {
                push_blocker(blockers, SvgGpuBlocker::ExternalReference);
            }
        }
        "style" => {
            let lower = value.to_ascii_lowercase();
            if lower.contains("filter") {
                push_blocker(blockers, SvgGpuBlocker::Filter);
            }
            if lower.contains("mask") {
                push_blocker(blockers, SvgGpuBlocker::Mask);
            }
            if lower.contains("marker") {
                push_blocker(blockers, SvgGpuBlocker::Marker);
            }
        }
        _ => {}
    }
    check_svg_value(value, blockers);
}

fn check_svg_value(value: &str, blockers: &mut Vec<SvgGpuBlocker>) {
    // url(...) may only reference an in-document fragment; remote/CSS imports are out.
    let mut rest = value;
    while let Some(pos) = rest.find("url(") {
        let after = &rest[pos + 4..];
        let trimmed = after.trim_start_matches([' ', '\t', '\n', '\r']);
        let trimmed = trimmed
            .strip_prefix('"')
            .or_else(|| trimmed.strip_prefix('\''))
            .unwrap_or(trimmed);
        if !trimmed.starts_with('#') {
            push_blocker(blockers, SvgGpuBlocker::ExternalReference);
        }
        rest = after;
    }
    let lower = value.to_ascii_lowercase();
    if lower.contains("@import") || lower.contains("javascript:") || lower.contains("data:") {
        push_blocker(blockers, SvgGpuBlocker::ExternalReference);
    }
    // Direct2D only supports user-space and percentage lengths; relative units such
    // as em/ex/rem would be parsed differently (or ignored), so route them to CPU.
    if has_relative_length_unit(&lower) {
        push_blocker(blockers, SvgGpuBlocker::RelativeLength);
    }
}

fn has_relative_length_unit(lower_value: &str) -> bool {
    const SUFFIXES: [&str; 8] = ["rem", "em", "ex", "ch", "vw", "vh", "vmin", "vmax"];
    let value = lower_value.trim();
    SUFFIXES.iter().any(|suffix| {
        value.len() > suffix.len()
            && value.ends_with(suffix)
            && value[..value.len() - suffix.len()]
                .trim()
                .parse::<f32>()
                .is_ok()
    })
}

/// Conservative, allocation-light feature precheck for the Direct2D SVG path
/// (issue #137 proposal 13 P2).
///
/// Returns the deduplicated reasons this document is not safe for `ID2D1SvgDocument`.
/// An empty list means the document uses only static SVG 1.1 elements that Direct2D
/// renders faithfully. The scanner covers comments, CDATA, declarations and quoted
/// attribute values; it lowercases a copy of the document since XML names are what
/// we classify (text content is irrelevant to the decision).
pub(crate) fn svg_gpu_blockers(svg: &str) -> Vec<SvgGpuBlocker> {
    let mut blockers: Vec<SvgGpuBlocker> = Vec::new();
    let lower = svg.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        let Some(offset) = lower[i..].find('<') else {
            break;
        };
        let start = i + offset;
        let rest = &lower[start..];
        if rest.starts_with("<!--") {
            match rest.find("-->") {
                Some(end) => {
                    i = start + end + 3;
                    continue;
                }
                None => break,
            }
        }
        if rest.starts_with("<![cdata[") {
            match rest.find("]]>") {
                Some(end) => {
                    i = start + end + 3;
                    continue;
                }
                None => break,
            }
        }
        if rest.starts_with("<!") {
            // DOCTYPE / ENTITY / other declarations: entity expansion and DTD
            // external subsets are both a correctness and a security hazard.
            push_blocker(&mut blockers, SvgGpuBlocker::DangerousMarkup);
            i = match rest.find('>') {
                Some(end) => start + end + 1,
                None => break,
            };
            continue;
        }
        if rest.starts_with("<?") {
            // The XML declaration (<?xml ... ?>) is common and harmless; any other
            // processing instruction (e.g. <?xml-stylesheet ...?>) is not part of the
            // supported subset and would pull in external resources.
            let xml_declaration = rest.starts_with("<?xml")
                && rest
                    .as_bytes()
                    .get(5)
                    .is_some_and(|b| b.is_ascii_whitespace() || *b == b'?');
            if !xml_declaration {
                push_blocker(&mut blockers, SvgGpuBlocker::DangerousMarkup);
            }
            i = match rest.find("?>") {
                Some(end) => start + end + 2,
                None => break,
            };
            continue;
        }
        // Start/end tag: find its closing '>' outside quoted attribute values.
        let mut j = 1usize;
        let mut quote = 0u8;
        while j < rest.len() {
            let c = rest.as_bytes()[j];
            if quote != 0 {
                if c == quote {
                    quote = 0;
                }
            } else if c == b'"' || c == b'\'' {
                quote = c;
            } else if c == b'>' {
                break;
            }
            j += 1;
        }
        if j >= rest.len() {
            break;
        }
        scan_svg_tag(&rest[1..j], &mut blockers);
        i = start + j + 1;
    }
    blockers
}

/// Total byte budget for cached raster payloads (issue #137 proposal 13). The item cap
/// alone still allowed 24 distinct full-size 4K SVGs (~1.5GB of BGRA pixels) to accumulate;
/// 64MB holds four 4K rasters or many small diagrams while bounding worst-case memory.
const CACHE_BYTE_BUDGET: usize = 64 * 1024 * 1024;

/// Per-entry byte cost for the aggregate cache budget. Only the pixel buffer counts: the
/// `ImagePayload` handle itself is a few dozen bytes next to a multi-megabyte raster.
trait CacheCost {
    fn cache_bytes(&self) -> usize;
}

impl CacheCost for u32 {
    fn cache_bytes(&self) -> usize {
        std::mem::size_of::<u32>()
    }
}

impl CacheCost for ImagePayload {
    fn cache_bytes(&self) -> usize {
        self.bgra.len()
    }
}

/// Small bounded LRU: diagrams repaint at frame rate during anchor tracking, so hits
/// must stay cheap while the cache still evicts least-recently-used documents instead
/// of wiping everything on overflow (issue #102/#105). Eviction is bounded by BOTH the
/// entry count and the aggregate pixel-byte budget (issue #137 proposal 13).
struct LruCache<K, V> {
    capacity: usize,
    max_bytes: usize,
    total_bytes: usize,
    clock: u64,
    entries: HashMap<K, (u64, V, usize)>,
}

impl<K: Eq + Hash + Clone, V: Clone + CacheCost> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self::with_byte_budget(capacity, CACHE_BYTE_BUDGET)
    }

    fn with_byte_budget(capacity: usize, max_bytes: usize) -> Self {
        Self {
            capacity: capacity.max(1),
            max_bytes,
            total_bytes: 0,
            clock: 0,
            entries: HashMap::new(),
        }
    }

    fn get(&mut self, key: &K) -> Option<V> {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let entry = self.entries.get_mut(key)?;
        entry.0 = clock;
        Some(entry.1.clone())
    }

    fn insert(&mut self, key: K, value: V) {
        self.clock = self.clock.wrapping_add(1);
        let clock = self.clock;
        let bytes = value.cache_bytes();
        // Replacing an existing key returns its old bytes to the budget first.
        if let Some((_, _, old_bytes)) = self.entries.remove(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old_bytes);
        }
        // A value bigger than the whole budget can never be cached without breaking
        // the invariant, so skip it rather than evicting every other entry first.
        if bytes > self.max_bytes {
            return;
        }
        // Evict least-recently-used entries until BOTH the item cap and the byte budget
        // can admit the new entry.
        while !self.entries.is_empty()
            && (self.entries.len() >= self.capacity
                || self.total_bytes.saturating_add(bytes) > self.max_bytes)
        {
            let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stamp, _, _))| *stamp)
                .map(|(k, _)| k.clone())
            else {
                break;
            };
            if let Some((_, _, evicted_bytes)) = self.entries.remove(&oldest) {
                self.total_bytes = self.total_bytes.saturating_sub(evicted_bytes);
            }
        }
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        self.entries.insert(key, (clock, value, bytes));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
    }

    #[cfg(test)]
    fn total_bytes(&self) -> usize {
        self.total_bytes
    }
}

const CACHE_CAPACITY: usize = 24;

fn svg_cache_key(svg: &str) -> u64 {
    let mut hasher = DefaultHasher::new();
    svg.hash(&mut hasher);
    hasher.finish()
}

/// Content-addressed raster cache: diagrams repaint at frame rate during anchor tracking,
/// and re-parsing/re-rasterizing the same SVG every frame would burn the CPU budget the
/// dirty-rect pipeline just saved. Keyed by content hash + output size.
///
/// Rasterization runs OUTSIDE the cache lock (issue #102/#105): a slow first render of a
/// large/untrusted SVG must never stall the overlay or other anchors' cache lookups.
pub fn rasterize_svg_cached(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    static CACHE: OnceLock<Mutex<LruCache<(u64, u32, u32), ImagePayload>>> = OnceLock::new();
    let key = (svg_cache_key(svg), width, height);
    let cache = CACHE.get_or_init(|| Mutex::new(LruCache::new(CACHE_CAPACITY)));
    if let Ok(mut guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Some(hit);
        }
    }
    let (rendered, fonts_ready) = rasterize_svg(svg, width, height)?;
    // Never cache a fontless render: the poisoned first frame would otherwise be
    // served forever even after the font database warms up (issue #74).
    if fonts_ready {
        if let Ok(mut guard) = cache.lock() {
            guard.insert(key, rendered.clone());
        }
    }
    Some(rendered)
}

/// Fit-preserving output geometry shared by both rasterizers: intrinsic viewport size
/// from usvg plus the scaled pixel dimensions the CPU path always produced.
#[cfg(windows)]
fn gpu_svg_geometry(svg: &str, width: u32, height: u32) -> Option<(f32, f32, f32, u32, u32)> {
    // No system font database here: GPU-eligible documents never contain text (the
    // precheck blocks it), so this geometry probe stays cheap.
    let tree = resvg::usvg::Tree::from_str(svg, &resvg::usvg::Options::default()).ok()?;
    let size = tree.size();
    let (viewport_w, viewport_h) = (size.width(), size.height());
    if viewport_w <= 0.0 || viewport_h <= 0.0 {
        return None;
    }
    let scale = (width as f32 / viewport_w).min(height as f32 / viewport_h);
    Some((
        viewport_w,
        viewport_h,
        scale,
        ((viewport_w * scale).ceil() as u32).max(1),
        ((viewport_h * scale).ceil() as u32).max(1),
    ))
}

#[cfg(windows)]
fn gpu_rasterize(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    let (viewport_w, viewport_h, scale, out_w, out_h) = gpu_svg_geometry(svg, width, height)?;
    gpu_svg::rasterize(svg, out_w, out_h, viewport_w, viewport_h, scale)
}

#[cfg(not(windows))]
fn gpu_rasterize(_svg: &str, _width: u32, _height: u32) -> Option<ImagePayload> {
    None
}

/// Direct2D `ID2D1DeviceContext5` SVG fast path (issue #137 proposal 13 P2).
///
/// Owns a lazily-created D3D11 + D2D device on the calling (overlay render) thread —
/// thread-local, because Direct2D factories are single-threaded here and the overlay
/// thread is the only raster caller. A hardware D3D11 device is tried first, then WARP
/// (same policy as the DComp pipeline), and the device-context query for
/// `ID2D1DeviceContext5` is what decides availability: on OS builds without it the
/// cast fails, the state becomes `Unavailable`, and every render uses resvg unchanged.
///
/// Each successful render produces the same premultiplied-BGRA `ImagePayload` as the
/// CPU path (the D2D target bitmap is mapped and read back), so caching, layout and
/// compositing code are completely untouched.
#[cfg(windows)]
mod gpu_svg {
    use super::ImagePayload;
    use std::cell::RefCell;
    use windows::core::Interface;
    use windows::Win32::Foundation::HMODULE;
    use windows::Win32::Graphics::Direct2D::Common::{
        D2D1_ALPHA_MODE_PREMULTIPLIED, D2D1_COLOR_F, D2D1_PIXEL_FORMAT, D2D_SIZE_F, D2D_SIZE_U,
    };
    use windows::Win32::Graphics::Direct2D::{
        D2D1CreateFactory, ID2D1Bitmap1, ID2D1Device, ID2D1DeviceContext5, ID2D1Factory1,
        ID2D1SvgDocument, D2D1_BITMAP_OPTIONS_CANNOT_DRAW, D2D1_BITMAP_OPTIONS_CPU_READ,
        D2D1_BITMAP_OPTIONS_TARGET, D2D1_BITMAP_PROPERTIES1,
        D2D1_DEVICE_CONTEXT_OPTIONS_NONE, D2D1_FACTORY_TYPE_SINGLE_THREADED, D2D1_MAP_OPTIONS_READ,
    };
    use windows::Win32::Graphics::Direct3D::{D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP};
    use windows::Win32::Graphics::Direct3D11::{
        D3D11CreateDevice, ID3D11Device, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_SDK_VERSION,
    };
    use windows::Win32::Graphics::Dxgi::Common::DXGI_FORMAT_B8G8R8A8_UNORM;
    use windows::Win32::Graphics::Dxgi::IDXGIDevice;
    use windows::Win32::UI::Shell::SHCreateMemStream;
    use windows_numerics::Matrix3x2;

    struct GpuSvgContext {
        context: ID2D1DeviceContext5,
        // Keep the producing device/factory/D3D device alive as long as the context.
        _device: ID2D1Device,
        _factory: ID2D1Factory1,
        _d3d: ID3D11Device,
    }

    enum GpuState {
        Uninit,
        Unavailable,
        Ready(Box<GpuSvgContext>),
    }

    thread_local! {
        static GPU_CONTEXT: RefCell<GpuState> = const { RefCell::new(GpuState::Uninit) };
    }

    /// Try the Direct2D SVG path. Returns None on any device/document error; the caller
    /// then falls back to the resvg CPU rasterizer.
    pub(super) fn rasterize(
        svg: &str,
        out_w: u32,
        out_h: u32,
        viewport_w: f32,
        viewport_h: f32,
        scale: f32,
    ) -> Option<ImagePayload> {
        GPU_CONTEXT.with(|cell| {
            let mut state = cell.borrow_mut();
            if matches!(&*state, GpuState::Unavailable) {
                return None;
            }
            if matches!(&*state, GpuState::Uninit) {
                match GpuSvgContext::new() {
                    Some(context) => {
                        tracing::info!(
                            "diagram: Direct2D SVG fast path active (ID2D1DeviceContext5)"
                        );
                        *state = GpuState::Ready(Box::new(context));
                    }
                    None => {
                        tracing::debug!(
                            "diagram: ID2D1DeviceContext5 SVG path unavailable; using resvg CPU rasterizer"
                        );
                        *state = GpuState::Unavailable;
                        return None;
                    }
                }
            }
            match &*state {
                GpuState::Ready(context) => {
                    context.rasterize(svg, out_w, out_h, viewport_w, viewport_h, scale)
                }
                _ => None,
            }
        })
    }

    impl GpuSvgContext {
        fn new() -> Option<Self> {
            unsafe {
                let d3d = create_d3d_device()?;
                let dxgi: IDXGIDevice = d3d.cast().ok()?;
                let factory: ID2D1Factory1 =
                    D2D1CreateFactory(D2D1_FACTORY_TYPE_SINGLE_THREADED, None).ok()?;
                let device: ID2D1Device = factory.CreateDevice(&dxgi).ok()?;
                // CreateDeviceContext hands back the base interface; the cast only
                // succeeds when the OS actually exposes ID2D1DeviceContext5 (Win10 1703+).
                let base = device
                    .CreateDeviceContext(D2D1_DEVICE_CONTEXT_OPTIONS_NONE)
                    .ok()?;
                let context: ID2D1DeviceContext5 = base.cast().ok()?;
                // D2D works in DIPs: pin the context to 96 DPI so one DIP is exactly
                // one pixel and the fit-preserving scale matches the CPU path on any
                // display scaling (125%, 150%, ...).
                context.SetDpi(96.0, 96.0);
                Some(Self {
                    context,
                    _device: device,
                    _factory: factory,
                    _d3d: d3d,
                })
            }
        }

        fn rasterize(
            &self,
            svg: &str,
            out_w: u32,
            out_h: u32,
            viewport_w: f32,
            viewport_h: f32,
            scale: f32,
        ) -> Option<ImagePayload> {
            unsafe {
                let stream = SHCreateMemStream(Some(svg.as_bytes()))?;
                let document: ID2D1SvgDocument = self
                    .context
                    .CreateSvgDocument(
                        &stream,
                        D2D_SIZE_F {
                            width: viewport_w,
                            height: viewport_h,
                        },
                    )
                    .ok()?;
                let props = D2D1_BITMAP_PROPERTIES1 {
                    pixelFormat: D2D1_PIXEL_FORMAT {
                        format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                    },
                    dpiX: 96.0,
                    dpiY: 96.0,
                    bitmapOptions: D2D1_BITMAP_OPTIONS_TARGET,
                    colorContext: core::mem::ManuallyDrop::new(None),
                };
                let bitmap: ID2D1Bitmap1 = self
                    .context
                    .CreateBitmap(
                        D2D_SIZE_U {
                            width: out_w,
                            height: out_h,
                        },
                        None,
                        0,
                        &props,
                    )
                    .ok()?;

                // One self-contained batch: clear to transparent, scale the viewport to
                // the fit-preserving output size, draw the SVG document, end, detach.
                self.context.SetTarget(&bitmap);
                self.context.SetTransform(&Matrix3x2::scale(scale, scale));
                self.context.BeginDraw();
                self.context.Clear(Some(&D2D1_COLOR_F {
                    r: 0.0,
                    g: 0.0,
                    b: 0.0,
                    a: 0.0,
                }));
                self.context.DrawSvgDocument(&document);
                let end = self.context.EndDraw(None, None);
                // Detach regardless: a failed batch must not leave the target bound.
                self.context.SetTarget(None);
                let _ = self.context.SetTransform(&Matrix3x2::identity());
                end.ok()?;

                // A D2D TARGET bitmap cannot be mapped directly (Map returns
                // E_INVALIDARG). Copy the rendered target into a CPU_READ/CANNOT_DRAW
                // staging bitmap (the D2D 1.1 readback path) and map that instead.
                let readback_props = D2D1_BITMAP_PROPERTIES1 {
                    pixelFormat: D2D1_PIXEL_FORMAT {
                        format: DXGI_FORMAT_B8G8R8A8_UNORM,
                        alphaMode: D2D1_ALPHA_MODE_PREMULTIPLIED,
                    },
                    dpiX: 96.0,
                    dpiY: 96.0,
                    bitmapOptions: D2D1_BITMAP_OPTIONS_CPU_READ
                        | D2D1_BITMAP_OPTIONS_CANNOT_DRAW,
                    colorContext: core::mem::ManuallyDrop::new(None),
                };
                let readback: ID2D1Bitmap1 = self
                    .context
                    .CreateBitmap(
                        D2D_SIZE_U {
                            width: out_w,
                            height: out_h,
                        },
                        None,
                        0,
                        &readback_props,
                    )
                    .ok()?;
                readback.CopyFromBitmap(None, &bitmap, None).ok()?;

                // D2D renders premultiplied BGRA8; map, copy rows (pitch may include
                // padding), and hand back the same layout the resvg path produces.
                let mapped = readback.Map(D2D1_MAP_OPTIONS_READ).ok()?;
                let row_len = out_w as usize * 4;
                let mut bgra = Vec::with_capacity(row_len * out_h as usize);
                for row in 0..out_h as usize {
                    let src =
                        std::slice::from_raw_parts(mapped.bits.add(row * mapped.pitch as usize), row_len);
                    bgra.extend_from_slice(src);
                }
                let _ = readback.Unmap();
                Some(ImagePayload {
                    width: out_w,
                    height: out_h,
                    bgra: bgra.into(),
                })
            }
        }
    }

    unsafe fn create_d3d_device() -> Option<ID3D11Device> {
        // Hardware first, then WARP (the built-in software rasterizer that D2D can
        // still drive): the same fallback ladder as the DComp pipeline.
        for driver in [D3D_DRIVER_TYPE_HARDWARE, D3D_DRIVER_TYPE_WARP] {
            let mut d3d: Option<ID3D11Device> = None;
            let created = D3D11CreateDevice(
                None,
                driver,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut d3d),
                None,
                None,
            )
            .is_ok();
            if created && d3d.is_some() {
                return d3d;
            }
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lru_evicts_least_recently_used_not_oldest_inserted() {
        let mut cache: LruCache<u32, u32> = LruCache::new(2);
        cache.insert(1, 10);
        cache.insert(2, 20);
        // Touch 1 so 2 becomes the least-recently-used entry.
        assert_eq!(cache.get(&1), Some(10));
        cache.insert(3, 30);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&1), Some(10));
        assert_eq!(cache.get(&2), None);
        assert_eq!(cache.get(&3), Some(30));
    }

    #[test]
    fn lru_reinsert_same_key_updates_without_evicting() {
        let mut cache: LruCache<u32, u32> = LruCache::new(2);
        cache.insert(1, 10);
        cache.insert(2, 20);
        cache.insert(1, 11);
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.get(&1), Some(11));
        assert_eq!(cache.get(&2), Some(20));
    }

    #[test]
    fn svg_cache_key_is_content_sensitive_and_stable() {
        assert_eq!(svg_cache_key("<svg/>"), svg_cache_key("<svg/>"));
        assert_ne!(svg_cache_key("<svg/>"), svg_cache_key("<svg> </svg>"));
    }

    /// Synthetic cache value with a caller-chosen footprint, so byte-budget tests can use
    /// small numbers without allocating real megapixel buffers.
    #[derive(Clone)]
    struct Bytes(usize);

    impl CacheCost for Bytes {
        fn cache_bytes(&self) -> usize {
            self.0
        }
    }

    #[test]
    fn byte_budget_evicts_least_recently_used_when_total_exceeds_limit() {
        // Capacity 24 is deliberately loose: only the aggregate byte budget binds here.
        let mut cache: LruCache<u32, Bytes> = LruCache::with_byte_budget(24, 10);
        cache.insert(1, Bytes(6));
        cache.insert(2, Bytes(4));
        assert_eq!(cache.total_bytes(), 10);
        // Touch 1 so 2 becomes the least-recently-used entry.
        assert!(cache.get(&1).is_some());
        cache.insert(3, Bytes(4));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 10);
        assert!(cache.get(&2).is_none());
        assert!(cache.get(&1).is_some());
        assert!(cache.get(&3).is_some());
    }

    #[test]
    fn byte_budget_counts_replacements_and_skips_oversized_entries() {
        let mut cache: LruCache<u32, Bytes> = LruCache::with_byte_budget(4, 10);
        cache.insert(1, Bytes(4));
        cache.insert(2, Bytes(4));
        // Replacing a key must return its old bytes before charging the new size.
        cache.insert(1, Bytes(6));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 10);
        // A single value larger than the whole budget is skipped, not cached forever.
        cache.insert(3, Bytes(11));
        assert_eq!(cache.len(), 2);
        assert_eq!(cache.total_bytes(), 10);
        assert!(cache.get(&1).is_some());
        assert!(cache.get(&2).is_some());
        assert!(cache.get(&3).is_none());
    }

    #[test]
    fn twenty_five_high_res_diagrams_stay_within_the_64mb_byte_budget() {
        // 25 distinct 1024x1024 BGRA diagrams = 100MB total; the 64MB budget holds 16.
        const SIDE: u32 = 1024;
        const ENTRY_BYTES: usize = (SIDE as usize) * (SIDE as usize) * 4; // 4MB
        assert_eq!(CACHE_BYTE_BUDGET, 64 * 1024 * 1024);
        assert_eq!(CACHE_CAPACITY, 24);
        let mut cache: LruCache<u32, ImagePayload> = LruCache::new(CACHE_CAPACITY);
        let mut peak_resident_bytes = 0usize;
        for i in 0..25u32 {
            let payload = ImagePayload {
                width: SIDE,
                height: SIDE,
                bgra: vec![i as u8; ENTRY_BYTES].into(),
            };
            cache.insert(i, payload);
            assert!(cache.total_bytes() <= CACHE_BYTE_BUDGET);
            peak_resident_bytes = peak_resident_bytes.max(cache.total_bytes());
        }
        // The item cap (24) would allow 25 x 4MB in; the byte budget is what bounds it.
        assert_eq!(cache.len(), 16);
        assert_eq!(cache.total_bytes(), CACHE_BYTE_BUDGET);
        assert!(peak_resident_bytes <= CACHE_BYTE_BUDGET);
        // Byte-budget eviction is LRU: the newest 16 remain, the oldest 9 are gone.
        for i in 0..9 {
            assert!(cache.get(&i).is_none(), "entry {i} should have been evicted");
        }
        for i in 9..25 {
            assert!(cache.get(&i).is_some(), "entry {i} should still be cached");
        }
    }

    #[test]
    fn pixmap_take_swaps_red_and_blue_in_place() {
        let mut pixmap = resvg::tiny_skia::Pixmap::new(2, 1).unwrap();
        // Premultiplied RGBA: opaque orange, then a 50%-alpha bluish pixel.
        pixmap
            .data_mut()
            .copy_from_slice(&[200, 100, 50, 255, 10, 20, 30, 128]);
        let pixmap_ptr = pixmap.data().as_ptr() as usize;
        let bgra = take_bgra_pixels(pixmap);
        // The swap ran in the rasterizer's own buffer: `take()` moved the Vec, no copy.
        assert_eq!(bgra.as_ptr() as usize, pixmap_ptr);
        assert_eq!(bgra, vec![50, 100, 200, 255, 30, 20, 10, 128]);
    }

    // ---- issue #137 proposal 13 P2: Direct2D SVG fast path + feature precheck ----

    const SIMPLE_VECTOR_SVG: &str = r##"<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 120 60">
        <defs>
            <linearGradient id="g" x1="0" y1="0" x2="1" y2="0">
                <stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/>
            </linearGradient>
            <clipPath id="c"><rect width="120" height="60"/></clipPath>
            <rect id="box" width="10" height="10"/>
        </defs>
        <g clip-path="url(#c)" fill="url(#g)">
            <rect x="1" y="1" width="118" height="58" rx="4"/>
            <path d="M10 10L110 50" stroke="#333" stroke-width="2" fill="none"/>
            <circle cx="30" cy="30" r="8"/><ellipse cx="60" cy="30" rx="8" ry="4"/>
            <line x1="0" y1="0" x2="5" y2="5"/><polygon points="0,0 10,0 5,10"/>
            <polyline points="0,0 10,0"/><use xlink:href="#box" x="3"/>
        </g>
    </svg>"##;

    #[test]
    fn gpu_precheck_allows_static_svg11_vector_subset() {
        assert_eq!(svg_gpu_blockers(SIMPLE_VECTOR_SVG), Vec::new());
        assert_eq!(choose_svg_route(SIMPLE_VECTOR_SVG, true), SvgRenderRoute::GpuSvg);
        // Comments, CDATA and the XML declaration are not elements/attributes.
        let commented = "<?xml version=\"1.0\"?><!-- <filter/> <text>x</text> --><svg><rect/><![CDATA[<image/>]]></svg>";
        assert_eq!(svg_gpu_blockers(commented), Vec::new());
    }

    #[test]
    fn gpu_precheck_classifies_unsupported_and_dangerous_features() {
        let cases: [(&str, SvgGpuBlocker); 14] = [
            (r##"<svg><filter id="f"><feGaussianBlur stdDeviation="2"/></filter></svg>"##, SvgGpuBlocker::Filter),
            (r##"<svg><foreignObject width="10" height="10"><div/></foreignObject></svg>"##, SvgGpuBlocker::ForeignObject),
            (r##"<svg><image href="data:image/png;base64,AAAA" width="1" height="1"/></svg>"##, SvgGpuBlocker::Image),
            (r##"<svg><text x="1" y="1">label</text><tspan>a</tspan></svg>"##, SvgGpuBlocker::Text),
            (r##"<svg><script>alert(1)</script></svg>"##, SvgGpuBlocker::Script),
            (r##"<svg><path d="M0 0"><animate attributeName="d" to="M1 1"/></path></svg>"##, SvgGpuBlocker::Animation),
            (r##"<svg><style>.a { fill: red; }</style></svg>"##, SvgGpuBlocker::StyleSheet),
            (r##"<svg><defs><mask id="m"/></defs><rect mask="url(#m)"/></svg>"##, SvgGpuBlocker::Mask),
            (r##"<svg><defs><marker id="m"/></defs><path marker-end="url(#m)" d="M0 0L5 5"/></svg>"##, SvgGpuBlocker::Marker),
            (r##"<svg><defs><pattern id="p"/></defs><rect fill="url(#p)"/></svg>"##, SvgGpuBlocker::Pattern),
            (r##"<svg><rect onclick="alert(1)" width="1" height="1"/></svg>"##, SvgGpuBlocker::EventHandler),
            (r##"<svg><symbol id="s"/></svg>"##, SvgGpuBlocker::UnsupportedElement),
            (r##"<svg><rect width="10em" height="5"/></svg>"##, SvgGpuBlocker::RelativeLength),
            (r##"<svg><rect style="fill:url(#ok); filter:blur(2px)"/></svg>"##, SvgGpuBlocker::Filter),
        ];
        for (svg, expected) in cases {
            let blockers = svg_gpu_blockers(svg);
            assert!(blockers.contains(&expected), "expected {expected:?} for {svg}, got {blockers:?}");
            assert_eq!(choose_svg_route(svg, true), SvgRenderRoute::CpuResvg, "blocked doc must be CPU: {svg}");
        }
        // Filter primitives used as standalone elements are classified as Filter too.
        assert!(svg_gpu_blockers(r##"<svg><feGaussianBlur/></svg>"##).contains(&SvgGpuBlocker::Filter));
    }

    #[test]
    fn gpu_precheck_blocks_external_references_and_markup_declarations() {
        let external = [
            r##"<svg><use xlink:href="https://example.com/a.svg#x"/></svg>"##,
            r##"<svg><use href="other.svg#x"/></svg>"##,
            r##"<svg><rect fill="url(http://example.com/a.svg#g)"/></svg>"##,
            r##"<svg><rect style="fill:url(https://example.com/x)"/></svg>"##,
            "<!DOCTYPE svg [<!ENTITY xxe SYSTEM 'file:///c:/x'>]><svg/>",
            r##"<?xml-stylesheet href="https://example.com/a.css"?><svg/>"##,
        ];
        for svg in external {
            let blockers = svg_gpu_blockers(svg);
            assert!(blockers.contains(&SvgGpuBlocker::ExternalReference)
                || blockers.contains(&SvgGpuBlocker::DangerousMarkup),
                "expected external/markup blocker for {svg}, got {blockers:?}");
            assert_eq!(choose_svg_route(svg, true), SvgRenderRoute::CpuResvg);
        }
        // Local fragment references stay eligible.
        let local = r##"<svg><use href="#a"/><rect fill="url('#g')"/></svg>"##;
        assert_eq!(svg_gpu_blockers(local), Vec::new());
    }

    #[test]
    fn route_choice_falls_back_to_cpu_when_gpu_is_unavailable() {
        let simple = r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>"##;
        let complex = r##"<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><text x="1" y="1">hi</text></svg>"##;
        assert_eq!(choose_svg_route(simple, true), SvgRenderRoute::GpuSvg);
        // No ID2D1DeviceContext5 (or env kill switch): same document must use CPU.
        assert_eq!(choose_svg_route(simple, false), SvgRenderRoute::CpuResvg);
        assert_eq!(choose_svg_route(complex, true), SvgRenderRoute::CpuResvg);
        assert_eq!(choose_svg_route(complex, false), SvgRenderRoute::CpuResvg);
    }

    #[test]
    fn gpu_env_switch_defaults_on_and_accepts_explicit_disable() {
        assert!(gpu_svg_flag_enabled(None));
        assert!(gpu_svg_flag_enabled(Some("")));
        assert!(gpu_svg_flag_enabled(Some("1")));
        assert!(!gpu_svg_flag_enabled(Some("0")));
        assert!(!gpu_svg_flag_enabled(Some(" FALSE ")));
        assert!(!gpu_svg_flag_enabled(Some("off")));
        assert!(!gpu_svg_flag_enabled(Some("no")));
    }

    #[test]
    fn gpu_render_failure_falls_back_to_the_same_cpu_rasterizer() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>"##;
        let baseline = rasterize_svg_cpu(svg, 100, 100).expect("cpu baseline");
        // Layout is unchanged from the pre-existing fit-preserving math (20x10 -> 100x50).
        assert_eq!((baseline.0.width, baseline.0.height), (100, 50));

        // An eligible document whose GPU render returns None lands on the exact same CPU bytes.
        let (fallback, fonts_ready) =
            rasterize_svg_with(svg, 100, 100, true, |_, _, _| None).expect("cpu fallback");
        assert_eq!(fallback, baseline.0);
        assert_eq!(fonts_ready, baseline.1);

        // When the route is CPU the GPU renderer must not even be attempted.
        let mut attempted = false;
        let (disabled, _) = rasterize_svg_with(svg, 100, 100, false, |_, _, _| -> Option<ImagePayload> {
            attempted = true;
            None
        })
        .expect("cpu route");
        assert!(!attempted);
        assert_eq!(disabled, baseline.0);
    }

    #[test]
    fn gpu_route_success_skips_cpu_and_is_cacheable() {
        let fake = ImagePayload {
            width: 2,
            height: 2,
            bgra: vec![1u8, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16].into(),
        };
        let (payload, fonts_ready) =
            rasterize_svg_with(SIMPLE_VECTOR_SVG, 2, 2, true, |_, _, _| Some(fake.clone()))
                .expect("gpu payload");
        assert_eq!(payload, fake);
        // Direct2D uses system DirectWrite fonts, so the result is never fontless and
        // is safe for the content-addressed cache.
        assert!(fonts_ready);
        // Eligible SVGs that render on the GPU must not fall through to a CPU-sized result.
        assert_eq!((payload.width, payload.height), (2, 2));
    }

    /// Smoke test for the real D2D device path. If this machine has no D3D11 device or
    /// no ID2D1DeviceContext5 the call returns None by design, which is also a pass:
    /// the fallback contract is covered deterministically by the test above.
    #[cfg(windows)]
    #[test]
    fn direct2d_svg_path_renders_simple_rect_or_reports_unavailable() {
        let svg = r##"<svg xmlns="http://www.w3.org/2000/svg" width="20" height="10"><rect width="20" height="10" fill="#ff0000"/></svg>"##;
        assert_eq!(svg_gpu_blockers(svg), Vec::new());
        if let Some(payload) = gpu_rasterize(svg, 40, 40) {
            assert_eq!((payload.width, payload.height), (40, 20));
            assert_eq!(payload.bgra.len(), 40 * 20 * 4);
            let center = ((10 * 40 + 20) * 4) as usize;
            assert_eq!(payload.bgra[center + 3], 255, "center pixel must be opaque");
            assert_eq!(&payload.bgra[center..center + 3], &[0, 0, 255], "BGRA red");
        }
    }
}
