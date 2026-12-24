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
}

fn decode_mask(mask: &SegmentationMaskRle) -> Vec<bool> {
    let total = (mask.width * mask.height) as usize;
    let mut grid = vec![false; total];
    let mut idx = 0usize;
    let mut foreground = false; // counts always start with a background run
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

/// Extracts smoothed vector contours for every foreground connected region of the mask.
/// Points are screen-space (mask origin applied).
pub fn extract_contours(mask: &SegmentationMaskRle) -> Vec<MaskContour> {
    let w = mask.width as usize;
    let h = mask.height as usize;
    if w < 2 || h < 2 {
        return Vec::new();
    }
    let grid = decode_mask(mask);
    // Foreground bounding box (issue #94): the old scan visited every cell of the
    // 830万-cell full mask even when the segmented object occupies a tiny corner.
    // Only cells touching foreground pixels can produce contour segments.
    let mut min_x = w;
    let mut min_y = h;
    let mut max_x = 0usize;
    let mut max_y = 0usize;
    for y in 0..h {
        let row = &grid[y * w..(y + 1) * w];
        for x in 0..w {
            if row[x] {
                min_x = min_x.min(x);
                max_x = max_x.max(x);
                min_y = min_y.min(y);
                max_y = max_y.max(y);
            }
        }
    }
    if min_x >= w {
        return Vec::new();
    }
    // Cell-based marching squares: cells are (w-1)x(h-1); a contour line passes
    // through cells whose corners are mixed. We gather contour segments then chain
    // them into polygons.
    let mut segments: Vec<((f32, f32), (f32, f32))> = Vec::new();
    let cx_start = min_x.saturating_sub(1);
    let cx_end = max_x.min(w - 2);
    let cy_start = min_y.saturating_sub(1);
    let cy_end = max_y.min(h - 2);
    for cy in cy_start..=cy_end {
        for cx in cx_start..=cx_end {
            let tl = grid[cy * w + cx];
            let tr = grid[cy * w + cx + 1];
            let br = grid[(cy + 1) * w + cx + 1];
            let bl = grid[(cy + 1) * w + cx];
            let case = (tl as u8) << 3 | (tr as u8) << 2 | (br as u8) << 1 | bl as u8;
            if case == 0 || case == 15 {
                continue;
            }
            // Edge crossing points (pixel centers at integer lattice).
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
    let mut endpoints: std::collections::HashMap<(i64, i64), Vec<usize>> = std::collections::HashMap::new();
    for (idx, seg) in segments.iter().enumerate() {
        endpoints.entry(quantize(seg.0)).or_default().push(idx);
        endpoints.entry(quantize(seg.1)).or_default().push(idx);
    }
    for start in 0..segments.len() {
        if used[start] {
            continue;
        }
        used[start] = true;
        let mut chain = vec![segments[start].0, segments[start].1];
        loop {
            let tail = *chain.last().unwrap();
            if quantize(tail) == quantize(chain[0]) {
                break; // closed
            }
            let tail_key = quantize(tail);
            let mut found = false;
            if let Some(candidates) = endpoints.get(&tail_key) {
                for &next in candidates {
                    if used[next] {
                        continue;
                    }
                    let (a, b) = segments[next];
                    if quantize(a) == tail_key {
                        chain.push(b);
                    } else {
                        chain.push(a);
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
            for i in 0..simplified.len() {
                let (x0, y0) = simplified[i];
                let (x1, y1) = simplified[(i + 1) % simplified.len()];
                area += x0 * y1 - x1 * y0;
                points.push(x0 + mask.origin_x as f32);
                points.push(y0 + mask.origin_y as f32);
            }
            MaskContour {
                points,
                // A marching-squares ring around a 4x4 foreground block encloses 15.5
                // lattice units; round so cell-sized contours survive the noise filter.
                area_pixels: (area.abs() / 2.0).round() as u32,
            }
        })
        // RDP trims the chamfered corners of a 4x4 block to ~12.5px²; keep cell-sized
        // shapes while still dropping one/two-pixel noise.
        .filter(|c| c.area_pixels >= 8)
        .collect()
}

/// Ramer-Douglas-Peucker simplification.
fn rdp_simplify(points: &[(f32, f32)], epsilon: f32) -> Vec<(f32, f32)> {
    if points.len() < 3 {
        return points.to_vec();
    }
    let first = points[0];
    let last = points[points.len() - 1];
    let mut max_dist = 0f32;
    let mut max_idx = 0usize;
    for (i, p) in points.iter().enumerate().skip(1).take(points.len() - 2) {
        let d = point_line_distance(*p, first, last);
        if d > max_dist {
            max_dist = d;
            max_idx = i;
        }
    }
    if max_dist > epsilon {
        let mut left = rdp_simplify(&points[..=max_idx], epsilon);
        let right = rdp_simplify(&points[max_idx..], epsilon);
        left.pop();
        left.extend(right);
        left
    } else {
        vec![first, last]
    }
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
}
