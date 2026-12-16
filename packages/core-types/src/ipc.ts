import type { AnchorHandle, AnchorUpdate } from './anchor.js';
import type { AttentionEvent } from './attention.js';
import type { DirtyTileBatch } from './policy.js';
import type { Rect, TimestampMs } from './primitives.js';

export type GpuTextureRef = {
  sharedHandle: string;
  adapterLuid: string;
  width: number;
  height: number;
  format: 'BGRA8_UNORM';
};

export type DaemonToCoreMessage =
  | { jsonrpc: '2.0'; method: 'attention.event'; params: AttentionEvent }
  | { jsonrpc: '2.0'; method: 'anchor.update'; params: AnchorUpdate }
  | { jsonrpc: '2.0'; method: 'dirty_tiles.batch'; params: DirtyTileBatch & { texture?: GpuTextureRef } };

export type CoreToDaemonMessage =
  | { jsonrpc: '2.0'; id: number; method: 'anchor.create'; params: { anchorId: string; handle: AnchorHandle; rect: Rect } }
  | { jsonrpc: '2.0'; id: number; method: 'anchor.release'; params: { anchorId: string } }
  | { jsonrpc: '2.0'; id: number; method: 'surface.render_frame'; params: { frameId: string; rect: Rect; html?: string; svg?: string; ts: TimestampMs } }
  | { jsonrpc: '2.0'; id: number; method: 'hook.attach'; params: { pid: number; backends: string[] } }
  | { jsonrpc: '2.0'; id: number; method: 'hook.detach'; params: { pid: number } };
