import type { TimestampMs } from './primitives.js';
import type { ContextBundle, StreamEvent } from './agent.js';

/**
 * Outbound agent providers understood by the T3-style UniversalProviderRouter.
 * `acp` covers any ACP v1 compliant agent, `local` covers in-process / BYOK models.
 */
export type ProviderKind =
  | 'dsh'
  | 'claude_code'
  | 'codex'
  | 'gemini_cli'
  | 'opencode'
  | 'acp'
  | 'local';

export type ProviderCapabilities = {
  text: boolean;
  vision: boolean;
  act: boolean;
  stream: boolean;
  resumableSession: boolean;
};

/**
 * Handle for one provider-side conversation bound to a screen anchor.
 * `sessionId` is opaque to the caller; `anchorFingerprint` records which
 * anchor the session was opened on so mid-Frame handoff can re-bind it.
 */
export type AgentSessionRef = {
  sessionId: string;
  providerId: string;
  providerKind: ProviderKind;
  createdAt: TimestampMs;
  anchorFingerprint?: string;
};

/**
 * Self-contained context handed to the target provider when a Frame is
 * migrated away from its current provider without dropping the thread.
 */
export type ProviderHandoffPacket = {
  fromProviderId: string;
  toProviderId: string;
  anchorFingerprint: string;
  reason: string;
  summary?: string;
  transcript?: readonly { role: 'user' | 'assistant'; text: string }[];
  pendingIntent?: string;
  metadata?: Record<string, unknown>;
};

export interface AgentProviderAdapter {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly displayName: string;
  readonly capabilities: ProviderCapabilities;
  startSession(anchorFingerprint: string): Promise<AgentSessionRef>;
  sendTurn(
    session: AgentSessionRef,
    ctx: ContextBundle,
    intent: string,
    onEvent: (e: StreamEvent) => void,
    handoff?: ProviderHandoffPacket,
  ): Promise<void>;
  cancelTurn(sessionId: string): Promise<void>;
  disposeSession(sessionId: string): Promise<void>;
}

/**
 * Routing port consumed by orchestration layers that only need to pick a
 * provider/session, not to own adapter internals.
 */
export interface ProviderRouterPort {
  listProviders(): readonly AgentProviderAdapter[];
  startSession(providerId: string, anchorFingerprint: string): Promise<AgentSessionRef>;
  handoffSession(
    currentSessionId: string,
    targetProviderId: string,
    packet: Omit<ProviderHandoffPacket, 'fromProviderId' | 'toProviderId'>,
  ): Promise<{ newSession: AgentSessionRef; handoff: ProviderHandoffPacket }>;
}
