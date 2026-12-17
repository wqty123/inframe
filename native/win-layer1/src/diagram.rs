//! Vector diagram rasterization (issue #70): `svg` format renders through the pure-Rust
//! resvg/tiny-skia pipeline — fully offline, no JS runtime, no WebView2 dependency.
//! Output feeds the existing premultiplied-BGRA image compositing path, so diagrams get
//! the same antialiased GPU presentation as every other overlay surface.

use crate::protocol::ImagePayload;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::sync::{Arc, OnceLock};

/// The system font database is scanned once on a background thread — never on the render
/// thread. Scanning `C:\Windows\Fonts` inline costs 250-800ms per SVG cache miss
/// (issue #72): streaming diagram deltas would freeze the whole overlay every frame.
static FONTDB: OnceLock<Arc<resvg::usvg::fontdb::Database>> = OnceLock::new();

fn shared_fontdb() -> Arc<resvg::usvg::fontdb::Database> {
    if let Some(db) = FONTDB.get() {
        return Arc::clone(db);
    }
    // Race the install on a worker: the first caller renders fontless rather than
    // blocking the frame; by the second SVG the database is warm.
    std::thread::spawn(|| {
        let mut db = resvg::usvg::fontdb::Database::new();
        db.load_system_fonts();
        let _ = FONTDB.set(Arc::new(db));
    });
    Arc::new(resvg::usvg::fontdb::Database::new())
}

/// Rasterize an SVG document into premultiplied BGRA pixels scaled to fit (w, h).
/// Returns None when the document fails to parse or the target size is degenerate.
#[cfg(windows)]
pub fn rasterize_svg(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    rasterize_svg_impl(svg, width, height)
}

#[cfg(not(windows))]
pub fn rasterize_svg(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    rasterize_svg_impl(svg, width, height)
}

fn rasterize_svg_impl(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    if width == 0 || height == 0 || width > 4096 || height > 4096 {
        return None;
    }
    let mut opt = resvg::usvg::Options::default();
    // System fonts are required for any SVG containing text: agents emit labels inside
    // nodes, and without the host font database they silently drop out of the render.
    // The database is shared process-wide (Arc clone ~free); see FONTDB above.
    opt.fontdb = shared_fontdb();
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
    Some(ImagePayload {
        width: out_w,
        height: out_h,
        bgra,
    })
}

/// Content-addressed raster cache: diagrams repaint at frame rate during anchor tracking,
/// and re-parsing/re-rasterizing the same SVG every frame would burn the CPU budget the
/// dirty-rect pipeline just saved. Keyed by content hash + output size, capped small.
pub fn rasterize_svg_cached(svg: &str, width: u32, height: u32) -> Option<ImagePayload> {
    use std::sync::{Mutex, OnceLock};
    static CACHE: OnceLock<Mutex<std::collections::HashMap<(u64, u32, u32), ImagePayload>>> = OnceLock::new();
    let mut hasher = DefaultHasher::new();
    svg.hash(&mut hasher);
    let key = (hasher.finish(), width, height);
    let cache = CACHE.get_or_init(|| Mutex::new(std::collections::HashMap::new()));
    if let Ok(mut guard) = cache.lock() {
        if let Some(hit) = guard.get(&key) {
            return Some(hit.clone());
        }
        let rendered = rasterize_svg(svg, width, height)?;
        if guard.len() > 24 {
            guard.clear();
        }
        guard.insert(key, rendered.clone());
        Some(rendered)
    } else {
        rasterize_svg(svg, width, height)
    }
}
