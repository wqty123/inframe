import type { ContextBundle, Rect } from '@inframe/core-types';
import { AttentionBus } from '@inframe/attention-bus';
import { TriggerRouter, type InputSnapshot } from '@inframe/trigger-router';
import {
  FrameController,
  inheritSurfaceTheme,
  placeInBlankSpace,
  type FrameState,
  type RGB,
} from '@inframe/surface-renderer';
import { AgentBridge, MockAgentAdapter } from '@inframe/agent-bridge';
import { InMemoryLedgerStore, type LedgerStore } from '@inframe/ledger-store';

export type LifecycleState = 'STOPPED' | 'STARTING' | 'ACTIVE' | 'PAUSED' | 'STOPPING';

export class InframePlugin {
  readonly attentionBus = new AttentionBus();
  readonly triggerRouter = new TriggerRouter();
  readonly frames = new FrameController();
  readonly agentBridge = new AgentBridge();
  readonly ledger: LedgerStore;

  private state: LifecycleState = 'STOPPED';
  private sessionId = '';
  private hostToken = '';

  constructor(ledger: LedgerStore = new InMemoryLedgerStore()) {
    this.ledger = ledger;
    this.agentBridge.register(new MockAgentAdapter());
  }

  getState(): LifecycleState {
    return this.state;
  }

  start(sessionId = `sess_${Date.now()}`): void {
    if (this.state !== 'STOPPED') return;
    this.state = 'STARTING';
    this.sessionId = sessionId;
    this.hostToken = `host_${Math.random().toString(36).slice(2, 10)}`;
    this.triggerRouter.setPaused(false);
    this.state = 'ACTIVE';
  }

  pause(): void {
    if (this.state !== 'ACTIVE') return;
    this.triggerRouter.setPaused(true);
    this.state = 'PAUSED';
  }

  resume(): void {
    if (this.state !== 'PAUSED') return;
    this.triggerRouter.setPaused(false);
    this.state = 'ACTIVE';
  }

  stop(): void {
    if (this.state === 'STOPPED') return;
    this.state = 'STOPPING';
    this.triggerRouter.setPaused(true);
    this.frames.closeAll();
    this.attentionBus.reset();
    this.state = 'STOPPED';
  }

  async dispatchInput(
    input: InputSnapshot,
    ctx: ContextBundle,
    opts: {
      intent: string;
      viewport: { width: number; height: number };
      occupiedRects?: Rect[];
      sampledBg?: RGB;
      nowTs?: number;
    },
  ): Promise<FrameState | null> {
    if (this.state !== 'ACTIVE') return null;

    const nowTs = opts.nowTs ?? Date.now();
    const attention = this.attentionBus.getState(nowTs);
    const matched = this.triggerRouter.evaluate(input, attention);
    if (matched.length === 0) return null;

    const frameId = `frame_${nowTs}`;
    const placement = placeInBlankSpace(
      ctx.anchor.rect,
      { width: 320, height: 180 },
      opts.viewport,
      opts.occupiedRects ?? [],
    );
    const theme = inheritSurfaceTheme(opts.sampledBg ?? { r: 255, g: 255, b: 255 });
    const frame = this.frames.open(frameId, placement, theme, this.hostToken);

    const openEvent = this.ledger.appendEvent({
      ts: nowTs,
      sessionId: this.sessionId,
      kind: 'frame_open',
      anchorFingerprint: ctx.anchor.fingerprint,
      payload: { frameId, intent: opts.intent, side: placement.side },
    });

    await this.agentBridge.invoke(ctx, opts.intent, (ev) => {
      this.frames.applyStreamEvent(frameId, ev);
    });

    this.ledger.upsertSpatialRecall({
      anchorFingerprint: ctx.anchor.fingerprint,
      appName: ctx.app.name,
      pageUrl: ctx.page?.url,
      lastRect: ctx.anchor.rect,
      summary: frame.text.slice(0, 120),
      lastEventId: openEvent.id,
      updatedAt: Date.now(),
    });

    return frame;
  }
}
