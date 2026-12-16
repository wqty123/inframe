import { connect as connectNet } from 'node:net';
import type { Duplex } from 'node:stream';
import type { InframeRuntime } from './bridge.js';
import type { ActionOp, PaintOp, Rect, ReversibleAction, SceneCandidate } from './types.js';

export const LAYER1_PIPE_NAME = '\\\\.\\pipe\\inframe-layer1-v2';

export interface NativeCaptureFrameMeta {
  readonly frameSeq: number;
  readonly timestampQpcUs: number;
  readonly width: number;
  readonly height: number;
  readonly dirtyRects: readonly Rect[];
}

export interface NativeOcrWord {
  readonly text: string;
  readonly rect: Rect;
}

export interface NativeUiaNode {
  readonly name: string;
  readonly automationId: string;
  readonly className: string;
  readonly controlType: string;
  readonly processId: number;
  readonly rect: Rect;
  readonly enabled: boolean;
  readonly offscreen: boolean;
  readonly children: readonly NativeUiaNode[];
}

export interface NativeHotkeyEvent {
  readonly key: string;
  readonly pressed: boolean;
  readonly tsMs: number;
}

export interface NativeObserveRequest {
  readonly includeUia?: boolean;
  readonly includeOcr?: boolean;
  readonly includeCaptureMeta?: boolean;
  readonly uiaDepth?: number;
  readonly maxUiaNodes?: number;
}

export interface NativeObserveResult {
  readonly tsMs: number;
  readonly capture?: NativeCaptureFrameMeta;
  readonly ocrWords: readonly NativeOcrWord[];
  readonly uia: readonly NativeUiaNode[];
  readonly hotkeyEvents: readonly NativeHotkeyEvent[];
}

export interface Layer1Rpc {
  observe(req?: NativeObserveRequest): Promise<NativeObserveResult>;
  paint(op: PaintOp): Promise<void>;
  prepareAction(action: ActionOp): Promise<string>;
  previewAction(token: string): Promise<void>;
  commitAction(token: string): Promise<void>;
  rollbackAction(token: string): Promise<void>;
  shutdown(): Promise<void>;
  close(): void;
}

export class Layer1RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'Layer1RpcError';
  }
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

export interface WindowsLayer1IpcClientOptions {
  readonly pipePath?: string;
  readonly timeoutMs?: number;
  /** Injectable for tests and nonstandard hosts; production uses Node's named-pipe capable net.connect. */
  readonly connectTransport?: () => Duplex;
}

/**
 * newline-delimited JSON-RPC client for the Rust `win-layer1` daemon.
 * On Windows the default path is the local named pipe `\\.\pipe\inframe-layer1-v2`.
 */
export class WindowsLayer1IpcClient implements Layer1Rpc {
  private readonly pipePath: string;
  private readonly timeoutMs: number;
  private readonly connectTransport: (() => Duplex) | undefined;
  private stream: Duplex | null = null;
  private buffer = '';
  private nextId = 1;
  private readonly pending = new Map<number, PendingRequest>();

  constructor(options: WindowsLayer1IpcClientOptions = {}) {
    this.pipePath = options.pipePath ?? LAYER1_PIPE_NAME;
    this.timeoutMs = options.timeoutMs ?? 5_000;
    this.connectTransport = options.connectTransport;
  }

  async observe(req: NativeObserveRequest = {}): Promise<NativeObserveResult> {
    return (await this.call('layer1.observe', req)) as NativeObserveResult;
  }

  async paint(op: PaintOp): Promise<void> {
    await this.call('layer1.paint', op);
  }

  async prepareAction(action: ActionOp): Promise<string> {
    const result = (await this.call('layer1.act.prepare', action)) as { token?: unknown };
    if (typeof result?.token !== 'string' || result.token.length === 0) {
      throw new Layer1RpcError(-32000, 'layer1.act.prepare returned no token');
    }
    return result.token;
  }

  async previewAction(token: string): Promise<void> {
    await this.call('layer1.act.preview', { token });
  }

  async commitAction(token: string): Promise<void> {
    await this.call('layer1.act.commit', { token });
  }

  async rollbackAction(token: string): Promise<void> {
    await this.call('layer1.act.rollback', { token });
  }

  async shutdown(): Promise<void> {
    await this.call('layer1.shutdown', {});
  }

  close(): void {
    this.failAll(new Error('layer1 IPC client closed'));
    this.stream?.destroy();
    this.stream = null;
  }

  private transport(): Duplex {
    if (this.stream && !this.stream.destroyed) return this.stream;
    const stream = this.connectTransport ? this.connectTransport() : connectNet(this.pipePath);
    this.stream = stream;
    this.buffer = '';
    stream.on('data', (chunk: Buffer | string) => this.onData(chunk));
    stream.on('error', (err) => this.failAll(err instanceof Error ? err : new Error(String(err))));
    stream.on('close', () => this.failAll(new Error('layer1 IPC connection closed')));
    return stream;
  }

  private async call(method: string, params: unknown): Promise<unknown> {
    const stream = this.transport();
    const id = this.nextId;
    this.nextId += 1;
    const request = { jsonrpc: '2.0', id, method, params };
    const response = new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Layer1RpcError(-32001, `Timed out waiting for ${method}`));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
    });
    stream.write(`${JSON.stringify(request)}\n`, (err) => {
      if (!err) return;
      const pending = this.pending.get(id);
      if (pending) {
        clearTimeout(pending.timer);
        this.pending.delete(id);
        pending.reject(err);
      }
    });
    const result = await response;
    return result;
  }

  private onData(chunk: Buffer | string): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const newline = this.buffer.indexOf('\n');
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).trim();
      this.buffer = this.buffer.slice(newline + 1);
      if (!line) continue;
      let message: { id?: unknown; result?: unknown; error?: { code?: unknown; message?: unknown } };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        continue;
      }
      if (typeof message.id !== 'number') continue;
      const pending = this.pending.get(message.id);
      if (!pending) continue;
      clearTimeout(pending.timer);
      this.pending.delete(message.id);
      if (message.error) {
        pending.reject(
          new Layer1RpcError(
            typeof message.error.code === 'number' ? message.error.code : -32000,
            typeof message.error.message === 'string' ? message.error.message : 'layer1 RPC error',
          ),
        );
      } else {
        pending.resolve(message.result);
      }
    }
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
    this.pending.clear();
  }
}

/** Adapt one runtime ActionOp into the daemon's remote prepare/preview/commit/rollback lifecycle. */
export function createLayer1Action(op: ActionOp, client: Layer1Rpc): ReversibleAction {
  let token: string | null = null;
  const requireToken = (): string => {
    if (!token) throw new Error(`Layer1 action "${op.id}" has not been prepared`);
    return token;
  };
  return {
    op,
    prepare: async () => {
      token = await client.prepareAction(op);
    },
    preview: async () => {
      await client.previewAction(requireToken());
    },
    commit: async () => {
      await client.commitAction(requireToken());
    },
    rollback: async () => {
      await client.rollbackAction(requireToken());
    },
  };
}

/** Convert native OCR/UIA observations into zero-scenario SceneCandidate inputs for attention fusion. */
export function layer1SceneCandidates(native: NativeObserveResult, maxCandidates = 512): SceneCandidate[] {
  const candidates: SceneCandidate[] = [];
  const pushUia = (node: NativeUiaNode, path: string): void => {
    if (candidates.length >= maxCandidates) return;
    const label = node.name || node.automationId || node.className || node.controlType;
    if (!node.offscreen && node.rect.width > 0 && node.rect.height > 0 && label) {
      candidates.push({
        id: `uia:${path}`,
        kind: `uia.${node.controlType || 'element'}`,
        label,
        box: node.rect,
        ...(node.name ? { text: node.name } : {}),
      });
    }
    node.children.forEach((child, index) => pushUia(child, `${path}.${index}`));
  };
  native.uia.forEach((node, index) => pushUia(node, `${node.processId}:${index}`));
  native.ocrWords.forEach((word, index) => {
    if (candidates.length >= maxCandidates || !word.text.trim()) return;
    candidates.push({
      id: `ocr:${index}`,
      kind: 'ocr.word',
      label: word.text,
      box: word.rect,
      text: word.text,
    });
  });
  return candidates;
}

export interface Layer1RuntimeConnectorOptions {
  readonly pollMs?: number;
  readonly observe?: NativeObserveRequest;
  readonly maxCandidates?: number;
}

/**
 * Owns the runtime-side connection to the OS Layer 1 daemon:
 * polls WGC/UIA/OCR/hotkey observations into attention/scene state and forwards
 * paint/act primitives over the same local IPC connection.
 */
export class Layer1RuntimeConnector {
  private timer: NodeJS.Timeout | null = null;
  private polling = false;

  constructor(
    readonly runtime: InframeRuntime,
    readonly client: Layer1Rpc,
    private readonly options: Layer1RuntimeConnectorOptions = {},
  ) {}

  async paint(op: PaintOp) {
    const active = this.runtime.paint(op);
    await this.client.paint(op);
    return active;
  }

  async act(op: ActionOp, withPreview = false): Promise<void> {
    await this.runtime.act(createLayer1Action(op, this.client), withPreview);
  }

  async syncOnce(): Promise<NativeObserveResult> {
    const native = await this.client.observe({
      includeUia: true,
      includeOcr: true,
      includeCaptureMeta: true,
      uiaDepth: 4,
      maxUiaNodes: 512,
      ...this.options.observe,
    });
    for (const event of native.hotkeyEvents) {
      this.runtime.attention.ingest({ kind: 'hotkey', key: event.key, pressed: event.pressed, ts: event.tsMs });
    }
    this.runtime.ingestSceneCandidates(layer1SceneCandidates(native, this.options.maxCandidates ?? 512));
    return native;
  }

  startPolling(): void {
    if (this.timer) return;
    const pollMs = this.options.pollMs ?? 200;
    const tick = async (): Promise<void> => {
      if (this.polling) {
        this.timer = setTimeout(() => void tick(), pollMs);
        this.timer.unref();
        return;
      }
      this.polling = true;
      try {
        await this.syncOnce();
      } catch {
        // The daemon may be restarting; polling remains best-effort while explicit paint/act calls surface errors.
      } finally {
        this.polling = false;
        this.timer = setTimeout(() => void tick(), pollMs);
        this.timer.unref();
      }
    };
    this.timer = setTimeout(() => void tick(), 0);
    this.timer.unref();
  }

  stopPolling(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  async close(): Promise<void> {
    this.stopPolling();
    this.client.close();
  }
}
