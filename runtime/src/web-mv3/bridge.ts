/**
 * Stateful Web MV3 bridge for one browser document (Refs #374).
 *
 * The bridge is transport agnostic: feed it a validated snapshot/delta envelope
 * from the MV3 service worker (or a loopback frame) and it maintains the
 * current snapshot, projects LivingNodeWires/SceneCandidates, and issues
 * generation-guarded text injection commands.
 *
 * Integration with the existing runtime is one line:
 *
 *   const bridge = new WebMv3Bridge({ layout, onUpdate: (update) =>
 *     runtime.ingestSceneCandidates(update.candidates, layout.hwnd) });
 *   bridge.ingest(messageFromExtension);
 *
 * No MCP primitives are added; DOM nodes simply enter the existing observe
 * candidate pipeline with substrate 'dom'.
 */
import {
  StaleNodeError,
  validateNodeTargetRef,
  type LivingNodeWire,
  type NodeTargetRef,
} from '../living-node.js';
import type { SceneCandidate } from '../types.js';
import {
  applyWebSnapshotDelta,
  detectWebMv3DataMessage,
  WebMv3ProtocolError,
  WEB_MV3_MAX_TEXT_CHARS,
  WEB_MV3_PROTOCOL,
  WEB_MV3_PROTOCOL_VERSION,
  type WebPageSnapshot,
  type WebTextInjectionCommand,
} from './protocol.js';
import { webSnapshotToLivingNodeWires } from './living-nodes.js';
import {
  webBlockNodeId,
  webBlockWritable,
  webSnapshotToSceneCandidates,
  type WebNodeProjectionLayout,
} from './structure.js';

export type WebMv3BridgeErrorCode =
  | 'WEB_MV3_NO_DOCUMENT'
  | 'WEB_MV3_TARGET_NOT_FOUND'
  | 'WEB_MV3_NOT_WRITABLE'
  | 'WEB_MV3_EMPTY_TEXT';

export class WebMv3BridgeError extends Error {
  readonly code: WebMv3BridgeErrorCode;

  constructor(code: WebMv3BridgeErrorCode, message: string) {
    super(code + ': ' + message);
    this.name = 'WebMv3BridgeError';
    this.code = code;
  }
}

export interface WebMv3BridgeUpdate {
  readonly source: 'snapshot' | 'delta';
  readonly snapshot: WebPageSnapshot;
  readonly nodes: readonly LivingNodeWire[];
  readonly candidates: readonly SceneCandidate[];
  /** True when the documentKey changed (fresh navigation) rather than a delta. */
  readonly documentChanged: boolean;
  /** Monotonic bridge state revision (also used as latestRev on E_STALE_NODE). */
  readonly revision: number;
}

export interface WebMv3BridgeOptions {
  readonly layout: WebNodeProjectionLayout;
  /** Decorate / forward updates (e.g. runtime.ingestSceneCandidates). */
  readonly onUpdate?: (update: WebMv3BridgeUpdate) => void;
  readonly pinnedSpans?: boolean;
  readonly maxPinQuoteChars?: number;
  readonly pinContextChars?: number;
  readonly maxLabelChars?: number;
}

function assertLayout(layout: WebNodeProjectionLayout): void {
  if (!Number.isSafeInteger(layout.hwnd)) {
    throw new RangeError('web-mv3 layout.hwnd must be a safe integer (Win32 HWND)');
  }
  if (!(layout.clientWidth > 0) || !Number.isFinite(layout.clientWidth)
    || !(layout.clientHeight > 0) || !Number.isFinite(layout.clientHeight)) {
    throw new RangeError('web-mv3 layout clientWidth/clientHeight must be finite positive numbers');
  }
  for (const key of ['viewportOffsetX', 'viewportOffsetY'] as const) {
    const value = layout[key];
    if (value !== undefined && !Number.isFinite(value)) {
      throw new RangeError('web-mv3 layout.' + key + ' must be finite');
    }
  }
}

/**
 * Per-document bridge. Accepting a snapshot with a new documentKey replaces
 * the current document; a same-document snapshot or delta with a non-increasing
 * epoch is rejected (WEB_MV3_STALE_EPOCH).
 */
export class WebMv3Bridge {
  readonly layout: WebNodeProjectionLayout;
  private readonly options: WebMv3BridgeOptions;
  private current: WebPageSnapshot | null = null;
  private revisionValue = 0;
  private requestSequence = 0;

  constructor(options: WebMv3BridgeOptions) {
    assertLayout(options.layout);
    this.options = options;
    this.layout = { ...options.layout };
  }

  get snapshot(): WebPageSnapshot | null {
    return this.current;
  }

  get revision(): number {
    return this.revisionValue;
  }

  get epoch(): number | undefined {
    return this.current?.epoch;
  }

  get documentKey(): string | undefined {
    return this.current?.documentKey;
  }

  reset(): void {
    this.current = null;
    this.revisionValue = 0;
  }

  /** Project the current snapshot into LivingNodeWires (validated). */
  nodes(): LivingNodeWire[] {
    if (this.current === null) return [];
    return webSnapshotToLivingNodeWires(this.current, this.layout, {
      pinnedSpans: this.options.pinnedSpans !== false,
      ...(this.options.maxPinQuoteChars !== undefined
        ? { maxPinQuoteChars: this.options.maxPinQuoteChars }
        : {}),
      ...(this.options.pinContextChars !== undefined
        ? { pinContextChars: this.options.pinContextChars }
        : {}),
    });
  }

  /** Project the current snapshot into existing-runtime SceneCandidates. */
  candidates(): SceneCandidate[] {
    if (this.current === null) return [];
    return webSnapshotToSceneCandidates(this.current, {
      ...(this.options.maxLabelChars !== undefined
        ? { maxLabelChars: this.options.maxLabelChars }
        : {}),
    });
  }

  /**
   * Validate and apply one envelope. Snapshot with new documentKey resets the
   * document. Throws WebMv3ProtocolError on stale/malformed frames before any
   * state mutation, so a rejected batch can never corrupt the bridge.
   */
  ingest(message: unknown): WebMv3BridgeUpdate {
    const parsed = detectWebMv3DataMessage(message);
    let next: WebPageSnapshot;
    let source: 'snapshot' | 'delta';
    if (parsed.kind === 'snapshot') {
      if (
        this.current !== null
        && this.current.documentKey === parsed.documentKey
        && parsed.epoch <= this.current.epoch
      ) {
        throw new WebMv3ProtocolError(
          'WEB_MV3_STALE_EPOCH',
          'snapshot epoch ' + parsed.epoch + ' must be greater than current epoch ' + this.current.epoch,
        );
      }
      next = parsed;
      source = 'snapshot';
    } else {
      if (this.current === null) {
        throw new WebMv3ProtocolError(
          'WEB_MV3_INVALID_DELTA',
          'delta received without a base snapshot',
        );
      }
      next = applyWebSnapshotDelta(this.current, parsed);
      source = 'delta';
    }
    const previousKey = this.current?.documentKey;
    const documentChanged = previousKey === undefined ? true : previousKey !== next.documentKey;
    this.current = next;
    this.revisionValue += 1;
    const update: WebMv3BridgeUpdate = {
      source,
      snapshot: next,
      nodes: this.nodes(),
      candidates: this.candidates(),
      documentChanged,
      revision: this.revisionValue,
    };
    this.options.onUpdate?.(update);
    return update;
  }

  /**
   * Plan a native text injection for an editable DOM block.
   *
   * - validates NodeTargetRef via validateNodeTargetRef;
   * - rejects a mismatched epoch with the shared StaleNodeError (expectedEpoch
   *   must equal the current snapshot epoch; callers re-observe first);
   * - rejects non-native (overlay/read-only) or password targets;
   * - carries expectedText so the content script verifies it edits the same
   *   text the snapshot saw.
   */
  planTextInjection(target: NodeTargetRef, text: string): WebTextInjectionCommand {
    const validTarget = validateNodeTargetRef(target);
    if (this.current === null) {
      throw new WebMv3BridgeError('WEB_MV3_NO_DOCUMENT', 'no web snapshot has been ingested');
    }
    if (validTarget.expectedEpoch !== this.current.epoch) {
      throw new StaleNodeError({
        nodeId: validTarget.nodeId,
        expectedEpoch: validTarget.expectedEpoch,
        currentEpoch: this.current.epoch,
        latestRev: this.revisionValue,
      });
    }
    const block = this.current.blocks.find(
      (candidate) => webBlockNodeId(this.current!.documentKey, candidate.ref) === validTarget.nodeId,
    );
    if (block === undefined || !block.visible) {
      throw new WebMv3BridgeError('WEB_MV3_TARGET_NOT_FOUND', 'target node is not in the current visible DOM structure');
    }
    if (webBlockWritable(block) !== 'native') {
      throw new WebMv3BridgeError('WEB_MV3_NOT_WRITABLE', 'target node is not natively writable (require editable and non-password)');
    }
    if (typeof text !== 'string') throw new TypeError('text must be a string');
    if (text.length === 0) throw new WebMv3BridgeError('WEB_MV3_EMPTY_TEXT', 'replacement text must not be empty');
    if (text.length > WEB_MV3_MAX_TEXT_CHARS) {
      throw new RangeError('text exceeds WEB_MV3_MAX_TEXT_CHARS (' + WEB_MV3_MAX_TEXT_CHARS + ')');
    }
    this.requestSequence += 1;
    return {
      kind: 'applyText',
      protocol: WEB_MV3_PROTOCOL,
      version: WEB_MV3_PROTOCOL_VERSION,
      requestId: 'web-mv3-cmd-' + this.requestSequence,
      tabId: this.current.tabId,
      documentKey: this.current.documentKey,
      epoch: this.current.epoch,
      nodeId: validTarget.nodeId,
      ref: block.ref,
      selector: block.selector,
      expectedText: block.text,
      text,
    };
  }
}
