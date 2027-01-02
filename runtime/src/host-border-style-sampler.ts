/**
 * #374: generic host border & background-color sampler for annotating a DOM target.
 *
 * Reads computed style + the ancestor chain and produces a plain, JSON-safe
 * description that can drive both the existing OKLCH contrast solver and
 * declarative annotation anchor descriptors. No dependencies, no DOM writes.
 */
import type { Rect } from './types.js';
import type { PerceptualBackground, PerceptualGradientStop } from './perceptual-contrast.js';

export const HOST_BORDER_STYLE_SAMPLER_PROTOCOL = 'newtype.host-border-style-sampler.v1' as const;
export const HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB = [255, 255, 255] as const;
export const HOST_BORDER_STYLE_DEFAULT_GRADIENT_SAMPLES = 9;

export type HostBorderSide = 'top' | 'right' | 'bottom' | 'left';
export type HostCornerName = 'topLeft' | 'topRight' | 'bottomRight' | 'bottomLeft';
export type HostRgb = readonly [number, number, number];
export interface HostPoint { readonly x: number; readonly y: number; }
export interface HostColorSample { readonly css: string; readonly rgb: HostRgb; readonly alpha: number; }
export type HostSideNumberMap = Readonly<Record<HostBorderSide, number>>;
export type HostSideStringMap = Readonly<Record<HostBorderSide, string>>;
export interface HostBorderSideSample {
  readonly side: HostBorderSide;
  readonly widthPx: number;
  readonly style: string;
  readonly color: HostColorSample | null;
  readonly visible: boolean;
}
export interface HostCornerRadii {
  readonly topLeft: HostPoint; readonly topRight: HostPoint;
  readonly bottomRight: HostPoint; readonly bottomLeft: HostPoint;
}
export interface HostCornerGeometry {
  readonly corner: HostCornerName;
  readonly radiusX: number; readonly radiusY: number;
  readonly rounded: boolean;
  /** Ellipse center of this border-radius corner. */
  readonly center: HostPoint;
  /** Midpoint of the rounded corner arc (a safe visual corner anchor). */
  readonly midPoint: HostPoint;
}
export interface HostBorderSample {
  readonly box: Rect;
  readonly paddingBox: Rect;
  readonly contentBox: Rect;
  readonly padding: HostSideNumberMap;
  readonly widths: HostSideNumberMap;
  readonly effectiveWidths: HostSideNumberMap;
  readonly styles: HostSideStringMap;
  readonly colors: Readonly<Record<HostBorderSide, HostColorSample | null>>;
  readonly sides: readonly HostBorderSideSample[];
  readonly visibleSides: readonly HostBorderSide[];
  readonly visible: boolean;
  readonly visibleColor: HostColorSample | null;
  readonly visibleColors: readonly HostColorSample[];
  readonly mixed: boolean;
  readonly radius: HostCornerRadii;
  readonly corners: readonly HostCornerGeometry[];
  readonly contour: readonly HostPoint[];
  readonly hasRadius: boolean;
  readonly roundedNormalized: boolean;
  readonly borderImageSource: string | null;
  readonly axisAlignedBorderBox: true;
}
export interface HostBackgroundLayer {
  readonly depth: number;
  readonly backgroundColor: HostColorSample | null;
  readonly backgroundImage: string;
  readonly gradientStops: readonly HostGradientStop[] | null;
  readonly contribution: 'solid' | 'alpha' | 'gradient' | 'ignored';
}
export interface HostGradientStop { readonly rgb: HostRgb; readonly alpha: number; readonly at?: number; readonly css?: string; }
export interface HostBackgroundSample {
  readonly kind: 'solid' | 'composited' | 'transparent-fallback' | 'gradient-fallback';
  readonly opaque: boolean;
  readonly opaqueRgb: HostRgb | null;
  readonly rgba: readonly [number, number, number, number] | null;
  readonly contrastBackground: PerceptualBackground;
  readonly layers: readonly HostBackgroundLayer[];
  readonly fallback: 'none' | 'canvas-default' | 'gradient';
  readonly gradientStops: readonly HostGradientStop[] | null;
}
export interface HostTextLineSample {
  readonly rect: Rect;
  readonly baselineY: number;
  readonly fontSizePx: number;
  readonly lineHeightPx: number;
  readonly text: string;
  readonly baselineMethod: 'provided' | 'font-metrics-estimate';
}
export interface HostAnnotationAnchorDescriptor {
  readonly protocol: typeof HOST_BORDER_STYLE_SAMPLER_PROTOCOL;
  readonly kind: 'bordered-box' | 'text-line' | 'fallback-rect';
  readonly tagName: string | null;
  readonly elementId: string | null;
  readonly rect: Rect;
  readonly borderBox: Rect;
  readonly fallbackRect: Rect;
  readonly lineBox: Rect | null;
  readonly baselineY: number | null;
  readonly center: HostPoint;
  readonly edgeMidpoints: Readonly<Record<HostBorderSide, HostPoint>>;
  readonly cornerRadii: HostCornerRadii | null;
  readonly corners: readonly HostCornerGeometry[];
  readonly fallbackUsed: boolean;
}
export interface HostBorderStyleSample {
  readonly protocol: typeof HOST_BORDER_STYLE_SAMPLER_PROTOCOL;
  readonly element: { readonly tagName: string | null; readonly id: string | null; readonly className: string | null };
  readonly viewport: { readonly width: number; readonly height: number } | null;
  readonly borderBox: Rect;
  readonly border: HostBorderSample;
  readonly background: HostBackgroundSample;
  readonly contrastBackground: PerceptualBackground;
  readonly textColor: HostColorSample | null;
  readonly textLine: HostTextLineSample | null;
  readonly anchor: HostAnnotationAnchorDescriptor;
}
export interface HostComputedStyleLike { getPropertyValue(property: string): string; }
export interface HostBorderStyleComputedInput {
  readonly style: HostComputedStyleLike;
  readonly rect: Rect;
  /** Nearest ancestor first (parent, grandparent, ...). */
  readonly ancestors?: readonly HostComputedStyleLike[];
  readonly lineBoxes?: readonly HostLineBoxInput[];
  readonly element?: { readonly tagName?: string | null; readonly id?: string | null; readonly className?: string | null };
  readonly viewport?: { readonly width: number; readonly height: number };
  readonly fallbackBackgroundRgb?: HostRgb;
  readonly gradientSampleCount?: number;
  readonly maxAncestorDepth?: number;
}
export interface HostLineBoxInput { readonly rect: Rect; readonly text?: string; readonly baselineY?: number; }
export interface HostBorderStyleSamplerOptions {
  readonly fallbackBackgroundRgb?: HostRgb;
  readonly gradientSampleCount?: number;
  readonly maxAncestorDepth?: number;
  readonly includeTextLine?: boolean;
  readonly viewport?: { readonly width: number; readonly height: number };
}

const SIDES: readonly HostBorderSide[] = ['top', 'right', 'bottom', 'left'];
const CORNERS: readonly HostCornerName[] = ['topLeft', 'topRight', 'bottomRight', 'bottomLeft'];
const NAMED_COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
  black: [0, 0, 0], white: [255, 255, 255], red: [255, 0, 0], green: [0, 128, 0], lime: [0, 255, 0],
  blue: [0, 0, 255], yellow: [255, 255, 0], gray: [128, 128, 128], grey: [128, 128, 128],
  silver: [192, 192, 192], maroon: [128, 0, 0], navy: [0, 0, 128], teal: [0, 128, 128],
  orange: [255, 165, 0], purple: [128, 0, 128], transparent: [0, 0, 0],
};

function finite(value: unknown): value is number { return typeof value === 'number' && Number.isFinite(value); }
function clamp(value: number, min: number, max: number): number { return Math.min(max, Math.max(min, value)); }
function round(value: number, digits = 3): number { const m = 10 ** digits; return Math.round(value * m) / m; }
function positive(value: unknown): number { return finite(value) ? Math.max(0, value) : 0; }
function nonNegativeRect(rect: Rect): Rect { return { x: rect.x, y: rect.y, width: positive(rect.width), height: positive(rect.height) }; }
function cssRgb(rgb: HostRgb, alpha = 1): string { const c = (v: number) => Math.round(clamp(v, 0, 255)); return alpha >= 1 ? 'rgb(' + c(rgb[0]) + ', ' + c(rgb[1]) + ', ' + c(rgb[2]) + ')' : 'rgba(' + c(rgb[0]) + ', ' + c(rgb[1]) + ', ' + c(rgb[2]) + ', ' + round(alpha, 4) + ')'; }

/** Parse a computed CSS color (rgb/rgba, color(srgb), hex or basic named color). */
export function parseHostCssColor(value: string | null | undefined): HostColorSample | null {
  if (typeof value !== 'string') return null;
  const css = value.trim();
  if (css.length === 0) return null;
  const low = css.toLowerCase();
  if (low === 'transparent') return { css, rgb: [0, 0, 0], alpha: 0 };
  if (NAMED_COLORS[low]) return { css, rgb: [...NAMED_COLORS[low]!], alpha: 1 };
  if (low.startsWith('#')) {
    const hex = low.slice(1);
    if (!/^[0-9a-f]{3,8}$/.test(hex)) return null;
    if (hex.length !== 3 && hex.length !== 4 && hex.length !== 6 && hex.length !== 8) return null;
    const short = hex.length <= 4;
    const parts: number[] = [];
    const step = short ? 1 : 2;
    for (let i = 0; i < hex.length; i += step) parts.push(parseInt(short ? hex[i]! + hex[i]! : hex.slice(i, i + 2), 16));
    const alpha = parts.length === 4 ? parts[3]! / 255 : 1;
    return { css, rgb: [parts[0]!, parts[1]!, parts[2]!], alpha: round(alpha, 6) };
  }
  const fn = /^([a-z]+)\((.*)\)$/i.exec(css);
  if (!fn) return null;
  const name = fn[1]!.toLowerCase();
  const body = fn[2]!.trim();
  if (name === 'rgb' || name === 'rgba') {
    let alpha = 1; let colorText = body;
    const slash = body.indexOf('/');
    if (slash >= 0) { colorText = body.slice(0, slash).trim(); alpha = parseAlphaToken(body.slice(slash + 1)); }
    else if (body.includes(',')) { const commas = body.split(',').map((x) => x.trim()); if (commas.length === 4) { alpha = parseAlphaToken(commas.pop()!); colorText = commas.join(' '); } }
    const tokens = colorText.split(/[\s,]+/).filter(Boolean);
    if (tokens.length !== 3) return null;
    const rgb = tokens.map((token) => parseRgbToken(token));
    if (rgb.some((x) => x === null)) return null;
    return { css, rgb: [rgb[0]!, rgb[1]!, rgb[2]!], alpha };
  }
  if (name === 'color') {
    const m = /^srgb\s+(.+)$/i.exec(body);
    if (!m) return null;
    let alpha = 1; let colorText = m[1]!.trim();
    const slash = colorText.indexOf('/');
    if (slash >= 0) { alpha = parseAlphaToken(colorText.slice(slash + 1)); colorText = colorText.slice(0, slash).trim(); }
    const tokens = colorText.split(/\s+/).filter(Boolean);
    if (tokens.length !== 3) return null;
    const rgb: number[] = [];
    for (const token of tokens) { const n = token.endsWith('%') ? Number(token.slice(0, -1)) / 100 : Number(token); if (!finite(n)) return null; rgb.push(round(clamp(n, 0, 1) * 255)); }
    return { css, rgb: [rgb[0]!, rgb[1]!, rgb[2]!], alpha };
  }
  return null;
}

function parseAlphaToken(token: string): number {
  const t = token.trim(); const n = Number(t.endsWith('%') ? Number(t.slice(0, -1)) / 100 : t);
  return finite(n) ? clamp(n, 0, 1) : 1;
}
function parseRgbToken(token: string): number | null {
  const t = token.trim();
  const n = t.endsWith('%') ? Number(t.slice(0, -1)) * 2.55 : Number(t);
  if (!finite(n)) return null;
  return round(clamp(n, 0, 255));
}

/** Alpha-over compositing in sRGB byte space (standard CSS source-over). */
export function compositeHostColors(top: HostColorSample, bottom: HostColorSample): HostColorSample {
  const alpha = top.alpha + bottom.alpha * (1 - top.alpha);
  if (alpha <= 0) return { css: 'rgba(0, 0, 0, 0)', rgb: [0, 0, 0], alpha: 0 };
  const channel = (i: number) => (top.rgb[i]! * top.alpha + bottom.rgb[i]! * bottom.alpha * (1 - top.alpha)) / alpha;
  const rgb: HostRgb = [round(channel(0)), round(channel(1)), round(channel(2))];
  return { css: cssRgb(rgb, alpha), rgb, alpha: round(alpha, 6) };
}

function parseLengthPx(value: string, basis: number): number {
  const text = value.trim().toLowerCase();
  if (!text || text === 'auto' || text === 'normal' || text === 'initial' || text === 'unset') return 0;
  if (text === 'thin') return 1; if (text === 'medium') return 3; if (text === 'thick') return 5;
  const number = Number.parseFloat(text);
  if (!finite(number)) return 0;
  if (text.endsWith('%')) return Math.max(0, (number / 100) * basis);
  if (text.endsWith('px')) return Math.max(0, number);
  if (text.endsWith('rem') || text.endsWith('em')) return Math.max(0, number * 16);
  return Math.max(0, number);
}

function parseRadiusPair(value: string, width: number, height: number): HostPoint {
  const pieces = value.trim().split(/\s+/).filter(Boolean);
  const first = pieces[0] ?? '0'; const second = pieces[1] ?? first;
  return { x: parseLengthPx(first, width), y: parseLengthPx(second, height) };
}

function parsePxOrZero(value: string): number { return parseLengthPx(value, 0); }

function readStyle(style: HostComputedStyleLike, name: string): string {
  try { const value = style.getPropertyValue(name); return typeof value === 'string' ? value.trim() : ''; } catch { return ''; }
}

function radiusFromStyle(style: HostComputedStyleLike, width: number, height: number): { radius: HostCornerRadii; normalized: boolean } {
  const raw: Record<HostCornerName, HostPoint> = {
    topLeft: parseRadiusPair(readStyle(style, 'border-top-left-radius') || '0', width, height),
    topRight: parseRadiusPair(readStyle(style, 'border-top-right-radius') || '0', width, height),
    bottomRight: parseRadiusPair(readStyle(style, 'border-bottom-right-radius') || '0', width, height),
    bottomLeft: parseRadiusPair(readStyle(style, 'border-bottom-left-radius') || '0', width, height),
  };
  let normalized = false;
  const sumX = raw.topLeft.x + raw.topRight.x; const sumX2 = raw.bottomLeft.x + raw.bottomRight.x;
  const sumY = raw.topLeft.y + raw.bottomLeft.y; const sumY2 = raw.topRight.y + raw.bottomRight.y;
  let scaleX = 1; let scaleY = 1;
  if (sumX > width && sumX > 0) scaleX = Math.min(scaleX, width / sumX);
  if (sumX2 > width && sumX2 > 0) scaleX = Math.min(scaleX, width / sumX2);
  if (sumY > height && sumY > 0) scaleY = Math.min(scaleY, height / sumY);
  if (sumY2 > height && sumY2 > 0) scaleY = Math.min(scaleY, height / sumY2);
  if (scaleX < 1 || scaleY < 1) normalized = true;
  const r = (p: HostPoint): HostPoint => ({ x: round(p.x * scaleX), y: round(p.y * scaleY) });
  return { radius: { topLeft: r(raw.topLeft), topRight: r(raw.topRight), bottomRight: r(raw.bottomRight), bottomLeft: r(raw.bottomLeft) }, normalized };
}

function contourOf(box: Rect, radius: HostCornerRadii): HostPoint[] {
  const corners: Array<{ cx: number; cy: number; rx: number; ry: number; start: number; end: number; sharp: HostPoint }> = [
    { cx: box.x + radius.topLeft.x, cy: box.y + radius.topLeft.y, rx: radius.topLeft.x, ry: radius.topLeft.y, start: 180, end: 270, sharp: { x: box.x, y: box.y } },
    { cx: box.x + box.width - radius.topRight.x, cy: box.y + radius.topRight.y, rx: radius.topRight.x, ry: radius.topRight.y, start: 270, end: 360, sharp: { x: box.x + box.width, y: box.y } },
    { cx: box.x + box.width - radius.bottomRight.x, cy: box.y + box.height - radius.bottomRight.y, rx: radius.bottomRight.x, ry: radius.bottomRight.y, start: 0, end: 90, sharp: { x: box.x + box.width, y: box.y + box.height } },
    { cx: box.x + radius.bottomLeft.x, cy: box.y + box.height - radius.bottomLeft.y, rx: radius.bottomLeft.x, ry: radius.bottomLeft.y, start: 90, end: 180, sharp: { x: box.x, y: box.y + box.height } },
  ];
  const points: HostPoint[] = [];
  for (const corner of corners) {
    if (corner.rx <= 0 || corner.ry <= 0) { points.push({ x: round(corner.sharp.x), y: round(corner.sharp.y) }); continue; }
    for (let step = 0; step <= 4; step += 1) {
      const angle = ((corner.start + ((corner.end - corner.start) * step) / 4) * Math.PI) / 180;
      points.push({ x: round(corner.cx + corner.rx * Math.cos(angle)), y: round(corner.cy + corner.ry * Math.sin(angle)) });
    }
  }
  return points;
}

function cornerGeometry(box: Rect, radius: HostCornerRadii, corners: readonly HostCornerName[] = CORNERS): HostCornerGeometry[] {
  return corners.map((corner) => {
    const r = radius[corner];
    const cx = corner === 'topLeft' || corner === 'bottomLeft' ? box.x + r.x : box.x + box.width - r.x;
    const cy = corner === 'topLeft' || corner === 'topRight' ? box.y + r.y : box.y + box.height - r.y;
    const mid = corner === 'topLeft' ? 225 : corner === 'topRight' ? 315 : corner === 'bottomRight' ? 45 : 135;
    const rounded = r.x > 0 || r.y > 0;
    const angle = (mid * Math.PI) / 180;
    const midPoint = rounded ? { x: round(cx + r.x * Math.cos(angle)), y: round(cy + r.y * Math.sin(angle)) } : { x: round(cx), y: round(cy) };
    return { corner, radiusX: r.x, radiusY: r.y, rounded, center: { x: round(cx), y: round(cy) }, midPoint };
  });
}
function splitTopLevel(value: string, delimiter = ','): string[] {
  const parts: string[] = []; let depth = 0; let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]!;
    if (ch === '(') depth += 1; else if (ch === ')') depth -= 1;
    else if (ch === delimiter && depth === 0) { parts.push(value.slice(start, i)); start = i + 1; }
  }
  parts.push(value.slice(start)); return parts;
}

/** Parse a CSS linear/radial gradient into bounded colour stops (computed-style independent). */
export function parseHostCssGradient(value: string, fallbackRgb: HostRgb = HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB): HostGradientStop[] | null {
  if (typeof value !== 'string') return null;
  const match = /((?:repeating-)?(?:linear|radial|conic)-gradient)\s*\(/i.exec(value);
  if (!match) return null;
  const open = match.index + match[0].length - 1; let depth = 0; let close = -1;
  for (let i = open; i < value.length; i += 1) { const ch = value[i]!; if (ch === '(') depth += 1; else if (ch === ')') { depth -= 1; if (depth === 0) { close = i; break; } } }
  if (close < 0) return null;
  const args = splitTopLevel(value.slice(open + 1, close));
  const stops: HostGradientStop[] = [];
  for (const rawArg of args) {
    const arg = rawArg.trim(); if (!arg) continue;
    const colorMatch = /^(rgba?\([^)]*\)|color\([^)]*\)|#[0-9a-fA-F]{3,8}|[a-zA-Z]+)([\s\S]*)$/.exec(arg);
    if (!colorMatch) continue;
    const parsed = parseHostCssColor(colorMatch[1]);
    if (!parsed) continue;
    const rest = colorMatch[2]!;
    const percentages = [...rest.matchAll(/(-?\d+(?:\.\d+)?)%/g)].map((m) => clamp(Number(m[1]) / 100, 0, 1));
    if (percentages.length === 0) stops.push({ rgb: parsed.rgb, alpha: parsed.alpha, css: parsed.css });
    else for (const at of percentages) stops.push({ rgb: parsed.rgb, alpha: parsed.alpha, at, css: parsed.css });
  }
  if (stops.length === 0) return null;
  if (stops.length === 1) stops.push({ ...stops[0]!, at: 1 });
  const normalized = stops.map((stop, index) => ({
    ...stop, ...(stop.at === undefined ? { at: stops.length <= 1 ? 0 : index / (stops.length - 1) } : {}),
  }));
  return normalized.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
}

function fallbackHostColor(rgb: HostRgb): HostColorSample { return { css: cssRgb(rgb), rgb: [rgb[0], rgb[1], rgb[2]], alpha: 1 }; }
function normalizeFallbackRgb(value: HostRgb | undefined): HostRgb {
  if (!Array.isArray(value) || value.length !== 3) return HOST_BORDER_STYLE_DEFAULT_CANVAS_RGB;
  return [clamp(Number(value[0]) || 0, 0, 255), clamp(Number(value[1]) || 0, 0, 255), clamp(Number(value[2]) || 0, 0, 255)];
}

function backgroundFromStyles(styles: readonly HostComputedStyleLike[], fallbackRgb: HostRgb, gradientSampleCount: number): HostBackgroundSample {
  const recs = styles.map((style, depth) => {
    const bg = parseHostCssColor(readStyle(style, 'background-color'));
    const image = readStyle(style, 'background-image') || 'none';
    const stops = image !== 'none' ? parseHostCssGradient(image, fallbackRgb) : null;
    return { depth, style, bg, image, stops, hasImage: image !== 'none' };
  });
  let boundary = -1; let gradientIndex = -1;
  for (let i = 0; i < recs.length; i += 1) {
    const rec = recs[i]!;
    if (rec.hasImage) { gradientIndex = i; break; }
    if (rec.bg !== null && rec.bg.alpha >= 1) { boundary = i; break; }
  }
  if (gradientIndex >= 0) {
    const rec = recs[gradientIndex]!;
    const base = rec.bg ? compositeHostColors(rec.bg, fallbackHostColor(fallbackRgb)) : fallbackHostColor(fallbackRgb);
    const baseOpaque = base.alpha >= 1 ? base : compositeHostColors(base, fallbackHostColor(fallbackRgb));
    let upper: HostColorSample | null = null;
    for (let i = gradientIndex - 1; i >= 0; i -= 1) { const bg = recs[i]!.bg; if (bg && bg.alpha > 0) upper = upper ? compositeHostColors(bg, upper) : bg; }
    const flattened: HostGradientStop[] = rec.stops ? rec.stops.map((stop) => {
      const c = compositeHostColors({ css: cssRgb(stop.rgb, stop.alpha), rgb: stop.rgb, alpha: stop.alpha }, baseOpaque);
      const fg = upper ? compositeHostColors(upper, c) : c;
      return { rgb: fg.rgb, alpha: 1, ...(stop.at !== undefined ? { at: stop.at } : {}), css: fg.css };
    }) : [];
    const layers = recs.slice(0, gradientIndex + 1).map((r) => ({ depth: r.depth, backgroundColor: r.bg, backgroundImage: r.image, gradientStops: r.stops, contribution: r.depth === gradientIndex ? 'gradient' as const : (r.bg && r.bg.alpha > 0 ? 'alpha' as const : 'ignored' as const) }));
    const contrastBackground: PerceptualBackground = flattened.length >= 2
      ? { kind: 'gradient', stops: flattened.map((stop) => ({ rgb: stop.rgb, ...(stop.at !== undefined ? { at: stop.at } : {}) })), sampleCount: gradientSampleCount }
      : fallbackHostColor(fallbackRgb).rgb;
    return { kind: 'gradient-fallback', opaque: false, opaqueRgb: null, rgba: null, contrastBackground, layers, fallback: 'gradient', gradientStops: flattened.length > 0 ? flattened : null };
  }
  if (boundary >= 0) {
    let acc: HostColorSample = recs[boundary]!.bg!;
    let changed = false;
    for (let i = boundary - 1; i >= 0; i -= 1) { const bg = recs[i]!.bg; if (bg && bg.alpha > 0) { acc = compositeHostColors(bg, acc); changed = true; } }
    const layers = recs.slice(0, boundary + 1).map((r) => ({ depth: r.depth, backgroundColor: r.bg, backgroundImage: r.image, gradientStops: r.stops, contribution: r.depth === boundary ? 'solid' as const : (r.bg && r.bg.alpha > 0 ? 'alpha' as const : 'ignored' as const) }));
    return { kind: changed ? 'composited' : 'solid', opaque: true, opaqueRgb: acc.rgb, rgba: [acc.rgb[0], acc.rgb[1], acc.rgb[2], acc.alpha], contrastBackground: acc.rgb, layers, fallback: 'none', gradientStops: null };
  }
  let acc: HostColorSample | null = null;
  for (let i = recs.length - 1; i >= 0; i -= 1) { const bg = recs[i]!.bg; if (bg && bg.alpha > 0) acc = acc ? compositeHostColors(bg, acc) : bg; }
  const fallback = fallbackHostColor(fallbackRgb);
  const effective = acc === null ? fallback : (acc.alpha >= 1 ? acc : compositeHostColors(acc, fallback));
  const layers = recs.map((r) => ({ depth: r.depth, backgroundColor: r.bg, backgroundImage: r.image, gradientStops: r.stops, contribution: r.bg && r.bg.alpha > 0 ? 'alpha' as const : 'ignored' as const }));
  return { kind: 'transparent-fallback', opaque: true, opaqueRgb: effective.rgb, rgba: [effective.rgb[0], effective.rgb[1], effective.rgb[2], effective.alpha], contrastBackground: effective.rgb, layers, fallback: 'canvas-default', gradientStops: null };
}

function firstLineSample(style: HostComputedStyleLike, lineBoxes: readonly HostLineBoxInput[] | undefined): HostTextLineSample | null {
  if (!Array.isArray(lineBoxes) || lineBoxes.length === 0) return null;
  const sorted = [...lineBoxes].map((line) => ({ ...line, rect: nonNegativeRect(line.rect) })).sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));
  const line = sorted[0]!;
  const fontSizePx = parseLengthPx(readStyle(style, 'font-size'), 16) || 16;
  const cssLineHeight = readStyle(style, 'line-height');
  const parsedLineHeight = parseLengthPx(cssLineHeight, fontSizePx);
  const lineHeightPx = parsedLineHeight > 0 ? parsedLineHeight : (line.rect.height > 0 ? line.rect.height : fontSizePx * 1.2);
  const providedBaseline = finite(line.baselineY);
  const baselineY = providedBaseline ? line.baselineY! : round(clamp(line.rect.y + Math.max(0, (lineHeightPx - fontSizePx) / 2) + fontSizePx * 0.8, line.rect.y, line.rect.y + line.rect.height));
  return { rect: line.rect, baselineY: round(baselineY), fontSizePx: round(fontSizePx), lineHeightPx: round(lineHeightPx), text: (line.text ?? '').trim(), baselineMethod: providedBaseline ? 'provided' : 'font-metrics-estimate' };
}

function anchorFrom(border: HostBorderSample, borderBox: Rect, textLine: HostTextLineSample | null, element: { tagName?: string | null; id?: string | null }): HostAnnotationAnchorDescriptor {
  const kind: HostAnnotationAnchorDescriptor['kind'] = border.visible ? 'bordered-box' : (textLine ? 'text-line' : 'fallback-rect');
  const rect: Rect = kind === 'bordered-box' ? borderBox : (kind === 'text-line' && textLine ? textLine.rect : borderBox);
  const anchorCenter: HostPoint = { x: round(rect.x + rect.width / 2), y: round(rect.y + rect.height / 2) };
  const mid = (side: HostBorderSide): HostPoint => side === 'top' ? { x: anchorCenter.x, y: round(rect.y) } : side === 'right' ? { x: round(rect.x + rect.width), y: anchorCenter.y } : side === 'bottom' ? { x: anchorCenter.x, y: round(rect.y + rect.height) } : { x: round(rect.x), y: anchorCenter.y };
  return {
    protocol: HOST_BORDER_STYLE_SAMPLER_PROTOCOL, kind, tagName: element.tagName ?? null, elementId: element.id ?? null,
    rect: { ...rect }, borderBox: { ...borderBox }, fallbackRect: { ...borderBox }, lineBox: textLine ? { ...textLine.rect } : null,
    baselineY: textLine ? textLine.baselineY : null, center: anchorCenter,
    edgeMidpoints: { top: mid('top'), right: mid('right'), bottom: mid('bottom'), left: mid('left') },
    cornerRadii: kind === 'bordered-box' ? border.radius : null, corners: kind === 'bordered-box' ? border.corners : [],
    fallbackUsed: kind === 'fallback-rect',
  };
}

export function sampleHostBorderStyleFromComputed(input: HostBorderStyleComputedInput): HostBorderStyleSample | null {
  if (!input || typeof input !== 'object' || !input.style || !input.rect) return null;
  const box = nonNegativeRect(input.rect);
  const style = input.style;
  const borderWidths = Object.fromEntries(SIDES.map((side) => [side, parsePxOrZero(readStyle(style, 'border-' + side + '-width'))])) as Record<HostBorderSide, number>;
  const borderStyles = Object.fromEntries(SIDES.map((side) => [side, (readStyle(style, 'border-' + side + '-style') || 'none').toLowerCase()])) as Record<HostBorderSide, string>;
  const borderColors = Object.fromEntries(SIDES.map((side) => [side, parseHostCssColor(readStyle(style, 'border-' + side + '-color'))])) as Record<HostBorderSide, HostColorSample | null>;
  const sides: HostBorderSideSample[] = SIDES.map((side) => {
    const widthPx = round(borderWidths[side]); const borderStyle = borderStyles[side];
    const color = borderColors[side];
    const visible = widthPx > 0 && borderStyle !== 'none' && borderStyle !== 'hidden' && !!color && color.alpha > 0;
    return { side, widthPx, style: borderStyle, color, visible };
  });
  const visibleSides = sides.filter((side) => side.visible).map((side) => side.side);
  const effective = Object.fromEntries(SIDES.map((side) => [side, sides.find((s) => s.side === side)!.visible ? sides.find((s) => s.side === side)!.widthPx : 0])) as Record<HostBorderSide, number>;
  const padding = Object.fromEntries(SIDES.map((side) => [side, parsePxOrZero(readStyle(style, 'padding-' + side))])) as Record<HostBorderSide, number>;
  // The border box always reserves the computed per-side border width, even when its color is transparent; `effectiveWidths` only describes visibly painted border thickness.
  const paddingBox: Rect = { x: box.x + borderWidths.left, y: box.y + borderWidths.top, width: Math.max(0, box.width - borderWidths.left - borderWidths.right), height: Math.max(0, box.height - borderWidths.top - borderWidths.bottom) };
  const contentBox: Rect = { x: paddingBox.x + padding.left, y: paddingBox.y + padding.top, width: Math.max(0, paddingBox.width - padding.left - padding.right), height: Math.max(0, paddingBox.height - padding.top - padding.bottom) };
  const radiusInfo = radiusFromStyle(style, box.width, box.height);
  const corners = cornerGeometry(box, radiusInfo.radius);
  const visibleColorsRaw = sides.filter((s) => s.visible && s.color).map((s) => s.color!);
  const uniqueColors = new Map<string, HostColorSample>(); for (const c of visibleColorsRaw) uniqueColors.set(c.css, c);
  const visibleColors = [...uniqueColors.values()];
  const visibleColor = sides.find((s) => s.visible && s.color)?.color ?? null;
  const styleSignature = new Set(visibleSides.map((side) => borderStyles[side] + '/' + borderWidths[side] + '/' + (borderColors[side]?.css ?? '')));
  const border: HostBorderSample = {
    box: { ...box }, paddingBox, contentBox, padding, widths: borderWidths, effectiveWidths: effective, styles: borderStyles, colors: borderColors,
    sides, visibleSides, visible: visibleSides.length > 0, visibleColor, visibleColors, mixed: styleSignature.size > 1,
    radius: radiusInfo.radius, corners, contour: contourOf(box, radiusInfo.radius), hasRadius: CORNERS.some((c) => radiusInfo.radius[c].x > 0 || radiusInfo.radius[c].y > 0),
    roundedNormalized: radiusInfo.normalized, borderImageSource: (() => { const v = readStyle(style, 'border-image-source'); return v && v !== 'none' ? v : null; })(), axisAlignedBorderBox: true,
  };
  const fallbackRgb = normalizeFallbackRgb(input.fallbackBackgroundRgb);
  const gradientSampleCount = clamp(Math.trunc(input.gradientSampleCount ?? HOST_BORDER_STYLE_DEFAULT_GRADIENT_SAMPLES), 2, 64);
  const chain: HostComputedStyleLike[] = [style, ...(input.ancestors ?? []).slice(0, Math.max(0, input.maxAncestorDepth ?? 64))];
  const background = backgroundFromStyles(chain, fallbackRgb, gradientSampleCount);
  const textLine = firstLineSample(style, input.lineBoxes);
  const element = { tagName: input.element?.tagName?.toLowerCase() ?? null, id: input.element?.id ?? null, className: input.element?.className ?? null };
  const anchor = anchorFrom(border, box, textLine, element);
  const textColor = parseHostCssColor(readStyle(style, 'color'));
  return { protocol: HOST_BORDER_STYLE_SAMPLER_PROTOCOL, element, viewport: input.viewport ?? null, borderBox: { ...box }, border, background, contrastBackground: background.contrastBackground, textColor, textLine, anchor };
}
function lineBoxesFromDom(target: Element): HostLineBoxInput[] {
  const doc = target.ownerDocument;
  if (!doc || typeof doc.createTreeWalker !== 'function' || typeof doc.createRange !== 'function') return [];
  const lines: HostLineBoxInput[] = [];
  try {
    const walker = doc.createTreeWalker(target, 4);
    let node: Node | null = walker.nextNode();
    while (node && lines.length < 64) {
      const text = (node.nodeValue || '').trim();
      if (text.length > 0) {
        const range = doc.createRange(); range.selectNodeContents(node);
        const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
        for (const rect of rects) {
          if (lines.length >= 64) break;
          lines.push({ rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height }, text: text.slice(0, 300) });
        }
      }
      node = walker.nextNode();
    }
  } catch { /* Range geometry is best-effort; element border-box remains the fallback anchor. */ }
  return lines.sort((a, b) => (a.rect.y - b.rect.y) || (a.rect.x - b.rect.x));
}

/** DOM entry point: read computed style + ancestor chain + line boxes for any element. */
export function sampleHostBorderStyle(target: Element, options: HostBorderStyleSamplerOptions = {}): HostBorderStyleSample | null {
  if (!target || typeof target.getBoundingClientRect !== 'function' || !target.ownerDocument) return null;
  const win = target.ownerDocument.defaultView;
  if (!win || typeof win.getComputedStyle !== 'function') return null;
  let style: CSSStyleDeclaration;
  try { style = win.getComputedStyle(target); } catch { return null; }
  const rect = target.getBoundingClientRect();
  const ancestorStyles: CSSStyleDeclaration[] = [];
  const maxDepth = Math.max(0, Math.min(4096, Math.trunc(options.maxAncestorDepth ?? 64)));
  let parent: Element | null = target.parentElement;
  while (parent && ancestorStyles.length < maxDepth) {
    try { ancestorStyles.push(win.getComputedStyle(parent)); } catch { break; }
    parent = parent.parentElement;
  }
  const view = options.viewport ?? { width: win.innerWidth, height: win.innerHeight };
  const lineBoxes = options.includeTextLine === false ? undefined : lineBoxesFromDom(target);
  const className = typeof target.className === 'string' ? target.className : (target.getAttribute('class') ?? null);
  return sampleHostBorderStyleFromComputed({
    style, rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    ancestors: ancestorStyles, lineBoxes, viewport: { width: positive(view.width), height: positive(view.height) },
    element: { tagName: target.tagName || null, id: target.id || null, className },
    ...(options.fallbackBackgroundRgb !== undefined ? { fallbackBackgroundRgb: options.fallbackBackgroundRgb } : {}),
    ...(options.gradientSampleCount !== undefined ? { gradientSampleCount: options.gradientSampleCount } : {}),
    maxAncestorDepth: maxDepth,
  });
}

export const sampleHostElementBorderStyle = sampleHostBorderStyle;
