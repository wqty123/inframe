/**
 * Web MV3 -> LivingNode wire projection (Refs #374).
 *
 * A web block is not a second-class citizen: it is projected onto the exact
 * same 7-field LivingNode contract as UIA / OCR nodes:
 *   nodeId, epoch, substrate: 'dom', normRect, anchor, writable, pinnedSpans.
 *
 * - nodeId is deterministic (dom:<documentKey>:<ref>) and stable across epochs;
 * - epoch is the snapshot content generation;
 * - normRect is clipped and projected into the browser window Client Area [0,1];
 * - anchor carries the HWND + documentKey so recall stays document scoped;
 * - writable is native only for editable fields (never for passwords);
 * - pinnedSpans use W3C TextQuote + TextPosition selectors.
 */
import {
  validateLivingNodeWire,
  type LivingNodeWire,
  type PinnedSpan,
} from '../living-node.js';
import type { PaintAnchor } from '../types.js';
import type { WebBlock, WebPageSnapshot } from './protocol.js';
import {
  buildWebPinnedSpans,
  webBlockNodeId,
  webBlockTier,
  webBlockToNormRect,
  webBlockWritable,
  type WebNodeProjectionLayout,
} from './structure.js';

export interface WebLivingNodeProjectionOptions {
  /** Attach W3C PinnedSpans for text blocks (default true). */
  readonly pinnedSpans?: boolean;
  readonly maxPinQuoteChars?: number;
  readonly pinContextChars?: number;
  /** Include blocks whose visible flag is false (default false). */
  readonly includeHidden?: boolean;
}

/**
 * Build the shared PaintAnchor for every block in one document snapshot.
 * anchor.rect identifies the page document surface (viewport rect in client
 * CSS pixels), NOT an individual block; the block rectangle is normRect/box.
 * documentKey scopes every node to this document generation.
 */
export function webSnapshotPaintAnchor(
  snapshot: Pick<WebPageSnapshot, 'viewport' | 'documentKey'>,
  layout: WebNodeProjectionLayout,
): PaintAnchor {
  return {
    hwnd: layout.hwnd,
    rect: {
      x: layout.viewportOffsetX ?? 0,
      y: layout.viewportOffsetY ?? 0,
      width: snapshot.viewport.width,
      height: snapshot.viewport.height,
    },
    coordinateSpace: 'clientPixels',
    documentKey: snapshot.documentKey,
  };
}

/** Project one WebBlock to a validated LivingNodeWire; null if not visible. */
export function webBlockToLivingNodeWire(
  snapshot: WebPageSnapshot,
  block: WebBlock,
  layout: WebNodeProjectionLayout,
  pinnedSpan?: PinnedSpan,
): LivingNodeWire | null {
  if (!block.visible) return null;
  const normRect = webBlockToNormRect(block, snapshot, layout);
  if (normRect === null) return null;
  const wire: LivingNodeWire = {
    nodeId: webBlockNodeId(snapshot.documentKey, block.ref),
    epoch: snapshot.epoch,
    substrate: 'dom',
    normRect,
    anchor: webSnapshotPaintAnchor(snapshot, layout),
    writable: webBlockWritable(block),
    ...(pinnedSpan !== undefined ? { pinnedSpans: [pinnedSpan] } : {}),
    tier: webBlockTier(block, snapshot.focusedRef),
  };
  return validateLivingNodeWire(wire);
}

/**
 * Project all visible, in-client blocks of a snapshot into LivingNodeWires.
 * Hidden / off-screen blocks are omitted; callers still keep them in the
 * snapshot for cheap delta re-projection.
 */
export function webSnapshotToLivingNodeWires(
  snapshot: WebPageSnapshot,
  layout: WebNodeProjectionLayout,
  options: WebLivingNodeProjectionOptions = {},
): LivingNodeWire[] {
  const withSpans = options.pinnedSpans !== false;
  const spans = withSpans
    ? buildWebPinnedSpans(snapshot, {
        ...(options.maxPinQuoteChars !== undefined ? { maxQuoteChars: options.maxPinQuoteChars } : {}),
        ...(options.pinContextChars !== undefined ? { contextChars: options.pinContextChars } : {}),
      })
    : null;
  const out: LivingNodeWire[] = [];
  for (const block of snapshot.blocks) {
    if (!block.visible && options.includeHidden !== true) continue;
    const wire = webBlockToLivingNodeWire(snapshot, block, layout, spans?.get(block.ref));
    if (wire !== null) out.push(wire);
  }
  return out;
}

/** Latest epoch of the projected nodes (or undefined for an empty projection). */
export function livingNodeEpoch(wires: readonly LivingNodeWire[]): number | undefined {
  return wires.length > 0 ? wires[0]?.epoch : undefined;
}
