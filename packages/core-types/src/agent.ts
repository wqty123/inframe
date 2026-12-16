import type { AnchorHandle } from './anchor.js';
import type { AttentionDecision, AttentionState } from './attention.js';
import type { Rect, Ref } from './primitives.js';

export type WeightedBlock = {
  ref: Ref;
  text: string;
  weight: number;
};

export type ContextBundle = {
  anchor: { handle: AnchorHandle; rect: Rect; fingerprint: string };
  text: string;
  weightedBlocks: WeightedBlock[];
  app: { name: string; windowId: string };
  page?: { url: string; title: string };
  attention: Pick<AttentionState, 'now' | 'confidence'>;
  screenshotRef?: string;
};

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'html'; html: string }
  | { type: 'svg'; svg: string }
  | { type: 'action'; name: string; args: Record<string, unknown> }
  | { type: 'done' };

export interface AgentAdapter {
  id: string;
  name: string;
  capabilities: { text: boolean; vision: boolean; act: boolean; stream: boolean };
  invoke(ctx: ContextBundle, intent: string, onEvent: (e: StreamEvent) => void): Promise<void>;
}

export interface SystemOneRouterPort {
  decide(ctx: ContextBundle, attention: AttentionState): Promise<AttentionDecision>;
}
