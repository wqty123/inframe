/**
 * Host ingestion for Web MV3 LivingNode generations (Refs #374).
 *
 * WebMv3Bridge produces validated LivingNodeWires + SceneCandidates. This module
 * connects those to the existing NewtypeRuntime public seam:
 *   - runtime.ingestSceneCandidates(candidates, hwnd) feeds observe / spotlight;
 *   - runtime.registerNodeEpoch(nodeId, epoch) enables verifyNodeTarget
 *     (E_STALE_NODE) for web nodes;
 *   - runtime.removeNodeEpoch(nodeId) records sinceRev removedIds for vanished
 *     DOM blocks.
 *
 * Only existing public runtime methods are used (no new MCP primitive, no
 * change to observe schema). registerNodeEpoch advances stateRev per node, so
 * consumers that poll sinceRev just observe a monotonically newer revision.
 */
import type { LivingNodeWire, NodeTargetRef } from '../living-node.js';
import type { SceneCandidate } from '../types.js';
import { WebMv3Bridge, type WebMv3BridgeOptions, type WebMv3BridgeUpdate } from './bridge.js';
import type { WebNodeProjectionLayout } from './structure.js';

/** Minimal structural view of the NewtypeRuntime APIs used here. */
export interface WebMv3RuntimeSink {
  ingestSceneCandidates(candidates: readonly SceneCandidate[], hwnd?: number): void;
  registerNodeEpoch(nodeId: string, epoch: number, tileHash?: string): void;
  removeNodeEpoch(nodeId: string): boolean;
  verifyNodeTarget?(target: NodeTargetRef, currentTileHash?: string): void;
}

export interface WebMv3HostIngestResult {
  /** Node ids whose epoch registration was created or advanced this update. */
  readonly registeredNodeIds: readonly string[];
  /** Previously known web node ids that vanished (removeNodeEpoch succeeded). */
  readonly removedNodeIds: readonly string[];
}

/** Tracks web node lifecycle and applies bridge updates to the host runtime. */
export class WebMv3HostIngestor {
  private readonly runtime: WebMv3RuntimeSink;
  private readonly hwnd: number;
  private readonly knownEpochs = new Map<string, number>();

  constructor(runtime: WebMv3RuntimeSink, layout: Pick<WebNodeProjectionLayout, 'hwnd'>) {
    if (!Number.isSafeInteger(layout.hwnd)) throw new RangeError('layout.hwnd must be a safe integer');
    this.runtime = runtime;
    this.hwnd = layout.hwnd;
  }

  /** Number of web node ids currently registered by this ingestor. */
  get knownNodeCount(): number {
    return this.knownEpochs.size;
  }

  /**
   * Apply one bridge update: scene candidates enter the existing observe
   * pipeline, new/advanced epochs are registered, and vanished web nodes are
   * removed (recording removedIds for the next observe).
   */
  apply(update: WebMv3BridgeUpdate): WebMv3HostIngestResult {
    this.runtime.ingestSceneCandidates(update.candidates, this.hwnd);

    const currentIds = new Set(update.nodes.map((node) => node.nodeId));
    const removedNodeIds: string[] = [];
    for (const nodeId of [...this.knownEpochs.keys()]) {
      if (currentIds.has(nodeId)) continue;
      const removed = this.runtime.removeNodeEpoch(nodeId);
      this.knownEpochs.delete(nodeId);
      if (removed) removedNodeIds.push(nodeId);
    }

    const registeredNodeIds: string[] = [];
    for (const node of update.nodes as readonly LivingNodeWire[]) {
      if (this.knownEpochs.get(node.nodeId) === node.epoch) continue;
      this.runtime.registerNodeEpoch(node.nodeId, node.epoch);
      this.knownEpochs.set(node.nodeId, node.epoch);
      registeredNodeIds.push(node.nodeId);
    }
    return { registeredNodeIds, removedNodeIds };
  }

  /** Forget bookkeeping (e.g. bridge reset). Does not mutate runtime state. */
  clear(): void {
    this.knownEpochs.clear();
  }
}

export interface CreateWebMv3RuntimeBridgeOptions extends WebMv3BridgeOptions {
  readonly runtime: WebMv3RuntimeSink;
}

/**
 * Convenience binder: creates a WebMv3Bridge whose onUpdate goes through a
 * WebMv3HostIngestor, then to the optional caller onUpdate.
 *
 *   const { bridge } = createWebMv3RuntimeBridge({ runtime, layout });
 *   bridge.ingest(frameFromServiceWorker);
 */
export function createWebMv3RuntimeBridge(
  options: CreateWebMv3RuntimeBridgeOptions,
): { readonly bridge: WebMv3Bridge; readonly ingestor: WebMv3HostIngestor } {
  const { runtime, ...bridgeOptions } = options;
  const ingestor = new WebMv3HostIngestor(runtime, bridgeOptions.layout);
  const bridge = new WebMv3Bridge({
    ...bridgeOptions,
    onUpdate: (update) => {
      ingestor.apply(update);
      options.onUpdate?.(update);
    },
  });
  return { bridge, ingestor };
}
