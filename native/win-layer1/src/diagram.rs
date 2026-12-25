//! Vector diagram rasterization (issue #70): `svg` format renders through the pure-Rust
//! resvg/tiny-skia pipeline — fully offline, no JS runtime, no WebView2 dependency.
//! Output feeds the existing premultiplied-BGRA image compositing path, so diagrams get
//! the same antialiased GPU presentation as every other overlay surface.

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
        std::thread::spawn(|| {
            let mut db = resvg::usvg::fontdb::Database::new();
            db.load_system_fonts();
            let _ = FONTDB.set(Arc::new(db));
            // Text appears from the next repaint onward — wake the overlay now.
            #[cfg(windows)]
            crate::overlay::request_repaint();
        });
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
/// Returns the payload plus font-database readiness; None when the document fails to
/// parse or the target size is degenerate.
pub fn rasterize_svg(svg: &str, width: u32, height: u32) -> Option<(ImagePayload, bool)> {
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
}
