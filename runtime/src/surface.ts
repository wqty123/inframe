/**
 * P3 surface anchoring + paper-adaptive rendering helpers (issue #35).
 *
 * Pure, host-agnostic geometry/color logic: the Windows Layer 1 daemon supplies
 * the window snapshots (Z-order, visibility, client rects) via
 * `anchor/snapshot`; the host supplies RGB samples via `inframe.observe`.
 * Nothing here touches the desktop, so the safety rules (never float an
 * annotation above an unrelated window) are unit-testable.
 */
import type { PaintOp, PaperAdaptiveHint, Rect, WindowAnchor } from './types.js';

export type { WindowAnchor, PaperAdaptiveHint } from './types.js';

export interface WindowSurface {
  readonly hwnd: number;
  /** 0 = topmost visible top-level window in Z-order enumeration. */
  readonly zOrder: number;
  readonly visible: boolean;
  readonly minimized: boolean;
  /** Screen-space client rectangle. */
  readonly clientRect: Rect;
}

export interface SurfaceSnapshot {
  readonly foregroundHwnd: number;
  readonly windows: readonly WindowSurface[];
  /**
   * `on_foreground` (default): an anchored op is hidden unless its target
   * window is the foreground window (acceptance criterion 1).
   * `follow_surface`: show whenever the target still has an unoccluded area
   * (useful for always-on-top side panels that partially cover the target).
   */
  readonly policy?: 'on_foreground' | 'follow_surface';
}

export type RGB = readonly [number, number, number];

export interface PaperSample {
  readonly background: RGB;
  readonly margins: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };
  readonly fill?: RGB;
  readonly textColor?: RGB;
}

export interface PaperTheme {
  readonly background: string;
  readonly foreground: string;
  readonly border: string;
  readonly leader: string;
  readonly placement: 'left_margin' | 'right_margin' | 'inside';
  readonly contrastRatio: number;
}

type Upsert = Extract<PaintOp, { op: 'upsert' }>;

export function intersectRect(a: Rect, b: Rect): Rect | null {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width);
  const bottom = Math.min(a.y + a.height, b.y + b.height);
  if (right <= x || bottom <= y) return null;
  return { x, y, width: right - x, height: bottom - y };
}

/** Guillotine subtraction: returns disjoint rectangles covering `a \ b`. */
export function subtractRect(a: Rect, b: Rect): readonly Rect[] {
  const overlap = intersectRect(a, b);
  if (!overlap) return [a];
  const parts: Rect[] = [];
  const push = (r: Rect) => { if (r.width > 0 && r.height > 0) parts.push(r); };
  push({ x: a.x, y: a.y, width: overlap.x - a.x, height: a.height }); // left strip
  push({ x: overlap.x + overlap.width, y: a.y, width: a.x + a.width - (overlap.x + overlap.width), height: a.height }); // right strip
  push({ x: overlap.x, y: a.y, width: overlap.width, height: overlap.y - a.y }); // top strip
  push({ x: overlap.x, y: overlap.y + overlap.height, width: overlap.width, height: a.y + a.height - (overlap.y + overlap.height) }); // bottom strip
  return parts;
}

/** Subtracts every occluder from `target`, returning disjoint visible pieces. */
export function visibleRects(target: Rect, occluders: readonly Rect[]): readonly Rect[] {
  let pieces: Rect[] = [target];
  for (const occluder of occluders) {
    pieces = pieces.flatMap((piece) => subtractRect(piece, occluder));
  }
  return pieces.filter((r) => r.width > 0 && r.height > 0);
}

export function isSurfaceVisible(hwnd: number, snapshot: SurfaceSnapshot): boolean {
  const target = snapshot.windows.find((w) => w.hwnd === hwnd);
  if (!target || !target.visible || target.minimized || target.clientRect.width <= 0 || target.clientRect.height <= 0) {
    return false;
  }
  return (snapshot.policy ?? 'on_foreground') === 'follow_surface' || snapshot.foregroundHwnd === hwnd;
}

/** Converts an anchor in client px / normalized coordinates into screen space. */
export function resolveAnchoredRect(anchor: WindowAnchor, clientRect: Rect): Rect {
  const scrollV = anchor.scroll?.uiaScrollPercent ?? anchor.scroll?.docAnchor?.[1] ?? 0;
  const v = Number.isFinite(scrollV) ? scrollV : 0;
  if (anchor.space === 'client_px') {
    return {
      x: clientRect.x + anchor.rect.x,
      y: clientRect.y + anchor.rect.y - v * clientRect.height,
      width: anchor.rect.width,
      height: anchor.rect.height,
    };
  }
  return {
    x: clientRect.x + anchor.rect.x * clientRect.width,
    y: clientRect.y + anchor.rect.y * clientRect.height - v * clientRect.height,
    width: anchor.rect.width * clientRect.width,
    height: anchor.rect.height * clientRect.height,
  };
}

export interface ProjectedOps {
  readonly visible: readonly Upsert[];
  readonly hiddenIds: readonly string[];
}

/**
 * Projects anchored paint ops through a surface snapshot: absolute screen
 * rects clipped to the target's unoccluded region, one op per disjoint piece
 * (suffixed `#0`, `#1`, ... when clipped). Unanchored ops pass through.
 * When the target is not foreground / is minimized, anchored ops are hidden
 * and their ids are reported so the host can drop them within one frame.
 */
export function projectAnchoredPaintOps(
  ops: readonly Upsert[],
  snapshot: SurfaceSnapshot,
): ProjectedOps {
  const visible: Upsert[] = [];
  const hiddenIds: string[] = [];
  for (const op of ops) {
    if (!op.anchor) {
      visible.push(op);
      continue;
    }
    const target = snapshot.windows.find((w) => w.hwnd === op.anchor!.hwnd);
    if (!target || !isSurfaceVisible(target.hwnd, snapshot)) {
      hiddenIds.push(op.id);
      continue;
    }
    const anchored = resolveAnchoredRect(op.anchor, target.clientRect);
    const occluders = snapshot.windows
      .filter((w) => w.zOrder < target.zOrder && w.visible && !w.minimized)
      .map((w) => w.clientRect);
    const pieces = visibleRects(anchored, occluders);
    if (pieces.length === 0) {
      hiddenIds.push(op.id);
      continue;
    }
    pieces.forEach((rect, i) => {
      visible.push({
        ...op,
        id: pieces.length === 1 ? op.id : `${op.id}#${i}`,
        rect,
      });
    });
  }
  return { visible, hiddenIds };
}

// ---------------- paper-adaptive rendering ----------------

const clamp255 = (n: number) => Math.max(0, Math.min(255, Math.round(n)));

function channelLuminance(c: number): number {
  const v = c / 255;
  return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
}

export function relativeLuminance(rgb: RGB): number {
  return 0.2126 * channelLuminance(rgb[0]) + 0.7152 * channelLuminance(rgb[1]) + 0.0722 * channelLuminance(rgb[2]);
}

export function contrastRatio(a: RGB, b: RGB): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

const rgbCss = (c: RGB) => `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
const mix = (a: RGB, b: RGB, t: number): RGB => [
  clamp255(a[0] + (b[0] - a[0]) * t),
  clamp255(a[1] + (b[1] - a[1]) * t),
  clamp255(a[2] + (b[2] - a[2]) * t),
];

/** Chooses page-matched colors with WCAG AA contrast and a margin placement. */
export function derivePaperTheme(
  sample: PaperSample,
  contentSize: { readonly width: number; readonly height: number },
): PaperTheme {
  const bg = sample.background;
  const plateBase = sample.fill ?? bg;
  const darkText: RGB = [17, 24, 39];
  const lightText: RGB = [248, 250, 252];
  const candidate = sample.textColor ?? (relativeLuminance(plateBase) > 0.35 ? darkText : lightText);
  let fg = candidate;
  let ratio = contrastRatio(plateBase, fg);
  if (ratio < 4.5) {
    for (const fallback of [darkText, lightText, [0, 0, 0] as RGB, [255, 255, 255] as RGB]) {
      const r = contrastRatio(plateBase, fallback);
      if (r > ratio) { ratio = r; fg = fallback; }
    }
  }
  const placement = sample.margins.left >= contentSize.width + 12 && sample.margins.left >= sample.margins.right
    ? 'left_margin'
    : sample.margins.right >= contentSize.width + 12
      ? 'right_margin'
      : 'inside';
  const plate = sample.fill ?? mix(bg, fg, 0.06);
  return {
    background: rgbCss(plate),
    foreground: rgbCss(fg),
    border: rgbCss(mix(plate, fg, 0.28)),
    leader: `rgba(${fg[0]}, ${fg[1]}, ${fg[2]}, 0.45)`,
    placement,
    contrastRatio: Number(ratio.toFixed(2)),
  };
}

/** Places a content box in the sampled page margin (left/right), or inside. */
export function placeInMargin(
  anchorRect: Rect,
  size: { readonly width: number; readonly height: number },
  margins: PaperSample['margins'],
): Rect {
  if (margins.left >= size.width + 12 && margins.left >= margins.right) {
    return { x: anchorRect.x - margins.left + 8, y: anchorRect.y, width: size.width, height: size.height };
  }
  if (margins.right >= size.width + 12) {
    return { x: anchorRect.x + anchorRect.width + 8, y: anchorRect.y, width: size.width, height: size.height };
  }
  return { x: anchorRect.x, y: anchorRect.y + anchorRect.height + 8, width: size.width, height: size.height };
}

/** Averages a host-supplied RGB frame (row-major) in an 8px ring around `rect`. */
export function samplePaperBackground(
  rgb: Uint8Array,
  width: number,
  height: number,
  rect: Rect,
): RGB {
  const ring = 8;
  let r = 0, g = 0, b = 0, n = 0;
  const add = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= width || py >= height) return;
    const i = (py * width + px) * 3;
    if (i + 2 >= rgb.length) return;
    r += rgb[i]!; g += rgb[i + 1]!; b += rgb[i + 2]!; n++;
  };
  for (let x = rect.x - ring; x < rect.x + rect.width + ring; x++) {
    for (let y = rect.y - ring; y < rect.y + rect.height + ring; y++) {
      const inside = x >= rect.x && x < rect.x + rect.width && y >= rect.y && y < rect.y + rect.height;
      if (!inside) add(x, y);
    }
  }
  if (n === 0) return [255, 255, 255];
  return [clamp255(r / n), clamp255(g / n), clamp255(b / n)];
}

/** Measures uninterrupted background whitespace to the left/right of a region. */
export function estimateMargins(
  rgb: Uint8Array,
  width: number,
  height: number,
  rect: Rect,
  background: RGB,
  tolerance = 12,
): PaperSample['margins'] {
  const row = Math.min(height - 1, Math.max(0, Math.round(rect.y + rect.height / 2)));
  const near = (x: number) => {
    const i = (row * width + x) * 3;
    if (i + 2 >= rgb.length) return false;
    return Math.abs(rgb[i]! - background[0]) <= tolerance
      && Math.abs(rgb[i + 1]! - background[1]) <= tolerance
      && Math.abs(rgb[i + 2]! - background[2]) <= tolerance;
  };
  let left = 0;
  for (let x = rect.x - 1; x >= 0 && near(x); x--) left++;
  let right = 0;
  for (let x = rect.x + rect.width; x < width && near(x); x++) right++;
  return { left, right, top: Math.max(0, rect.y), bottom: Math.max(0, height - rect.y - rect.height) };
}
