import type {
  ContextBundle,
  Rect,
  Ref,
  TextSurface,
  WriteDepth,
  WriteResult,
} from '@inframe/core-types';
import type { FrameState } from '@inframe/surface-renderer';
import { applyDomSnapshotDelta, type DomSnapshotDelta } from './snapshot-delta.js';

export type DomBlockNode = {
  ref: Ref;
  selector: string;
  tagName: string;
  text: string;
  rect: Rect;
  isEditable?: boolean;
  isCode?: boolean;
  isPassword?: boolean;
};

export type DomSnapshot = {
  surfaceId: string;
  url: string;
  title: string;
  generation: number;
  viewport: { width: number; height: number };
  blocks: DomBlockNode[];
};

/**
 * Browser / DSH Host TextSurface adapter (L3 DOM write + rollback diff tracking).
 * Reuses the dsh-browser explicit-capability & document-generation guard pattern.
 */
export class BrowserDomTextSurface implements TextSurface {
  readonly id: string;
  readonly kind = 'dom' as const;
  readonly maxDepth: WriteDepth = 3;
  readonly capabilities = ['read', 'write.l3', 'locate', 'rollback'];

  private snapshot: DomSnapshot;
  private originalTextByRef = new Map<Ref, string>();

  constructor(snapshot: DomSnapshot) {
    this.id = snapshot.surfaceId;
    this.snapshot = snapshot;
  }

  updateSnapshot(next: DomSnapshot): void {
    this.snapshot = next;
  }

  /** Current document generation; bumped by full snapshot replacement and `applyDelta()`. */
  get generation(): number {
    return this.snapshot.generation;
  }

  get url(): string {
    return this.snapshot.url;
  }

  /**
   * Defensive read-only copy of the current snapshot (blocks and rects are
   * copied) so preload wiring can expose the surface to scene queries without
   * allowing callers to mutate surface state.
   */
  get currentSnapshot(): DomSnapshot {
    return {
      ...this.snapshot,
      viewport: { ...this.snapshot.viewport },
      blocks: this.snapshot.blocks.map((block) => ({ ...block, rect: { ...block.rect } })),
    };
  }

  /** Read-only view of one block (used by the reversible-action builder). */
  getBlock(ref: Ref): Readonly<DomBlockNode> | null {
    return this.snapshot.blocks.find((b) => b.ref === ref) ?? null;
  }

  /**
   * Applies an incremental `MutationObserver`-style delta (added/updated/removed
   * blocks, optional viewport/title/url changes) to the current snapshot.
   * A delta whose generation is not strictly greater than the current one
   * throws `DOM_DELTA_STALE_GENERATION` (via `applyDomSnapshotDelta`).
   *
   * Rollback bookkeeping follows the new document: on a URL change all captured
   * originals are dropped (old nodes are gone); otherwise originals of removed
   * blocks are dropped.
   */
  applyDelta(delta: DomSnapshotDelta): DomSnapshot {
    const prevUrl = this.snapshot.url;
    const next = applyDomSnapshotDelta(this.snapshot, delta);
    this.snapshot = next;
    if (next.url !== prevUrl) {
      this.originalTextByRef.clear();
    } else {
      for (const ref of [...this.originalTextByRef.keys()]) {
        if (!next.blocks.some((b) => b.ref === ref)) this.originalTextByRef.delete(ref);
      }
    }
    return next;
  }

  locate(ref: Ref): Rect | null {
    const block = this.snapshot.blocks.find((b) => b.ref === ref);
    return block ? { ...block.rect } : null;
  }

  async read(ref: Ref): Promise<{ text: string; lang?: string }> {
    const block = this.snapshot.blocks.find((b) => b.ref === ref);
    if (!block) throw new Error(`TEXT_SURFACE_REF_NOT_FOUND: ${ref}`);
    return { text: block.text };
  }

  async write(ref: Ref, text: string, opts: { depth: WriteDepth; fitBox: boolean }): Promise<WriteResult> {
    if (opts.depth > this.maxDepth) {
      return {
        ok: false,
        code: 'DEPTH_UNSUPPORTED',
        message: `BrowserDomTextSurface supports up to L3, requested L${opts.depth}`,
      };
    }

    const block = this.snapshot.blocks.find((b) => b.ref === ref);
    if (!block) {
      return {
        ok: false,
        code: 'TEXT_SURFACE_UNSUPPORTED',
        message: `Block ref "${ref}" not found in generation ${this.snapshot.generation}`,
      };
    }

    if (!this.originalTextByRef.has(ref)) {
      this.originalTextByRef.set(ref, block.text);
    }
    block.text = text;
    return { ok: true, applied: true, depthUsed: opts.depth };
  }

  rollbackAll(): number {
    let reverted = 0;
    for (const [ref, original] of this.originalTextByRef.entries()) {
      const block = this.snapshot.blocks.find((b) => b.ref === ref);
      if (block) {
        block.text = original;
        reverted += 1;
      }
    }
    this.originalTextByRef.clear();
    return reverted;
  }

  buildContextBundle(
    primaryRef: Ref,
    weights: Record<Ref, number>,
    appName = 'dsh-browser',
  ): ContextBundle | null {
    const primary = this.snapshot.blocks.find((b) => b.ref === primaryRef);
    if (!primary) return null;

    const weightedBlocks = this.snapshot.blocks
      .map((b) => ({
        ref: b.ref,
        text: b.text,
        weight: weights[b.ref] ?? (b.ref === primaryRef ? 1.0 : 0.1),
      }))
      .sort((a, b) => b.weight - a.weight)
      .slice(0, 6);

    return {
      anchor: {
        handle: {
          kind: 'dom-node',
          surfaceId: this.id,
          selector: primary.selector,
          generation: this.snapshot.generation,
        },
        rect: { ...primary.rect },
        fingerprint: `${this.snapshot.url}#${primary.selector}`,
      },
      text: primary.text,
      weightedBlocks,
      app: { name: appName, windowId: this.id },
      page: { url: this.snapshot.url, title: this.snapshot.title },
      attention: { now: { ...primary.rect }, confidence: 0.9 },
    };
  }
}

/**
 * Generates zero-reflow Shadow DOM mount styles for an anchored transparent Frame.
 */
export function buildShadowOverlayStyle(frame: FrameState): Record<string, string> {
  return {
    position: 'fixed',
    left: `${Math.round(frame.placement.rect.x)}px`,
    top: `${Math.round(frame.placement.rect.y)}px`,
    width: `${Math.round(frame.placement.rect.width)}px`,
    minHeight: `${Math.round(frame.placement.rect.height)}px`,
    background: frame.theme.backgroundCss,
    color: frame.theme.foregroundCss,
    border: `1px solid ${frame.theme.borderCss}`,
    borderRadius: '10px',
    backdropFilter: 'blur(8px)',
    pointerEvents: frame.status === 'fading' ? 'none' : 'auto',
    zIndex: '2147483646',
  };
}

export * from './snapshot-delta.js';
export * from './scene-provider.js';
export * from './reversible.js';
export * from './dom-observers.js';
export * from './shadow-overlay.js';
export * from './preload.js';
