import type { ContextBundle, StreamEvent } from './agent.js';
import type { TimestampMs } from './primitives.js';

export type ProviderKind =
  | 'dsh'
  | 'codex'
  | 'claude-code'
  | 'gemini-cli'
  | 'opencode'
  | 'acp'
  | 'openai-compatible'
  | 'local';

export type PermissionMode =
  | 'observe_only'
  | 'ask_before_acting'
  | 'allow_routine_actions';

export type AgentSessionRef = {
  sessionId: string;
  providerId: string;
  providerKind: ProviderKind;
  externalThreadId?: string;
  createdAt: TimestampMs;
};

export type ProviderHandoffPacket = {
  fromProviderId: string;
  toProviderId: string;
  anchorFingerprint: string;
  summary: string;
  recentTurns: Array<{ role: 'user' | 'assistant'; content: string }>;
};

export interface AgentProviderAdapter {
  id: string;
  kind: ProviderKind;
  displayName: string;
  capabilities: {
    text: boolean;
    vision: boolean;
    act: boolean;
    stream: boolean;
    resumableSession: boolean;
  };
  startSession(anchorFingerprint: string): Promise<AgentSessionRef>;
  sendTurn(
    session: AgentSessionRef,
    ctx: ContextBundle,
    intent: string,
    onEvent: (e: StreamEvent) => void,
    handoff?: ProviderHandoffPacket,
  ): Promise<void>;
  cancelTurn(session: AgentSessionRef): Promise<void>;
  disposeSession(session: AgentSessionRef): Promise<void>;
}

export type InframeMcpToolName =
  | 'inframe_get_attention_context'
  | 'inframe_read_surface'
  | 'inframe_render_frame'
  | 'inframe_apply_policy'
  | 'inframe_revoke_policy'
  | 'inframe_recall_history';

export type McpToolCallResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; code: 'PERMISSION_DENIED' | 'APPROVAL_REQUIRED' | 'TOOL_NOT_FOUND' | 'INVALID_ARGS'; message: string };

export type DaemonOwnerLease = {
  ownerPid: number;
  dataDir: string;
  acquiredAt: TimestampMs;
  leaseToken: string;
};
