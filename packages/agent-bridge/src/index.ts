import type {
  AgentAdapter,
  AgentProviderAdapter,
  AgentSessionRef,
  ContextBundle,
  ProviderHandoffPacket,
  ProviderKind,
  StreamEvent,
} from '@inframe/core-types';

export * from './acp.js';

/**
 * Legacy simple adapter bridge (kept for P1 quick wiring).
 */
export class AgentBridge {
  private adapters = new Map<string, AgentAdapter>();
  private activeId: string | null = null;

  register(adapter: AgentAdapter): void {
    this.adapters.set(adapter.id, adapter);
    if (!this.activeId) this.activeId = adapter.id;
  }

  setActive(id: string): void {
    if (!this.adapters.has(id)) {
      throw new Error(`AGENT_ADAPTER_NOT_FOUND: ${id}`);
    }
    this.activeId = id;
  }

  async invoke(ctx: ContextBundle, intent: string, onEvent: (e: StreamEvent) => void): Promise<void> {
    if (!this.activeId) {
      throw new Error('NO_ACTIVE_AGENT_ADAPTER');
    }
    const adapter = this.adapters.get(this.activeId)!;
    await adapter.invoke(ctx, intent, onEvent);
  }
}

/**
 * T3-style Universal Provider Router supporting multi-agent sessions
 * (DSH, Codex, Claude Code, Gemini CLI, OpenCode, ACP, Local) and mid-Frame handoff.
 */
export class UniversalProviderRouter {
  private providers = new Map<string, AgentProviderAdapter>();
  private sessions = new Map<string, AgentSessionRef>();

  registerProvider(provider: AgentProviderAdapter): void {
    this.providers.set(provider.id, provider);
  }

  listProviders(): AgentProviderAdapter[] {
    return [...this.providers.values()];
  }

  async startSession(providerId: string, anchorFingerprint: string): Promise<AgentSessionRef> {
    const provider = this.providers.get(providerId);
    if (!provider) throw new Error(`AGENT_ADAPTER_NOT_FOUND: ${providerId}`);
    const session = await provider.startSession(anchorFingerprint);
    this.sessions.set(session.sessionId, session);
    return session;
  }

  async handoffSession(
    currentSessionId: string,
    targetProviderId: string,
    packet: Omit<ProviderHandoffPacket, 'fromProviderId' | 'toProviderId'>,
  ): Promise<{ newSession: AgentSessionRef; handoff: ProviderHandoffPacket }> {
    const current = this.sessions.get(currentSessionId);
    if (!current) throw new Error(`SESSION_NOT_FOUND: ${currentSessionId}`);
    const target = this.providers.get(targetProviderId);
    if (!target) throw new Error(`AGENT_ADAPTER_NOT_FOUND: ${targetProviderId}`);

    const newSession = await target.startSession(packet.anchorFingerprint);
    this.sessions.set(newSession.sessionId, newSession);

    const handoff: ProviderHandoffPacket = {
      fromProviderId: current.providerId,
      toProviderId: targetProviderId,
      ...packet,
    };
    return { newSession, handoff };
  }

  async sendTurn(
    sessionId: string,
    ctx: ContextBundle,
    intent: string,
    onEvent: (e: StreamEvent) => void,
    handoff?: ProviderHandoffPacket,
  ): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error(`SESSION_NOT_FOUND: ${sessionId}`);
    const provider = this.providers.get(session.providerId);
    if (!provider) throw new Error(`AGENT_ADAPTER_NOT_FOUND: ${session.providerId}`);
    await provider.sendTurn(session, ctx, intent, onEvent, handoff);
  }
}

export class MockAgentAdapter implements AgentAdapter {
  id = 'mock-local';
  name = 'Mock Local Adapter (P1 Dev)';
  capabilities = { text: true, vision: false, act: false, stream: true };

  async invoke(ctx: ContextBundle, intent: string, onEvent: (e: StreamEvent) => void): Promise<void> {
    onEvent({ type: 'text', delta: `[${intent}] ` });
    onEvent({ type: 'text', delta: `Anchored on "${ctx.text.slice(0, 60)}"` });
    onEvent({
      type: 'svg',
      svg: `<svg xmlns="http://www.w3.org/2000/svg" width="240" height="80"><rect x="4" y="4" width="232" height="72" rx="8" fill="none" stroke="currentColor"/><text x="16" y="44" fill="currentColor" font-size="13">inframe P1 preview</text></svg>`,
    });
    onEvent({ type: 'done' });
  }
}

export class MockProviderAdapter implements AgentProviderAdapter {
  id: string;
  kind: ProviderKind;
  displayName: string;
  capabilities = { text: true, vision: false, act: false, stream: true, resumableSession: true };

  constructor(id: string, kind: ProviderKind, displayName: string) {
    this.id = id;
    this.kind = kind;
    this.displayName = displayName;
  }

  async startSession(anchorFingerprint: string): Promise<AgentSessionRef> {
    return {
      sessionId: `${this.id}:${anchorFingerprint}:${Date.now()}`,
      providerId: this.id,
      providerKind: this.kind,
      createdAt: Date.now(),
      anchorFingerprint,
    };
  }

  async sendTurn(
    _session: AgentSessionRef,
    ctx: ContextBundle,
    intent: string,
    onEvent: (e: StreamEvent) => void,
    handoff?: ProviderHandoffPacket,
  ): Promise<void> {
    const prefix = handoff ? `[handoff:${handoff.fromProviderId}->${handoff.toProviderId}] ` : '';
    onEvent({ type: 'text', delta: `${prefix}[${this.displayName}] ${intent}: ${ctx.text.slice(0, 40)}` });
    onEvent({ type: 'done' });
  }

  async cancelTurn(): Promise<void> {}
  async disposeSession(): Promise<void> {}
}

export type OpenAIAdapterOptions = {
  id?: string;
  name?: string;
  baseUrl: string;
  apiKey: string;
  model: string;
};

export class OpenAICompatibleAdapter implements AgentAdapter {
  id: string;
  name: string;
  capabilities = { text: true, vision: true, act: false, stream: true };
  private readonly opts: OpenAIAdapterOptions;

  constructor(opts: OpenAIAdapterOptions) {
    this.opts = opts;
    this.id = opts.id ?? 'openai-compatible';
    this.name = opts.name ?? `BYOK (${opts.model})`;
  }

  async invoke(ctx: ContextBundle, intent: string, onEvent: (e: StreamEvent) => void): Promise<void> {
    const res = await fetch(`${this.opts.baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.opts.apiKey}`,
      },
      body: JSON.stringify({
        model: this.opts.model,
        stream: false,
        messages: [
          {
            role: 'system',
            content: 'You are an in-place screen companion. Respond concisely for transparent overlay rendering.',
          },
          {
            role: 'user',
            content: `Intent: ${intent}\nContext: ${ctx.text}`,
          },
        ],
      }),
    });

    if (!res.ok) {
      throw new Error(`BYOK_UPSTREAM_ERROR: ${res.status}`);
    }
    const json = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const content = json.choices?.[0]?.message?.content ?? '';
    onEvent({ type: 'text', delta: content });
    onEvent({ type: 'done' });
  }
}
