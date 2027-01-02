/**
 * #374: runtime-side planner for the l1-host inline_mask_text live text
 * replacement widget. When autoFit is requested, the paint payload's props are
 * adapted with the adaptive typesetting solver and OKLab/OKLCH contrast solver
 * before the host renders it. The host component's existing props remain the
 * wire format: fontSize, lineHeight, textColor and backgroundColor.
 */
import { planLiveOverlayTypeset } from './live-overlay-typeset.js';
import type { AdaptiveTypesetResult, TypesetPadding } from './adaptive-typesetting.js';
import type { PerceptualBackground, PerceptualContrastResult } from './perceptual-contrast.js';
import type { PaintOp } from './types.js';

export interface InlineMaskTextAdaptiveOptions {
  readonly minFontSize?: number;
  readonly minLineHeight?: number;
  readonly maxLines?: number;
  readonly measureText?: import('./adaptive-typesetting.js').TypesetMeasureText;
}

export interface InlineMaskTextAdaptivePlan {
  readonly props: Readonly<Record<string, unknown>>;
  readonly typeset: AdaptiveTypesetResult;
  readonly contrast: PerceptualContrastResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isRgbTuple(value: unknown): value is [number, number, number] {
  if (!Array.isArray(value) || value.length !== 3) return false;
  return value.every((channel) => typeof channel === 'number' && Number.isFinite(channel) && channel >= 0 && channel <= 255);
}

function parseLengthPx(token: string, fontSize: number): number | undefined {
  const match = /^([0-9]+(?:\.[0-9]+)?)(px|em|rem)?$/i.exec(token.trim());
  if (!match) return undefined;
  const amount = Number.parseFloat(match[1]!);
  if (!Number.isFinite(amount) || amount < 0) return undefined;
  const unit = (match[2] || 'px').toLowerCase();
  if (unit === 'em' || unit === 'rem') return amount * fontSize;
  return amount;
}

/** Parse the same 1..4-value numeric padding shape that inline_mask_text accepts. */
export function parseInlineMaskTextPadding(value: unknown, fontSize: number): TypesetPadding {
  if (finitePositiveNumber(value) || value === 0) return value as number;
  if (typeof value !== 'string') return 0;
  const tokens = value.trim().split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length < 1 || tokens.length > 4) return 0;
  const px = tokens.map((token) => parseLengthPx(token, fontSize));
  if (px.some((entry) => entry === undefined)) return 0;
  const nums = px as number[];
  const [top, right = top, bottom = top, left = right] = nums;
  return { top, right, bottom, left };
}

/**
 * Plan the concrete inline_mask_text props from its requested autoFit text and
 * target box. Returns null when the input is malformed or the solver cannot
 * meet its fit + OKLab/OKLCH contrast targets (fail closed; never fake fit).
 */
export function planInlineMaskTextProps(
  props: Readonly<Record<string, unknown>>,
  width: number,
  height: number,
  background: PerceptualBackground,
  options: InlineMaskTextAdaptiveOptions = {},
): InlineMaskTextAdaptivePlan | null {
  if (!isRecord(props)) return null;
  if (typeof props.text !== 'string' || props.text.trim().length === 0) return null;
  if (!finitePositiveNumber(width) || !finitePositiveNumber(height)) return null;
  if (!isRecord(background) && !isRgbTuple(background)) return null;
  const fontSize = finitePositiveNumber(props.fontSize) ? props.fontSize : 16;
  const rawLineHeight = finitePositiveNumber(props.lineHeight) ? props.lineHeight : 1.25;
  const lineHeight = Math.max(1, rawLineHeight);
  const padding = parseInlineMaskTextPadding(props.padding, fontSize);
  const fontWeight = finitePositiveNumber(props.fontWeight) ? props.fontWeight : undefined;
  const plan = planLiveOverlayTypeset({
    text: props.text,
    width,
    height,
    padding,
    borderPx: 0,
    fontSize,
    minFontSize: options.minFontSize ?? 10,
    lineHeight,
    minLineHeight: Math.min(lineHeight, options.minLineHeight ?? 1.15),
    ...(options.maxLines !== undefined ? { maxLines: options.maxLines } : {}),
    ...(fontWeight !== undefined ? { fontWeight } : {}),
    ...(options.measureText !== undefined ? { measureText: options.measureText } : {}),
    background,
  });
  if (!plan || !plan.ok) return null;
  return {
    props: {
      ...props,
      fontSize: plan.style.fontSize,
      lineHeight: plan.style.lineHeight,
      textColor: plan.style.textColor,
      backgroundColor: plan.style.backgroundColor,
    },
    typeset: plan.typeset,
    contrast: plan.contrast,
  };
}

interface InlineMaskPayload {
  readonly format: 'direct' | 'envelope';
  readonly envelope: Record<string, unknown> | null;
  readonly props: Record<string, unknown>;
  readonly content: string;
  readonly diagramContentPreferred: boolean;
}

function parseInlineMaskPayload(op: PaintOp): InlineMaskPayload | null {
  if (op.op !== 'upsert' && op.op !== 'begin') return null;
  const diagram = op.diagram;
  if (!diagram) return null;
  const formatName = diagram.format;
  const direct = formatName === 'inline_mask_text';
  const envelope = formatName === 'ui_catalog' || formatName === 'ui-catalog';
  if (!direct && !envelope) return null;
  const fromDiagram = typeof diagram.content === 'string' && diagram.content.trim().length > 0;
  const raw = fromDiagram ? diagram.content : op.content;
  if (typeof raw !== 'string' || raw.trim().length === 0) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!isRecord(parsed)) return null;
  if (envelope) {
    if (parsed.type !== 'inline_mask_text' || !isRecord(parsed.props)) return null;
    return { format: 'envelope', envelope: parsed, props: parsed.props, content: raw, diagramContentPreferred: fromDiagram };
  }
  return { format: 'direct', envelope: null, props: parsed, content: raw, diagramContentPreferred: fromDiagram };
}

function replacePayloadContent(op: Extract<PaintOp, { op: 'upsert' | 'begin' }>, payload: InlineMaskPayload, props: Record<string, unknown>): PaintOp {
  const nextContent = JSON.stringify(payload.envelope === null
    ? props
    : { ...payload.envelope, props });
  if (payload.diagramContentPreferred && op.diagram) {
    return { ...op, diagram: { ...op.diagram, content: nextContent } };
  }
  return { ...op, content: nextContent };
}

/**
 * Adapt a paint op that carries ui_catalog/direct inline_mask_text with
 * autoFit:true. Returns the exact original op reference when nothing applies,
 * or a shallow copy with solver-derived props when it does.
 */
export function adaptInlineMaskTextPaintOp(op: PaintOp, backgroundRgb?: unknown): PaintOp {
  if (op.op !== 'upsert' && op.op !== 'begin') return op;
  const background = backgroundRgb !== undefined ? backgroundRgb : op.style?.backgroundRgb;
  if (!isRgbTuple(background)) return op;
  const payload = parseInlineMaskPayload(op);
  if (!payload) return op;
  if (payload.props.autoFit !== true) return op;
  const plan = planInlineMaskTextProps(payload.props, op.rect.width, op.rect.height, background);
  if (!plan) return op;
  return replacePayloadContent(op, payload, plan.props as Record<string, unknown>);
}
