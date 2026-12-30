//! Marching Squares vector contour extraction (issue #89 P2, original #86 Upgrade A).
//!
//! Pixel masks render as blocky raster halos; extracting a smooth vector contour
//! lets the overlay/host page draw a crisp SVG-like halo at any scale. Classic
//! marching squares over the binary mask with linear-interpolated crossing points,
//! then a light Ramer-Douglas-Peucker simplification pass.

use crate::ai_service::SegmentationMaskRle;

/// One closed contour as screen-space polygon vertices.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaskContour {
    /// Flattened [x0,y0,x1,y1,...] screen-space vertices.
    pub points: Vec<f32>,
    pub area_pixels: u32,
    /// Optional smooth closed path (SVG `d` syntax) through the same simplified ring.
    /// Kept alongside `points` for host renderers that can draw cubic Béziers;
    /// `points` remains the canonical wire polygon.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub svg_path: Option<String>,
}

/// Inclusive foreground bounding box in mask-local pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ForegroundBbox {
    min_x: usize,
    min_y: usize,
    max_x: usize,
    max_y: usize,
}

/// Computes the foreground bounding box in O(runs) over the RLE counts (issue #136
/// proposal 11). The old decoder materialised the entire `Vec<bool>` grid before
/// scanning it; only foreground runs can extend the box.
fn foreground_bbox(mask: &SegmentationMaskRle) -> Option<ForegroundBbox> {
    let w = mask.width as usize;
    if w == 0 {
        return None;
    }
    let total = w.saturating_mul(mask.height as usize);
    let mut idx = 0usize;
    let mut foreground = false; // counts always start with a background run
    let mut bbox: Option<ForegroundBbox> = None;
    for count in &mask.counts {
        let end = idx.saturating_add(*count as usize).min(total);
        if foreground && end > idx {
            let first_row = idx / w;
            let last_row = (end - 1) / w;
            let (min_x, max_x) = if first_row == last_row {
                (idx % w, (end - 1) % w)
            } else {
                (0, w - 1)
            };
            bbox = Some(match bbox {
                Some(b) => ForegroundBbox {
                    min_x: b.min_x.min(min_x),
                    min_y: b.min_y.min(first_row),
                    max_x: b.max_x.max(max_x),
                    max_y: b.max_y.max(last_row),
                },
                None => ForegroundBbox {
                    min_x,
                    min_y: first_row,
                    max_x,
                    max_y: last_row,
                },
            });
        }
        idx = end;
        foreground = !foreground;
        if idx >= total {
            break;
        }
    }
    bbox
}

/// Decodes only the `cw x ch` crop at `(x0, y0)` from the RLE runs, avoiding the
/// full-frame `Vec<bool>` allocation (8.3M cells on a 4K mask). Pixel values
/// inside the crop are identical to the former whole-grid decoder: runs are
/// clipped to the crop rectangle, zero-length runs still toggle parity, and runs
/// past the final cell are clamped as before.
fn decode_mask_cropped(
    mask: &SegmentationMaskRle,
    x0: usize,
    y0: usize,
    cw: usize,
    ch: usize,
) -> Option<Vec<bool>> {
    let w = mask.width as usize;
    let h = mask.height as usize;
    if w == 0 || h == 0 || cw == 0 || ch == 0 {
        return None;
    }
    // checked total: never let a malformed width/height wrap to a small grid.
    let total = w.checked_mul(h)?;
    let x1_excl = x0.checked_add(cw)?;
    let y1_excl = y0.checked_add(ch)?;
    if x1_excl > w || y1_excl > h {
        return None;
    }
    let Some(cells) = checked_contour_crop_cells(cw, ch) else {
        return None;
    };
    let y_last = y1_excl - 1;
    let mut grid = vec![false; cells];
    let mut idx = 0usize;
    let mut foreground = false; // counts always start with a background run
    for count in &mask.counts {
        let end = idx.saturating_add(*count as usize).min(total);
        if foreground && end > idx {
            let row_start = idx / w;
            let row_end = (end - 1) / w;
            let clipped_start = row_start.max(y0);
            let clipped_end = row_end.min(y_last);
            if clipped_start <= clipped_end {
                for y in clipped_start..=clipped_end {
                    let seg_start = if y == row_start { idx % w } else { 0 };
                    let seg_end = if y == row_end { (end - 1) % w + 1 } else { w };
                    let a = seg_start.max(x0);
                    let b = seg_end.min(x1_excl);
                    if a < b {
                        let row_base = (y - y0) * cw;
                        grid[row_base + (a - x0)..row_base + (b - x0)].fill(true);
                    }
                }
            }
        }
        idx = end;
        foreground = !foreground;
        if idx >= total {
            break;
        }
    }
    Some(grid)
}

/// Maximum number of bool cells a contour crop may materialise. `16_000_000`
/// reserves roughly 16 MiB for the crop grid and keeps all subsequent segment
/// vectors bounded by the same geometry; exceeding it fails closed.
pub const MAX_CONTOUR_CROP_CELLS: usize = 16_000_000;

/// Checked cell product used by `decode_mask_cropped`. Exposed for boundary tests:
/// overflow returns None and the explicit cap rejects oversized crops before
/// any allocation.
fn checked_contour_crop_cells(cw: usize, ch: usize) -> Option<usize> {
    let cells = cw.checked_mul(ch)?;
    (cells > 0 && cells <= MAX_CONTOUR_CROP_CELLS).then_some(cells)
}

/// Extracts smoothed vector contours for every foreground connected region of the mask.
/// Points are screen-space (mask origin applied).
pub fn extract_contours(mask: &SegmentationMaskRle) -> Vec<MaskContour> {
    let w = mask.width as usize;
    let h = mask.height as usize;
    if w < 2 || h < 2 {
        return Vec::new();
    }
    // Foreground bounding box in O(runs) (#136 proposal 11); then decode and run
    // marching squares only on the 1px-expanded box. Only cells touching
    // foreground pixels can produce contour segments.
    let bbox = match foreground_bbox(mask) {
        Some(b) => b,
        None => return Vec::new(),
    };
    let crop_x0 = bbox.min_x.saturating_sub(1);
    let crop_y0 = bbox.min_y.saturating_sub(1);
    let crop_x1 = (bbox.max_x + 1).min(w - 1);
    let crop_y1 = (bbox.max_y + 1).min(h - 1);
    let cw = crop_x1 - crop_x0 + 1;
    let ch = crop_y1 - crop_y0 + 1;
    let Some(grid) = decode_mask_cropped(mask, crop_x0, crop_y0, cw, ch) else {
        // Overflow, out-of-range crop or the explicit cell cap: fail closed and
        // do not allocate or emit partial contours.
        return Vec::new();
    };
    // Cell-based marching squares: cells are (w-1)x(h-1); a contour line passes
    // through cells whose corners are mixed. We gather contour segments then chain
    // them into polygons.
    let mut segments: Vec<((f32, f32), (f32, f32))> = Vec::new();
    for cy in 0..ch - 1 {
        for cx in 0..cw - 1 {
            let tl = grid[cy * cw + cx];
            let tr = grid[cy * cw + cx + 1];
            let br = grid[(cy + 1) * cw + cx + 1];
            let bl = grid[(cy + 1) * cw + cx];
            let case = (tl as u8) << 3 | (tr as u8) << 2 | (br as u8) << 1 | bl as u8;
            if case == 0 || case == 15 {
                continue;
            }
            // Edge crossing points (pixel centers at integer lattice), in crop-local
            // coordinates; the crop offset is restored when the points are emitted.
            let top = (cx as f32 + 0.5, cy as f32);
            let right = (cx as f32 + 1.0, cy as f32 + 0.5);
            let bottom = (cx as f32 + 0.5, cy as f32 + 1.0);
            let left = (cx as f32, cy as f32 + 0.5);
            match case {
                1 | 14 => segments.push((left, bottom)),
                2 | 13 => segments.push((bottom, right)),
                3 | 12 => segments.push((left, right)),
                4 | 11 => segments.push((top, right)),
                6 | 9 => segments.push((top, bottom)),
                7 | 8 => segments.push((left, top)),
                // Saddle cases: pick either pairing — negligible for halo smoothing.
                5 => {
                    segments.push((left, top));
                    segments.push((bottom, right));
                }
                10 => {
                    segments.push((top, right));
                    segments.push((left, bottom));
                }
                _ => {}
            }
        }
    }
    // Chain segments into closed polygons by endpoint adjacency (issue #94):
    // endpoint-keyed hash join turns the O(S^2) brute-force scan into O(S).
    let mut polylines: Vec<Vec<(f32, f32)>> = Vec::new();
    let mut used = vec![false; segments.len()];
    let quantize = |p: (f32, f32)| ((p.0 * 2.0).round() as i64, (p.1 * 2.0).round() as i64);
    // Round109 hot path: quantize every segment endpoint exactly once and reuse
    // the keys for the hash index and chain walk. The walk previously called
    // quantize(tail)/quantize(chain[0])/quantize(a) on each inner iteration.
    let segment_keys: Vec<((i64, i64), (i64, i64))> = segments
        .iter()
        .map(|(a, b)| (quantize(*a), quantize(*b)))
        .collect();
    let mut endpoints: std::collections::HashMap<(i64, i64), Vec<usize>> =
        std::collections::HashMap::new();
    for (idx, keys) in segment_keys.iter().enumerate() {
        endpoints.entry(keys.0).or_default().push(idx);
        endpoints.entry(keys.1).or_default().push(idx);
    }
    for start in 0..segments.len() {
        if used[start] {
            continue;
        }
        used[start] = true;
        let start_key = segment_keys[start].0;
        let mut chain = vec![segments[start].0, segments[start].1];
        let mut tail_key = segment_keys[start].1;
        loop {
            if tail_key == start_key {
                break; // closed
            }
            let mut found = false;
            if let Some(candidates) = endpoints.get(&tail_key) {
                for &next in candidates {
                    if used[next] {
                        continue;
                    }
                    let (a, b) = segments[next];
                    let (a_key, b_key) = segment_keys[next];
                    if a_key == tail_key {
                        chain.push(b);
                        tail_key = b_key;
                    } else {
                        chain.push(a);
                        tail_key = a_key;
                    }
                    used[next] = true;
                    found = true;
                    break;
                }
            }
            if !found {
                break;
            }
        }
        if chain.len() >= 8 {
            polylines.push(chain);
        }
    }
    polylines
        .into_iter()
        .map(|poly| {
            // Closed-contour RDP (issue #94): classic open-polyline RDP anchors first/last,
            // which for a closed ring (first==last) degenerates the chord to a point and
            // either keeps every vertex or chops the closure arbitrarily. Rotate the ring
            // to start at the vertex farthest from the centroid — a stable extremal anchor —
            // then simplify; the closure survives because that anchor is a real contour point.
            let closed = poly.len() > 3
                && (poly[0].0 - poly[poly.len() - 1].0).abs() < 0.01
                && (poly[0].1 - poly[poly.len() - 1].1).abs() < 0.01;
            let simplified = if closed {
                let ring = &poly[..poly.len() - 1];
                let cx = ring.iter().map(|p| p.0).sum::<f32>() / ring.len() as f32;
                let cy = ring.iter().map(|p| p.1).sum::<f32>() / ring.len() as f32;
                let anchor = ring
                    .iter()
                    .enumerate()
                    .max_by(|(_, a), (_, b)| {
                        ((a.0 - cx).powi(2) + (a.1 - cy).powi(2))
                            .partial_cmp(&((b.0 - cx).powi(2) + (b.1 - cy).powi(2)))
                            .unwrap_or(std::cmp::Ordering::Equal)
                    })
                    .map(|(i, _)| i)
                    .unwrap_or(0);
                let mut rotated: Vec<(f32, f32)> = ring[anchor..].to_vec();
                rotated.extend_from_slice(&ring[..anchor]);
                rotated.push(rotated[0]);
                rdp_simplify(&rotated, 1.2)
            } else {
                rdp_simplify(&poly, 1.2)
            };
            let mut points = Vec::with_capacity(simplified.len() * 2);
            let mut area = 0f32;
            let offset_x = crop_x0 as f32 + mask.origin_x as f32;
            let offset_y = crop_y0 as f32 + mask.origin_y as f32;
            for i in 0..simplified.len() {
                let (x0, y0) = simplified[i];
                let (x1, y1) = simplified[(i + 1) % simplified.len()];
                area += x0 * y1 - x1 * y0;
                points.push(x0 + offset_x);
                points.push(y0 + offset_y);
            }
            let svg_path = smooth_svg_path(&points);
            MaskContour {
                points,
                // A marching-squares ring around a 4x4 foreground block encloses 15.5
                // lattice units; round so cell-sized contours survive the noise filter.
                area_pixels: (area.abs() / 2.0).round() as u32,
                svg_path,
            }
        })
        // RDP trims the chamfered corners of a 4x4 block to ~12.5px²; keep cell-sized
        // shapes while still dropping one/two-pixel noise.
        .filter(|c| c.area_pixels >= 8)
        .collect()
}

/// Rounds a screen-space coordinate to 1/1000 px so SVG path strings stay compact
/// while staying well below the point coordinates' f32 precision.
fn round_coord(value: f64) -> f64 {
    (value * 1000.0).round() / 1000.0
}

/// Builds an optional SVG path string for a simplified contour using a closed
/// Catmull-Rom spline converted to cubic Béziers (kurbo `BezPath`). The curve
/// interpolates every `points` vertex, so the smooth path and the polygon describe
/// the same ring; the polygon stays the canonical wire representation.
fn smooth_svg_path(points: &[f32]) -> Option<String> {
    use kurbo::{BezPath, Point};
    let n = points.len() / 2;
    if n < 3 {
        return None;
    }
    let pt = |i: usize| -> Point {
        Point::new(
            round_coord(points[i * 2] as f64),
            round_coord(points[i * 2 + 1] as f64),
        )
    };
    let closed = (points[0] - points[(n - 1) * 2]).abs() < 0.01
        && (points[1] - points[(n - 1) * 2 + 1]).abs() < 0.01;
    let mut path = BezPath::new();
    if closed {
        let ring = n - 1; // the last vertex repeats the first
        if ring < 3 {
            return None;
        }
        path.move_to(pt(0));
        for i in 0..ring {
            let p0 = pt(i);
            let p1 = pt((i + 1) % ring);
            let prev = pt((i + ring - 1) % ring);
            let next = pt((i + 2) % ring);
            let c1 = Point::new(
                round_coord(p0.x + (p1.x - prev.x) / 6.0),
                round_coord(p0.y + (p1.y - prev.y) / 6.0),
            );
            let c2 = Point::new(
                round_coord(p1.x - (next.x - p0.x) / 6.0),
                round_coord(p1.y - (next.y - p0.y) / 6.0),
            );
            path.curve_to(c1, c2, p1);
        }
        path.close_path();
    } else {
        // Border-clipped contours are open; clamp the endpoint neighbours.
        path.move_to(pt(0));
        for i in 0..n - 1 {
            let p0 = pt(i);
            let p1 = pt(i + 1);
            let prev = pt(i.saturating_sub(1));
            let next = pt((i + 2).min(n - 1));
            let c1 = Point::new(
                round_coord(p0.x + (p1.x - prev.x) / 6.0),
                round_coord(p0.y + (p1.y - prev.y) / 6.0),
            );
            let c2 = Point::new(
                round_coord(p1.x - (next.x - p0.x) / 6.0),
                round_coord(p1.y - (next.y - p0.y) / 6.0),
            );
            path.curve_to(c1, c2, p1);
        }
    }
    Some(path.to_svg())
}

/// Ramer-Douglas-Peucker simplification.
fn rdp_simplify(points: &[(f32, f32)], epsilon: f32) -> Vec<(f32, f32)> {
    if points.len() < 3 {
        return points.to_vec();
    }
    // Explicit work stack instead of recursion: adversarial sawtooth rings can split
    // into a linear-depth recursion tree and previously risked stack overflow/scratch
    // Vec churn. The keep mask preserves the exact strict `>` tie-break and output order.
    let last = points.len() - 1;
    let mut keep = vec![false; points.len()];
    keep[0] = true;
    keep[last] = true;
    let mut stack: Vec<(usize, usize)> = vec![(0, last)];
    while let Some((start, end)) = stack.pop() {
        if end <= start + 2 {
            continue;
        }
        let first = points[start];
        let last_point = points[end];
        let mut max_dist = 0f32;
        let mut max_idx = 0usize;
        for i in (start + 1)..end {
            let d = point_line_distance(points[i], first, last_point);
            if d > max_dist {
                max_dist = d;
                max_idx = i;
            }
        }
        if max_dist > epsilon && max_idx > start && max_idx < end {
            keep[max_idx] = true;
            stack.push((start, max_idx));
            stack.push((max_idx, end));
        }
    }
    points
        .iter()
        .zip(keep)
        .filter_map(|(point, keep)| keep.then_some(*point))
        .collect()
}

fn point_line_distance(p: (f32, f32), a: (f32, f32), b: (f32, f32)) -> f32 {
    let dx = b.0 - a.0;
    let dy = b.1 - a.1;
    let len = (dx * dx + dy * dy).sqrt();
    if len < f32::EPSILON {
        return ((p.0 - a.0).powi(2) + (p.1 - a.1).powi(2)).sqrt();
    }
    ((p.1 - a.1) * dx - (p.0 - a.0) * dy).abs() / len
}

#[cfg(test)]
mod tests {
    use super::*;

    fn mask_from_grid(
        width: u32,
        height: u32,
        grid: &[bool],
        origin_x: i32,
        origin_y: i32,
    ) -> SegmentationMaskRle {
        assert_eq!(grid.len(), (width * height) as usize);
        let mut counts = Vec::new();
        let mut run = 0u32;
        let mut fg = false;
        for cell in grid {
            if *cell == fg {
                run += 1;
            } else {
                counts.push(run);
                run = 1;
                fg = *cell;
            }
        }
        counts.push(run);
        SegmentationMaskRle {
            width,
            height,
            origin_x,
            origin_y,
            threshold: 0.5,
            predicted_iou: 0.9,
            counts,
            foreground_pixels: grid.iter().filter(|c| **c).count() as u32,
        }
    }

    /// The former whole-grid decoder, kept as the reference for cropped decoding.
    fn decode_mask_reference(mask: &SegmentationMaskRle) -> Vec<bool> {
        let total = (mask.width * mask.height) as usize;
        let mut grid = vec![false; total];
        let mut idx = 0usize;
        let mut foreground = false;
        for count in &mask.counts {
            let end = (idx + *count as usize).min(total);
            if foreground {
                for cell in grid[idx..end].iter_mut() {
                    *cell = true;
                }
            }
            idx = end;
            foreground = !foreground;
            if idx >= total {
                break;
            }
        }
        grid
    }

    #[test]
    fn solid_square_produces_one_contour() {
        // 10x10 mask with filled 4x4 center square.
        let width = 10u32;
        let height = 10u32;
        let mut grid = vec![false; 100];
        for y in 3..7usize {
            for x in 3..7usize {
                grid[y * 10 + x] = true;
            }
        }
        // Encode RLE.
        let mut counts = Vec::new();
        let mut run = 0u32;
        let mut fg = false;
        for cell in &grid {
            if *cell == fg {
                run += 1;
            } else {
                counts.push(run);
                run = 1;
                fg = *cell;
            }
        }
        counts.push(run);
        let mask = SegmentationMaskRle {
            width,
            height,
            origin_x: 0,
            origin_y: 0,
            threshold: 0.5,
            predicted_iou: 0.9,
            counts,
            foreground_pixels: 16,
        };
        let contours = extract_contours(&mask);
        assert_eq!(contours.len(), 1, "expected one contour, got {}", contours.len());
        assert!(contours[0].points.len() >= 8);
        // Wire contract is camelCase (issue #94).
        let json = serde_json::to_value(&contours[0]).expect("contour serializes");
        assert!(json.get("areaPixels").is_some(), "expected areaPixels, got {json}");
        assert!(json.get("area_pixels").is_none());
    }

    #[test]
    fn foreground_bbox_crop_keeps_offset_square_contour() {
        // 12x8 mask with a filled 4x4 square toward the bottom-right (one-pixel margin
        // on right/bottom so the marching-squares ring closes without border clipping).
        let width = 12u32;
        let height = 8u32;
        let mut grid = vec![false; 96];
        for y in 3..7usize {
            for x in 7..11usize {
                grid[y * 12 + x] = true;
            }
        }
        let mut counts = Vec::new();
        let mut run = 0u32;
        let mut fg = false;
        for cell in &grid {
            if *cell == fg {
                run += 1;
            } else {
                counts.push(run);
                run = 1;
                fg = *cell;
            }
        }
        counts.push(run);
        let mask = SegmentationMaskRle {
            width,
            height,
            origin_x: 100,
            origin_y: 200,
            threshold: 0.5,
            predicted_iou: 0.9,
            counts,
            foreground_pixels: 16,
        };
        let contours = extract_contours(&mask);
        assert_eq!(contours.len(), 1, "expected one contour, got {}", contours.len());
        let points = &contours[0].points;
        assert!(points.len() >= 8);
        for chunk in points.chunks_exact(2) {
            assert!((106.0..=111.0).contains(&chunk[0]), "x out of range: {}", chunk[0]);
            assert!((202.0..=207.0).contains(&chunk[1]), "y out of range: {}", chunk[1]);
        }
    }

    #[test]
    fn full_hd_corner_mask_crops_decode_and_restores_offset() {
        // 1920x1080 frame with only a 120x80 foreground block in the bottom-right corner.
        // Crop is the block plus the 1px marching-squares halo: 122x82 = 10,004 cells
        // instead of allocating the 2,073,600-cell full grid.
        let width = 1920usize;
        let height = 1080usize;
        let mut grid = vec![false; width * height];
        for y in 998..1078 {
            for x in 1798..1918 {
                grid[y * width + x] = true;
            }
        }
        let mask = mask_from_grid(width as u32, height as u32, &grid, 0, 0);
        let bbox = foreground_bbox(&mask).expect("bbox");
        assert_eq!((bbox.min_x, bbox.min_y, bbox.max_x, bbox.max_y), (1798, 998, 1917, 1077));
        let crop_x0 = bbox.min_x - 1;
        let crop_y0 = bbox.min_y - 1;
        let cw = (bbox.max_x + 1).min(width - 1) - crop_x0 + 1;
        let ch = (bbox.max_y + 1).min(height - 1) - crop_y0 + 1;
        assert_eq!((cw, ch), (122, 82));
        let cropped = decode_mask_cropped(&mask, crop_x0, crop_y0, cw, ch)
            .expect("valid bounded crop");
        assert_eq!(cropped.len(), 122 * 82);
        assert!(cropped.len() < width * height / 100);
        // Every crop cell matches the former full-grid decoder, including the halo.
        let reference = decode_mask_reference(&mask);
        for cy in 0..ch {
            for cx in 0..cw {
                assert_eq!(
                    cropped[cy * cw + cx],
                    reference[(crop_y0 + cy) * width + crop_x0 + cx],
                    "crop cell ({cx},{cy}) differs from full decode"
                );
            }
        }
        let contours = extract_contours(&mask);
        assert_eq!(contours.len(), 1, "expected one contour, got {}", contours.len());
        let points = &contours[0].points;
        assert!(points.len() >= 8);
        for chunk in points.chunks_exact(2) {
            assert!((1797.0..=1918.0).contains(&chunk[0]), "x out of range: {}", chunk[0]);
            assert!((997.0..=1078.0).contains(&chunk[1]), "y out of range: {}", chunk[1]);
        }
        // Same block in a small 124x84 mask must yield the same ring shifted by the
        // crop offset: 1796 in x, 996 in y (the block moved from (2,2) to (1798,998)).
        let mut small = vec![false; 124 * 84];
        for y in 2..82 {
            for x in 2..122 {
                small[y * 124 + x] = true;
            }
        }
        let small_mask = mask_from_grid(124, 84, &small, 0, 0);
        let small_contours = extract_contours(&small_mask);
        assert_eq!(small_contours.len(), 1);
        assert_eq!(points.len(), small_contours[0].points.len());
        for (big_pt, small_pt) in points
            .chunks_exact(2)
            .zip(small_contours[0].points.chunks_exact(2))
        {
            assert!((big_pt[0] - (small_pt[0] + 1796.0)).abs() < 1e-3, "x offset lost: {big_pt:?}");
            assert!((big_pt[1] - (small_pt[1] + 996.0)).abs() < 1e-3, "y offset lost: {big_pt:?}");
        }
        assert_eq!(contours[0].area_pixels, small_contours[0].area_pixels);
    }

    #[test]
    fn empty_mask_has_no_bbox_and_no_contours() {
        let mask = mask_from_grid(64, 48, &vec![false; 64 * 48], 0, 0);
        assert!(foreground_bbox(&mask).is_none());
        assert!(extract_contours(&mask).is_empty());
    }

    #[test]
    fn svg_path_is_optional_cubic_and_backward_compatible() {
        let width = 10u32;
        let height = 10u32;
        let mut grid = vec![false; 100];
        for y in 3..7usize {
            for x in 3..7usize {
                grid[y * 10 + x] = true;
            }
        }
        let mask = mask_from_grid(width, height, &grid, 0, 0);
        let contours = extract_contours(&mask);
        assert_eq!(contours.len(), 1);
        let contour = &contours[0];
        let svg = contour.svg_path.as_deref().expect("svgPath present");
        assert!(svg.starts_with('M'), "svg path: {svg}");
        assert!(svg.contains('C'), "expected cubic segments: {svg}");
        assert!(svg.ends_with('Z'), "expected closed path: {svg}");
        let parsed = kurbo::BezPath::from_svg(svg).expect("valid SVG path");
        let curves = parsed
            .elements()
            .iter()
            .filter(|el| matches!(el, kurbo::PathEl::CurveTo(..)))
            .count();
        assert!(curves >= 3, "expected smooth cubic ring, got {curves} curves: {svg}");
        let json = serde_json::to_value(contour).expect("contour serializes");
        assert_eq!(json.get("svgPath").and_then(|v| v.as_str()), Some(svg));
        // The polygon wire field stays unchanged alongside the optional smooth path.
        assert!(json.get("points").is_some());
        // Old payloads without svgPath still deserialize; absent paths serialize omitted.
        let old: MaskContour = serde_json::from_value(serde_json::json!({
            "points": [0.0, 0.0, 1.0, 0.0, 1.0, 1.0],
            "areaPixels": 1
        }))
        .expect("legacy contour payload");
        assert!(old.svg_path.is_none());
        let old_json = serde_json::to_value(&old).expect("legacy contour serializes");
        assert!(old_json.get("svgPath").is_none());
    }

    #[test]
    fn rdp_simplify_handles_an_adversarial_sawtooth_with_bounded_stack() {
        // Linear-depth recursive splits used to overflow on long sawtooth rings; the
        // iterative keep-mask must still retain the deterministic endpoints/peaks.
        let points: Vec<(f32, f32)> = (0..4096)
            .map(|i| (i as f32, if i % 2 == 0 { 0.0 } else { 1.0 }))
            .collect();
        let simplified = rdp_simplify(&points, 0.25);
        assert_eq!(simplified.first(), points.first());
        assert_eq!(simplified.last(), points.last());
        assert!(simplified.len() > 2);
        assert!(simplified.windows(2).all(|w| w[0].0 < w[1].0));
        // Every retained point is one of the input points and includes a peak.
        assert!(simplified.iter().any(|p| p.1 == 1.0));
        assert!(simplified.iter().all(|p| points.contains(p)));
    }

    fn tiny_bounded_mask() -> SegmentationMaskRle {
        SegmentationMaskRle {
            width: 4, height: 4, origin_x: 0, origin_y: 0,
            threshold: 0.5, predicted_iou: 0.9, counts: vec![0, 16], foreground_pixels: 16,
        }
    }

    #[test]
    fn round109_decode_mask_cropped_checks_cells_cap_and_bounds() {
        let mask = tiny_bounded_mask();
        let cropped = decode_mask_cropped(&mask, 0, 0, 4, 4).expect("valid tiny crop");
        assert_eq!(cropped.iter().filter(|cell| **cell).count(), 16);
        assert!(decode_mask_cropped(&mask, 0, 0, 0, 1).is_none());
        assert!(decode_mask_cropped(&mask, 0, 0, 1, 0).is_none());
        assert!(decode_mask_cropped(&mask, 0, 0, 5, 1).is_none());
        assert!(decode_mask_cropped(&mask, 4, 0, 1, 1).is_none());
        assert!(decode_mask_cropped(&mask, 0, 4, 1, 1).is_none());
        assert!(decode_mask_cropped(&mask, 0, 0, 4, 5).is_none());
        assert!(decode_mask_cropped(&mask, usize::MAX, 0, 1, 1).is_none());
        assert!(decode_mask_cropped(&mask, 0, 0, usize::MAX, 1).is_none());

        assert_eq!(checked_contour_crop_cells(usize::MAX, 2), None);
        assert_eq!(checked_contour_crop_cells(usize::MAX, usize::MAX), None);
        assert_eq!(checked_contour_crop_cells(MAX_CONTOUR_CROP_CELLS, 1), Some(MAX_CONTOUR_CROP_CELLS));
        assert_eq!(checked_contour_crop_cells(MAX_CONTOUR_CROP_CELLS + 1, 1), None);
        assert_eq!(checked_contour_crop_cells(0, 10), None);

        let over = SegmentationMaskRle {
            width: 4096, height: 4097, origin_x: 0, origin_y: 0,
            threshold: 0.5, predicted_iou: 0.9,
            counts: vec![0, 4096 * 4097], foreground_pixels: 4096 * 4097,
        };
        assert!(4096u64 * 4097 > MAX_CONTOUR_CROP_CELLS as u64);
        assert!(decode_mask_cropped(&over, 0, 0, 4096, 4097).is_none());
        assert!(extract_contours(&over).is_empty(), "over-cap crop must fail closed");
        let huge = SegmentationMaskRle {
            width: u32::MAX, height: u32::MAX, origin_x: 0, origin_y: 0,
            threshold: 0.5, predicted_iou: 0.9, counts: Vec::new(), foreground_pixels: 0,
        };
        assert!(decode_mask_cropped(&huge, 0, 0, u32::MAX as usize, u32::MAX as usize).is_none());
    }

    #[test]
    fn round109_quantize_hoist_preserves_full_contour_output() {
        let width = 14u32;
        let height = 12u32;
        let mut grid = vec![false; (width * height) as usize];
        for y in 1..5usize { for x in 1..5usize { grid[y * width as usize + x] = true; } }
        for y in 6..10usize { for x in 8..12usize { grid[y * width as usize + x] = true; } }
        let mask = mask_from_grid(width, height, &grid, 0, 0);
        let first = extract_contours(&mask);
        let again = extract_contours(&mask);
        assert_eq!(first, again, "hoisted endpoint keys must be deterministic");
        assert_eq!(first.len(), 2, "two disjoint blocks must keep two contours");
        assert!(first.iter().all(|c| c.points.len() >= 8 && c.area_pixels >= 8));
        assert!(first.iter().flat_map(|c| c.points.chunks_exact(2)).all(|p| p[0] >= 0.0 && p[1] >= 0.0));
    }
}
