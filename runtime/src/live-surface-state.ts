/** Pure Live Surface state application helpers (issue #91 closure).
 * The L1 host page reports final slider params / node positions and the dissolve
 * toggle through UiEvent; these helpers turn a page event into an immutable updated
 * PaintUpsertOp so the runtime overlay manager and Spatial LayerFS persist exactly the
 * same state that must survive remount/rewind. */

import type { PaintUpsertOp, UiEvent } from './types.js';

export type LiveSurfaceSpec = NonNullable<PaintUpsertOp['liveSurface']> & { readonly dissolved?: boolean };
export interface LiveSurfaceNodeState { readonly id: string; readonly x: number; readonly y: number }

export type LiveSurfaceEventUpdate =
  | { readonly id: string; readonly type: 'state'; readonly params?: Readonly<Record<string, number>>; readonly nodes?: readonly LiveSurfaceNodeState[] }
  | { readonly id: string; readonly type: 'dissolved'; readonly dissolved: boolean };

type AnyRecord = Record<string, unknown>;

function record(value: unknown): AnyRecord | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as AnyRecord : undefined;
}

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function liveSurfaceSpec(op: PaintUpsertOp): LiveSurfaceSpec | undefined {
  return record(op.liveSurface) ? op.liveSurface as LiveSurfaceSpec : undefined;
}

/** Parse a host `liveSurface.state` / `liveSurface.dissolved` UiEvent. Native wire
 * events carry the host payload under `data` (action mirrors the event name); direct
 * callers/tests may also use top-level `event/id/params/nodes/dissolved`. */
export function parseLiveSurfaceEvent(event: UiEvent): LiveSurfaceEventUpdate | undefined {
  if (!event || typeof event !== 'object') return undefined;
  const envelope = event as unknown as AnyRecord;
  const data = record(event.data);
  const name = String(event.action || event.event || data?.event || '').trim();
  if (name !== 'liveSurface.state' && name !== 'liveSurface.dissolved') return undefined;
  const id = String(event.cardId || data?.id || event.id || '').trim();
  if (!id) return undefined;
  if (name === 'liveSurface.dissolved') {
    const value = data?.dissolved ?? envelope.dissolved;
    if (typeof value !== 'boolean') return undefined;
    return { id, type: 'dissolved', dissolved: value };
  }
  const rawParams = record(data?.params) ?? record(envelope.params);
  const params: Record<string, number> = {};
  for (const [key, value] of Object.entries(rawParams ?? {})) {
    const num = finite(value);
    if (num !== undefined) params[key] = num;
  }
  const rawNodes = Array.isArray(data?.nodes) ? data.nodes : Array.isArray(envelope.nodes) ? envelope.nodes : undefined;
  const nodes: LiveSurfaceNodeState[] = [];
  for (const raw of rawNodes ?? []) {
    const item = record(raw);
    if (!item || typeof item.id !== 'string' || !item.id) continue;
    const x = finite(item.x);
    const y = finite(item.y);
    if (x === undefined || y === undefined) continue;
    nodes.push({ id: item.id, x: Math.min(1, Math.max(0, x)), y: Math.min(1, Math.max(0, y)) });
  }
  if (Object.keys(params).length === 0 && nodes.length === 0) return undefined;
  return {
    id,
    type: 'state',
    ...(Object.keys(params).length > 0 ? { params } : {}),
    ...(nodes.length > 0 ? { nodes } : {}),
  };
}

/** Apply a final slider/node state to a Live Surface op. Unknown param keys still
 * land in semantics.parameters for later inspection; slider values are clamped to
 * their declared range. Pure: returns a new op, original is untouched. */
export function applyLiveSurfaceState(op: PaintUpsertOp, update: Extract<LiveSurfaceEventUpdate, { type: 'state' }>): PaintUpsertOp {
  const spec = liveSurfaceSpec(op);
  if (!spec) return op;
  const params = update.params ?? {};
  let changed = false;
  const sliders = spec.sliders?.map((slider) => {
    const key = String(slider.id ?? slider.label ?? 'p');
    if (!(key in params)) return slider;
    let value = params[key]!;
    if (slider.min !== undefined) value = Math.max(slider.min, value);
    if (slider.max !== undefined) value = Math.min(slider.max, value);
    if (value === slider.value) return slider;
    changed = true;
    return { ...slider, value };
  });
  // Persist the effective (clamped) slider value, not the raw incoming number:
  // semantics.parameters is the compact mirror consumers read on remount.
  const effectiveParams: Record<string, number> = { ...params };
  for (const slider of sliders ?? []) {
    const key = String(slider.id ?? slider.label ?? 'p');
    if (key in effectiveParams && slider.value !== undefined) effectiveParams[key] = slider.value;
  }
  let nodes = spec.nodes;
  if (update.nodes?.length && spec.nodes) {
    const byId = new Map(update.nodes.map((node) => [node.id, node]));
    nodes = spec.nodes.map((node) => {
      const next = byId.get(node.id);
      if (!next || (next.x === node.x && next.y === node.y)) return node;
      changed = true;
      return { ...node, x: next.x, y: next.y };
    });
  }
  const paramKeys = Object.keys(effectiveParams);
  const nextParams: Record<string, number | string | boolean> = { ...(op.semantics?.parameters ?? {}) };
  let paramsChanged = false;
  for (const key of paramKeys) {
    if (nextParams[key] !== effectiveParams[key]) {
      nextParams[key] = effectiveParams[key]!;
      paramsChanged = true;
    }
  }
  if (!changed && !paramsChanged) return op;
  const nextSpec: LiveSurfaceSpec = {
    ...spec,
    ...(sliders !== undefined ? { sliders } : {}),
    ...(nodes !== undefined ? { nodes } : {}),
  };
  return {
    ...op,
    liveSurface: nextSpec as NonNullable<PaintUpsertOp['liveSurface']>,
    ...(paramsChanged ? { semantics: { ...(op.semantics ?? { role: 'live_surface' }), parameters: nextParams } } : {}),
  };
}

/** Apply live/original (dissolved) toggle state to a Live Surface op. The host page
 * honors `liveSurface.dissolved` on its next render/remount. */
export function applyLiveSurfaceDissolved(op: PaintUpsertOp, dissolved: boolean): PaintUpsertOp {
  const spec = liveSurfaceSpec(op);
  if (!spec) return op;
  if ((spec.dissolved === true) === dissolved) return op;
  const nextSpec: LiveSurfaceSpec = { ...spec, dissolved };
  return { ...op, liveSurface: nextSpec as NonNullable<PaintUpsertOp['liveSurface']> };
}

/** Shallow immutable copy safe to retain as a reset baseline. */
export function copyLiveSurfaceSpec(spec: LiveSurfaceSpec): LiveSurfaceSpec {
  return {
    ...spec,
    ...(spec.sliders ? { sliders: spec.sliders.map((slider) => ({ ...slider })) } : {}),
    ...(spec.nodes ? { nodes: spec.nodes.map((node) => ({ ...node })) } : {}),
    ...(spec.xRange ? { xRange: [spec.xRange[0], spec.xRange[1]] as const } : {}),
  };
}

export function liveSurfaceOf(op: PaintUpsertOp): LiveSurfaceSpec | undefined {
  return liveSurfaceSpec(op);
}