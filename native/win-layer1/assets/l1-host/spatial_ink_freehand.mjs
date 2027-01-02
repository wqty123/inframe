/**
 * Spatial Ink freehand stroke adapter for the L1 WebView2 host.
 *
 * Uses the vendored steveruizok/perfect-freehand 1.2.3 (MIT, zero-dependency)
 * to turn captured pointer samples into a pressure/velocity-sensitive outline.
 * Host integration lives in host.js (ink_stroke message + spatialInk API);
 * this module owns only pure outline math and the tiny dependency-free SVG path layer.
 */
import getStroke, {
  getStrokeOutlinePoints,
  getStrokePoints,
} from './vendor/perfect-freehand/index.mjs';

export { getStroke, getStrokeOutlinePoints, getStrokePoints };

export const SPATIAL_INK_MAX_POINTS = 4096;

/**
 * Defaults for a pen-like freehand mark on the frameless L1 overlay. "last" is
 * true for a completed stroke; the live layer passes false while accumulating
 * and true on finish. "thinning" amplifies pressure (or simulated pressure from
 * pointer velocity when the device supplies no usable pressure).
 */
export const SPATIAL_INK_STROKE_DEFAULTS = Object.freeze({
  size: 10,
  thinning: 0.65,
  smoothing: 0.5,
  streamline: 0.5,
  simulatePressure: true,
  last: true,
});

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

/**
 * Normalize pointer samples to perfect-freehand tuples. Accepts:
 *   - [[x, y], [x, y, pressure], ...]
 *   - [{ x, y, pressure? }, ...]
 *   - pointer-event-shaped objects ({ clientX, clientY, pressure? })
 *   - one point (array/object) directly
 * Invalid/non-finite samples are skipped; pressure is clamped to 0..1 and an
 * absent/invalid pressure stays absent so upstream can simulate it from velocity.
 */
export function normalizeSpatialInkPoints(points) {
  let input;
  if (Array.isArray(points)) {
    // A bare [x, y] / [x, y, pressure] tuple is one point, not two numeric items.
    input = points.length > 0 && typeof points[0] === 'number' ? [points] : points;
  } else if (points && typeof points === 'object') {
    input = [points];
  } else {
    return [];
  }

  const out = [];
  for (const raw of input) {
    let x;
    let y;
    let pressure;
    if (Array.isArray(raw)) {
      x = raw[0];
      y = raw[1];
      pressure = raw[2];
    } else if (isRecord(raw)) {
      x = raw.x !== undefined ? raw.x : raw.clientX;
      y = raw.y !== undefined ? raw.y : raw.clientY;
      pressure = raw.pressure !== undefined ? raw.pressure : raw.p;
    } else {
      continue;
    }
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) {
      continue;
    }
    let tuple;
    if (typeof pressure === 'number' && Number.isFinite(pressure)) {
      tuple = [x, y, clamp(pressure, 0, 1)];
    } else {
      tuple = [x, y];
    }
    const previous = out[out.length - 1];
    if (previous && previous[0] === tuple[0] && previous[1] === tuple[1]) {
      // Drop duplicate positions (some pens emit them on hover) but retain the
      // latest pressure sample in case the device refined it at the same point.
      if (tuple.length > 2) previous[2] = tuple[2];
      continue;
    }
    out.push(tuple);
    if (out.length >= SPATIAL_INK_MAX_POINTS) break;
  }
  return out;
}

/** Resolve user options without letting malformed JSON poison the outline. */
export function resolveSpatialInkStrokeOptions(options) {
  const source = isRecord(options) ? options : {};
  const resolved = { ...SPATIAL_INK_STROKE_DEFAULTS };
  if (typeof source.size === 'number' && Number.isFinite(source.size)) {
    resolved.size = clamp(source.size, 0, 64);
  }
  if (typeof source.thinning === 'number' && Number.isFinite(source.thinning)) {
    resolved.thinning = clamp(source.thinning, -1, 1);
  }
  if (typeof source.smoothing === 'number' && Number.isFinite(source.smoothing)) {
    resolved.smoothing = clamp(source.smoothing, 0, 1);
  }
  if (typeof source.streamline === 'number' && Number.isFinite(source.streamline)) {
    resolved.streamline = clamp(source.streamline, 0, 1);
  }
  if (typeof source.simulatePressure === 'boolean') resolved.simulatePressure = source.simulatePressure;
  if (typeof source.last === 'boolean') resolved.last = source.last;
  if (isRecord(source.start)) resolved.start = source.start;
  if (isRecord(source.end)) resolved.end = source.end;
  if (typeof source.easing === 'function') resolved.easing = source.easing;
  return resolved;
}

/**
 * Generate the closed freehand outline polygon. Degenerate inputs (missing,
 * non-array, all-invalid, or all-identical samples) are normalized; an empty
 * result returns [] and never throws. A single valid sample produces a dot cap.
 */
export function getSpatialInkStrokeOutline(points, options) {
  const normalized = normalizeSpatialInkPoints(points);
  if (normalized.length === 0) return [];
  const resolved = resolveSpatialInkStrokeOptions(options);
  if (!(resolved.size > 0)) return [];
  try {
    const raw = getStroke(normalized, resolved);
    const outline = [];
    for (const point of raw || []) {
      if (Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1])) {
        outline.push([point[0], point[1]]);
      }
    }
    return outline;
  } catch {
    return [];
  }
}

function formatCoordinate(value) {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? '0' : String(rounded);
}

/** Serialize an outline polygon to a strict numeric SVG path (no innerHTML). */
export function spatialInkOutlineToSvgPath(outline) {
  if (!Array.isArray(outline) || outline.length === 0) return '';
  const points = outline.filter((point) =>
    Array.isArray(point) && Number.isFinite(point[0]) && Number.isFinite(point[1]));
  if (points.length === 0) return '';
  if (points.length === 1) {
    return 'M' + formatCoordinate(points[0][0]) + ' ' + formatCoordinate(points[0][1]) + 'Z';
  }
  // Smooth the closed outline with the quadratic midpoint form recommended for
  // perfect-freehand: M p0 Q p0 midpoint(p0,p1) Q p1 midpoint(p1,p2) ... Z.
  let path = 'M' + formatCoordinate(points[0][0]) + ' ' + formatCoordinate(points[0][1]) + ' Q';
  for (let i = 0; i < points.length; i += 1) {
    const current = points[i];
    const next = points[(i + 1) % points.length];
    path += formatCoordinate(current[0]) + ' ' + formatCoordinate(current[1]) + ' '
      + formatCoordinate((current[0] + next[0]) / 2) + ' ' + formatCoordinate((current[1] + next[1]) / 2);
    if (i < points.length - 1) path += ' Q';
  }
  return path + 'Z';
}

export function getSpatialInkStrokePath(points, options) {
  return spatialInkOutlineToSvgPath(getSpatialInkStrokeOutline(points, options));
}

/**
 * Create the host-owned freehand path layer. The layer is lazily appended to
 * the L1 root as <svg class="l1-ink-strokes" aria-hidden="true">; each stroke
 * is a <path class="l1-ink-stroke" data-ink-stroke-id="..."> child. Updating a
 * stroke keeps the same path node and only replaces its d attribute.
 */
export function createSpatialInkStrokeLayer(options = {}) {
  const doc = options.document || (typeof document !== 'undefined' ? document : null);
  const hostRoot = options.root;
  if (!doc || !hostRoot || typeof hostRoot.appendChild !== 'function') {
    throw new TypeError('createSpatialInkStrokeLayer needs document and root');
  }

  let layer = null;
  const entries = new Map();
  const order = [];
  let sequence = 0;
  let activeId = null;

  function createSvgElement(tagName) {
    if (typeof doc.createElementNS === 'function') {
      return doc.createElementNS('http://www.w3.org/2000/svg', tagName);
    }
    return doc.createElement(tagName);
  }

  function ensureLayer() {
    if (layer) return layer;
    layer = createSvgElement('svg');
    layer.setAttribute('class', 'l1-ink-strokes');
    layer.setAttribute('aria-hidden', 'true');
    layer.setAttribute('focusable', 'false');
    layer.setAttribute('data-l1-ink-strokes', '1');
    hostRoot.appendChild(layer);
    return layer;
  }

  function refresh(entry, complete) {
    const outline = getSpatialInkStrokeOutline(entry.points, {
      ...entry.options,
      last: complete === true,
    });
    entry.outline = outline;
    const d = spatialInkOutlineToSvgPath(outline);
    if (d) entry.path.setAttribute('d', d);
    else if (typeof entry.path.removeAttribute === 'function') entry.path.removeAttribute('d');
    return outline;
  }

  function begin(initialOptions = {}, requestedId = '') {
    const svgLayer = ensureLayer();
    const requested = typeof requestedId === 'string' && requestedId.trim() ? requestedId.trim() : '';
    if (requested && entries.has(requested)) return '';
    const id = requested || 'ink-stroke-' + (++sequence);
    const entry = {
      id,
      points: [],
      options: { ...resolveSpatialInkStrokeOptions(initialOptions), last: false },
      outline: [],
      path: createSvgElement('path'),
      complete: false,
    };
    entry.path.setAttribute('class', 'l1-ink-stroke');
    entry.path.setAttribute('data-ink-stroke-id', id);
    entry.path.setAttribute('fill-rule', 'nonzero');
    svgLayer.appendChild(entry.path);
    entries.set(id, entry);
    order.push(id);
    activeId = id;
    return id;
  }

  function append(id, points) {
    const entry = entries.get(id);
    if (!entry || entry.complete) return false;
    const incoming = normalizeSpatialInkPoints(points);
    if (incoming.length === 0) return false;
    entry.points = normalizeSpatialInkPoints(entry.points.concat(incoming));
    refresh(entry, false);
    return true;
  }

  function finish(id, overrides) {
    const entry = entries.get(id);
    if (!entry) return false;
    if (isRecord(overrides)) {
      const resolved = resolveSpatialInkStrokeOptions({ ...entry.options, ...overrides, last: true });
      entry.options = { ...resolved, last: true };
    } else {
      entry.options = { ...entry.options, last: true };
    }
    entry.complete = true;
    refresh(entry, true);
    if (activeId === id) activeId = null;
    return true;
  }

  function cancel(id) {
    const entry = entries.get(id);
    if (!entry) return false;
    if (entry.path.parentNode) entry.path.parentNode.removeChild(entry.path);
    entries.delete(id);
    const index = order.indexOf(id);
    if (index >= 0) order.splice(index, 1);
    if (activeId === id) activeId = null;
    return true;
  }

  function clear() {
    if (layer && layer.parentNode) layer.parentNode.removeChild(layer);
    layer = null;
    entries.clear();
    order.length = 0;
    activeId = null;
  }

  function state() {
    return {
      activeId,
      strokes: order.map((id) => {
        const entry = entries.get(id);
        return {
          id,
          pointCount: entry.points.length,
          complete: entry.complete,
          d: typeof entry.path.getAttribute === 'function' ? (entry.path.getAttribute('d') || '') : '',
        };
      }),
    };
  }

  return { begin, append, finish, cancel, clear, state };
}
