import type { AgentAdapter, ContextBundle, StreamEvent } from '@inframe/core-types';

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
