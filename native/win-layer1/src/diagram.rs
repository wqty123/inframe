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
    let mut bgra = pixmap.data().to_vec();
    for px in bgra.chunks_exact_mut(4) {
        px.swap(0, 2);
    }
    Some((
        ImagePayload {
            width: out_w,
            height: out_h,
            bgra: bgra.into(),
        },
        fonts_ready,
    ))
}

/// Small bounded LRU: diagrams repaint at frame rate during anchor tracking, so hits
/// must stay cheap while the cache still evicts least-recently-used documents instead
/// of wiping everything on overflow (issue #102/#105).
struct LruCache<K, V> {
    capacity: usize,
    clock: u64,
    entries: HashMap<K, (u64, V)>,
}

impl<K: Eq + Hash + Clone, V: Clone> LruCache<K, V> {
    fn new(capacity: usize) -> Self {
        Self {
            capacity: capacity.max(1),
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
        if !self.entries.contains_key(&key) && self.entries.len() >= self.capacity {
            if let Some(oldest) = self
                .entries
                .iter()
                .min_by_key(|(_, (stamp, _))| *stamp)
                .map(|(k, _)| k.clone())
            {
                self.entries.remove(&oldest);
            }
        }
        self.entries.insert(key, (self.clock, value));
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.entries.len()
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
}
