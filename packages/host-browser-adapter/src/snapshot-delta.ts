/**
 * Incremental DOM snapshot deltas for the browser/DSH host adapter.
 *
 * A full snapshot is expensive to rebuild on every mutation; instead the
 * preload script batches `MutationObserver` records into a `DomSnapshotDelta`
 * that is applied to the previous snapshot in place-of-copy. Generations are
 * strictly monotonic: applying a delta whose generation is not greater than
 * the current one throws `DOM_DELTA_STALE_GENERATION`, so a late mutation
 * batch can never resurrect stale text.
 */
import type { Ref } from '@inframe/core-types';
import type { DomBlockNode, DomSnapshot } from './index.js';

export type DomBlockPatch = Partial<Omit<DomBlockNode, 'ref'>>;

export type DomSnapshotDelta = {
  /** Must be strictly greater than the snapshot it is applied to. */
  readonly generation: number;
  readonly url?: string;
  /** Navigation-style full replacement of the block list (e.g. after a route change). */
  readonly replaceAll?: boolean;
  readonly title?: string;
  readonly viewport?: { readonly width: number; readonly height: number };
  /** New blocks; a ref that already exists is treated as an update. */
  readonly added?: readonly DomBlockNode[];
  readonly updated?: readonly { readonly ref: Ref; readonly patch: DomBlockPatch }[];
  readonly removed?: readonly Ref[];
};

export class DomDeltaError extends Error {
  readonly code: 'DOM_DELTA_STALE_GENERATION' | 'DOM_DELTA_INVALID';
  constructor(code: 'DOM_DELTA_STALE_GENERATION' | 'DOM_DELTA_INVALID', message: string) {
    super(`${code}: ${message}`);
    this.name = 'DomDeltaError';
    this.code = code;
  }
}

function cloneBlock(block: DomBlockNode): DomBlockNode {
  return { ...block, rect: { ...block.rect } };
}

/**
 * Applies `delta` to `prev` and returns a new snapshot. `prev` is never mutated.
 * - generation must be a finite integer strictly greater than `prev.generation`
 * - `replaceAll: true` drops every previous block before applying additions
 * - an `added` block whose ref already exists replaces that block
 * - `updated` patches are merged shallowly, `rect` is copied defensively
 * - `removed` refs that do not exist are ignored
 */
export function applyDomSnapshotDelta(prev: DomSnapshot, delta: DomSnapshotDelta): DomSnapshot {
  if (!Number.isInteger(delta.generation) || delta.generation <= prev.generation) {
    throw new DomDeltaError(
      'DOM_DELTA_STALE_GENERATION',
      `delta generation ${String(delta.generation)} must be greater than current generation ${prev.generation}`,
    );
  }
  if (delta.added && !Array.isArray(delta.added)) {
    throw new DomDeltaError('DOM_DELTA_INVALID', 'added must be an array');
  }

  const blocks = new Map<Ref, DomBlockNode>();
  if (!delta.replaceAll) {
    for (const block of prev.blocks) blocks.set(block.ref, cloneBlock(block));
  }

  for (const ref of delta.removed ?? []) {
    blocks.delete(ref);
  }

  for (const { ref, patch } of delta.updated ?? []) {
    const existing = blocks.get(ref);
    if (!existing) continue;
    blocks.set(ref, {
      ...existing,
      ...patch,
      ref,
      ...(patch.rect ? { rect: { ...patch.rect } } : {}),
    });
  }

  for (const block of delta.added ?? []) {
    blocks.set(block.ref, cloneBlock(block));
  }

  return {
    surfaceId: prev.surfaceId,
    url: delta.url ?? prev.url,
    title: delta.title ?? prev.title,
    generation: delta.generation,
    viewport: delta.viewport ? { width: delta.viewport.width, height: delta.viewport.height } : { ...prev.viewport },
    blocks: [...blocks.values()],
  };
}

/**
 * Convenience state holder around a snapshot for hosts that receive deltas
 * one batch at a time. Keeps the snapshot immutable from the caller's point
 * of view (each `apply` returns a new object).
 */
export class DomSnapshotState {
  private current: DomSnapshot;

  constructor(initial: DomSnapshot) {
    this.current = { ...initial, viewport: { ...initial.viewport }, blocks: initial.blocks.map(cloneBlock) };
  }

  get snapshot(): DomSnapshot {
    return this.current;
  }

  get generation(): number {
    return this.current.generation;
  }

  apply(delta: DomSnapshotDelta): DomSnapshot {
    this.current = applyDomSnapshotDelta(this.current, delta);
    return this.current;
  }
}
