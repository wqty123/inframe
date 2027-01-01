import { z } from 'zod';
import { ActError, type ActionOp } from './types.js';

/** Issue #114 Phase 2 / Refs #373: window-local thousandths coordinate contract (0..999). */
export const WINDOW_THOUSANDTHS_COORDINATE_SPACE = 'windowThousandths' as const;
export type WindowThousandthsCoordinateSpace = typeof WINDOW_THOUSANDTHS_COORDINATE_SPACE;

/** Machine-readable error marker when the target client rect resized since preparation. */
export const WINDOW_CHANGED_CODE = 'WINDOW_CHANGED' as const;

export interface ClientRectSnapshot {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

export interface WindowThousandthsPointPayload {
  readonly x: number;
  readonly y: number;
  readonly targetHwnd: number;
  readonly coordinateSpace: WindowThousandthsCoordinateSpace;
  readonly [extra: string]: unknown;
}

export interface WindowThousandthsDragPayload {
  readonly fromX: number;
  readonly fromY: number;
  readonly toX: number;
  readonly toY: number;
  readonly targetHwnd: number;
  readonly coordinateSpace: WindowThousandthsCoordinateSpace;
  readonly [extra: string]: unknown;
}

const thousandthCoordSchema = z.number().int().min(0).max(999);
const positiveHwndSchema = z.number().int().positive().refine(Number.isSafeInteger, {
  message: 'targetHwnd must be a safe positive integer',
});

export const windowThousandthsPointPayloadSchema = z.object({
  x: thousandthCoordSchema,
  y: thousandthCoordSchema,
  targetHwnd: positiveHwndSchema,
  coordinateSpace: z.literal(WINDOW_THOUSANDTHS_COORDINATE_SPACE),
}).passthrough();

export const windowThousandthsDragPayloadSchema = z.object({
  fromX: thousandthCoordSchema,
  fromY: thousandthCoordSchema,
  toX: thousandthCoordSchema,
  toY: thousandthCoordSchema,
  targetHwnd: positiveHwndSchema,
  coordinateSpace: z.literal(WINDOW_THOUSANDTHS_COORDINATE_SPACE),
}).passthrough();

const POINTER_POINT_KINDS = new Set(['pointer.move', 'pointer.click', 'pointer.scroll']);

function isThousandthInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 999;
}

export function isWindowThousandthsAction(op: ActionOp): boolean {
  return op.payload?.coordinateSpace === WINDOW_THOUSANDTHS_COORDINATE_SPACE;
}

/**
 * Validates any `ActionOp` carrying `payload.coordinateSpace`, mirroring
 * `native/win-layer1/src/act.rs` (`validate_window_thousandths_fields`).
 * Throws `ActError('COORDINATE_OUT_OF_BOUNDS', ...)` on invalid coordinate spaces,
 * missing/invalid `targetHwnd`, non-pointer action kinds, or coordinates outside `0..999`.
 */
export function validateWindowThousandthsAction(op: ActionOp): void {
  const payload = op.payload;
  if (!payload || !('coordinateSpace' in payload) || payload.coordinateSpace === undefined) {
    return;
  }
  if (typeof payload.coordinateSpace !== 'string') {
    throw new ActError('COORDINATE_OUT_OF_BOUNDS', 'invalid windowThousandths coordinate: coordinateSpace must be a string');
  }
  if (payload.coordinateSpace !== WINDOW_THOUSANDTHS_COORDINATE_SPACE) {
    throw new ActError(
      'COORDINATE_OUT_OF_BOUNDS',
      `invalid windowThousandths coordinate: unsupported coordinateSpace: ${payload.coordinateSpace}`,
    );
  }
  const hwnd = payload.targetHwnd;
  if (typeof hwnd !== 'number' || !Number.isSafeInteger(hwnd) || hwnd <= 0) {
    throw new ActError('COORDINATE_OUT_OF_BOUNDS', 'invalid windowThousandths coordinate: targetHwnd must be a positive integer');
  }
  if (op.kind === 'pointer.drag') {
    for (const field of ['fromX', 'fromY', 'toX', 'toY'] as const) {
      if (!isThousandthInt(payload[field])) {
        throw new ActError('COORDINATE_OUT_OF_BOUNDS', `invalid windowThousandths coordinate: ${field} must be an integer in 0..999`);
      }
    }
    return;
  }
  if (POINTER_POINT_KINDS.has(op.kind)) {
    for (const field of ['x', 'y'] as const) {
      if (!isThousandthInt(payload[field])) {
        throw new ActError('COORDINATE_OUT_OF_BOUNDS', `invalid windowThousandths coordinate: ${field} must be an integer in 0..999`);
      }
    }
    return;
  }
  throw new ActError(
    'COORDINATE_OUT_OF_BOUNDS',
    `invalid windowThousandths coordinate: unsupported action kind for windowThousandths: ${op.kind}`,
  );
}

function scaleThousandth(coord: number, span: number): number {
  const scaled = Math.floor((coord * span) / 1000);
  return Math.max(0, Math.min(span - 1, scaled));
}

/**
 * Normalizes a validated `windowThousandths` action to physical screen pixels
 * using `snapshot`, stripping `coordinateSpace` and preserving `targetHwnd`
 * identically to `native/win-layer1/src/act.rs`.
 */
export function normalizeWindowThousandthsAction(
  op: ActionOp,
  snapshot: ClientRectSnapshot,
): ActionOp {
  validateWindowThousandthsAction(op);
  if (!isWindowThousandthsAction(op)) return op;
  if (!Number.isInteger(snapshot.width) || snapshot.width <= 0 || !Number.isInteger(snapshot.height) || snapshot.height <= 0) {
    throw new ActError('WINDOW_CHANGED', `target window client rect is empty: ${snapshot.width}x${snapshot.height}`);
  }
  const nextPayload: Record<string, unknown> = { ...op.payload };
  delete nextPayload.coordinateSpace;
  if (op.kind === 'pointer.drag') {
    nextPayload.fromX = snapshot.left + scaleThousandth(nextPayload.fromX as number, snapshot.width);
    nextPayload.fromY = snapshot.top + scaleThousandth(nextPayload.fromY as number, snapshot.height);
    nextPayload.toX = snapshot.left + scaleThousandth(nextPayload.toX as number, snapshot.width);
    nextPayload.toY = snapshot.top + scaleThousandth(nextPayload.toY as number, snapshot.height);
  } else {
    nextPayload.x = snapshot.left + scaleThousandth(nextPayload.x as number, snapshot.width);
    nextPayload.y = snapshot.top + scaleThousandth(nextPayload.y as number, snapshot.height);
  }
  return {
    ...op,
    payload: nextPayload,
  };
}

/** Converts a physical screen point inside `snapshot` into clamped `0..999` windowThousandths. */
export function physicalToWindowThousandths(
  physicalX: number,
  physicalY: number,
  snapshot: ClientRectSnapshot,
): { readonly x: number; readonly y: number } {
  if (!Number.isFinite(physicalX) || !Number.isFinite(physicalY)) {
    throw new ActError('COORDINATE_OUT_OF_BOUNDS', `invalid physical coordinate: (${physicalX}, ${physicalY}) must be finite`);
  }
  if (snapshot.width <= 0 || snapshot.height <= 0) {
    throw new ActError('WINDOW_CHANGED', `target window client rect is empty: ${snapshot.width}x${snapshot.height}`);
  }
  const relX = Math.max(0, Math.min(snapshot.width - 1, physicalX - snapshot.left));
  const relY = Math.max(0, Math.min(snapshot.height - 1, physicalY - snapshot.top));
  return {
    x: Math.max(0, Math.min(999, Math.floor((relX * 1000) / snapshot.width))),
    y: Math.max(0, Math.min(999, Math.floor((relY * 1000) / snapshot.height))),
  };
}

/**
 * Mirrors `act.rs::window_changed_reason`: pure window moves preserve client-local
 * geometry, whereas a client width/height resize invalidates the thousandths mapping.
 */
export function windowChangedReason(
  prepared: ClientRectSnapshot,
  current: ClientRectSnapshot,
): string | null {
  if (prepared.width === current.width && prepared.height === current.height) {
    return null;
  }
  return `${WINDOW_CHANGED_CODE}: client size changed from ${prepared.width}x${prepared.height} to ${current.width}x${current.height}`;
}
