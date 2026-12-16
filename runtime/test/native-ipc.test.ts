import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  NativeLayer1Client,
  NativeLayer1Error,
  type NativeChildProcess,
  type NativeExitInfo,
} from '../src/index.js';

interface FakeRequest {
  id: number;
  method: string;
  params?: unknown;
}

type FakeHandler = (req: FakeRequest, child: FakeChild) => void;

/** Scriptable in-process stand-in for the spawned `win-layer1` child process. */
class FakeChild extends EventEmitter implements NativeChildProcess {
  readonly pid = 4242;
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly writes: string[] = [];
  killed = false;
  stdinEnded = false;
  private buffer = '';
  readonly stdin: { write(chunk: string | Uint8Array): boolean; end(): void };

  constructor(handler: FakeHandler) {
    super();
    this.stdin = {
      write: (chunk: string | Uint8Array): boolean => {
        const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        this.writes.push(text);
        this.buffer += text;
        let idx: number;
        while ((idx = this.buffer.indexOf('\n')) !== -1) {
          const line = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 1);
          if (line.trim().length === 0) continue;
          const req = JSON.parse(line) as FakeRequest;
          queueMicrotask(() => handler(req, this));
        }
        return true;
      },
      end: (): void => {
        this.stdinEnded = true;
      },
    };
  }

  kill(): boolean {
    this.killed = true;
    return true;
  }

  /** Emits one protocol response line. */
  respond(payload: unknown): void {
    this.raw(`${JSON.stringify(payload)}\n`);
  }

  /** Emits raw bytes on stdout (for framing / malformed-output tests). */
  raw(text: string): void {
    this.stdout.write(text);
  }

  exit(code: number | null, signal: NodeJS.Signals | null = null): void {
    this.emit('exit', code, signal);
  }

  emitError(err: Error): void {
    this.emit('error', err);
  }
}

interface Harness {
  client: NativeLayer1Client;
  child: FakeChild;
  setHandler(h: FakeHandler): void;
  spawnCount(): number;
}

function makeHarness(options: { timeoutMs?: number; maxLineBytes?: number; maxPending?: number; onExit?: (i: NativeExitInfo) => void; onDiagnostic?: (l: string) => void } = {}): Harness {
  let handler: FakeHandler = (req, child) => child.respond({ id: req.id, ok: true, result: { method: req.method } });
  let child!: FakeChild;
  let spawns = 0;
  const client = new NativeLayer1Client({
    binaryPath: 'fake-win-layer1',
    defaultTimeoutMs: options.timeoutMs ?? 500,
    ...(options.maxLineBytes !== undefined ? { maxLineBytes: options.maxLineBytes } : {}),
    ...(options.maxPending !== undefined ? { maxPending: options.maxPending } : {}),
    ...(options.onExit ? { onExit: options.onExit } : {}),
    ...(options.onDiagnostic ? { onDiagnostic: options.onDiagnostic } : {}),
    spawnFn: () => {
      spawns += 1;
      child = new FakeChild((req, c) => handler(req, c));
      return child;
    },
  });
  client.start();
  return {
    client,
    get child() {
      return child;
    },
    setHandler(h: FakeHandler) {
      handler = h;
    },
    spawnCount: () => spawns,
  };
}

async function rejectsWith(p: Promise<unknown>, code: string): Promise<NativeLayer1Error> {
  try {
    await p;
  } catch (err) {
    assert.ok(err instanceof NativeLayer1Error, `expected NativeLayer1Error, got ${String(err)}`);
    assert.equal(err.code, code, `expected code ${code}, got ${err.code}: ${err.message}`);
    return err;
  }
  assert.fail(`expected promise to reject with ${code}`);
}

describe('NativeLayer1Client framing & correlation', () => {
  it('correlates concurrent responses that arrive out of order and splits NDJSON frames', async () => {
    const h = makeHarness();
    const held: FakeRequest[] = [];
    h.setHandler((req, child) => {
      if (req.method === 'status') {
        child.respond({ id: req.id, ok: true, result: { method: req.method } });
        return;
      }
      held.push(req);
      if (held.length === 3) {
        // Respond to 2, then 3, then 1 across arbitrary chunk boundaries.
        const r2 = JSON.stringify({ id: held[1]!.id, ok: true, result: { tag: 'second' } }) + '\n';
        const r3 = JSON.stringify({ id: held[2]!.id, ok: true, result: { tag: 'third' } }) + '\n';
        const r1 = JSON.stringify({ id: held[0]!.id, ok: true, result: { tag: 'first' } }) + '\n';
        child.raw(r2.slice(0, 7));
        child.raw(r2.slice(7) + r3.slice(0, 3));
        child.raw(r3.slice(3) + r1);
      }
    });
    const p1 = h.client.request<{ tag: string }>('a', { n: 1 });
    const p2 = h.client.request<{ tag: string }>('b', { n: 2 });
    const p3 = h.client.request<{ tag: string }>('c', { n: 3 });
    assert.equal(h.client.pendingCount, 3);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    assert.deepEqual([r1.tag, r2.tag, r3.tag], ['first', 'second', 'third']);
    assert.equal(h.client.pendingCount, 0);
    // Each request was written as exactly one newline-terminated JSON object with a unique id.
    const frames = h.child.writes.join('').trim().split('\n').map((l) => JSON.parse(l) as FakeRequest);
    assert.equal(frames.length, 3);
    assert.deepEqual(frames.map((f) => f.method), ['a', 'b', 'c']);
    assert.equal(new Set(frames.map((f) => f.id)).size, 3);
    assert.deepEqual(frames[1]!.params, { n: 2 });
    // Typed convenience wrappers go through the same correlation path.
    assert.equal(await h.client.status().then((r) => r['method']), 'status');
    await h.client.shutdown();
    assert.equal(h.child.stdinEnded, true);
  });

  it('reads CRLF-framed responses and ignores blank lines', async () => {
    const h = makeHarness();
    h.setHandler((req, child) => child.raw(`\r\n${JSON.stringify({ id: req.id, ok: true, result: 42 })}\r\n`));
    assert.equal(await h.client.request<number>('x'), 42);
    await h.client.shutdown();
  });
});

describe('NativeLayer1Client error handling', () => {
  it('maps daemon error responses to NativeLayer1Error with code, message and id', async () => {
    const h = makeHarness();
    h.setHandler((req, child) =>
      child.respond({ id: req.id, ok: false, error: { code: 'PROTECTED_TARGET_BLOCKED', message: 'nope' } }),
    );
    const err = await rejectsWith(h.client.request('act/execute', { action: { kind: 'x' } }), 'PROTECTED_TARGET_BLOCKED');
    assert.equal(err.message, 'nope');
    assert.equal(typeof err.id, 'number');
    assert.equal(h.client.pendingCount, 0);
    // The client stays usable after a daemon-side error.
    h.setHandler((req, child) => child.respond({ id: req.id, ok: true, result: 'ok' }));
    assert.equal(await h.client.request<string>('status'), 'ok');
    await h.client.shutdown();
  });

  it('falls back to NATIVE_ERROR when the error object is missing or malformed', async () => {
    const h = makeHarness();
    h.setHandler((req, child) => child.respond({ id: req.id, ok: false }));
    const err = await rejectsWith(h.client.request('status'), 'NATIVE_ERROR');
    assert.match(err.message, /unspecified/);
    h.setHandler((req, child) => child.respond({ id: req.id, ok: false, error: 'boom' }));
    await rejectsWith(h.client.request('status'), 'NATIVE_ERROR');
    await h.client.shutdown();
  });

  it('rejects with TIMEOUT and drops a late response for the timed-out id', async () => {
    const h = makeHarness({ timeoutMs: 30 });
    let firstId = -1;
    h.setHandler((req, child) => {
      if (req.method === 'slow') {
        firstId = req.id;
        return; // never answers within the timeout
      }
      child.respond({ id: req.id, ok: true, result: 'fast' });
    });
    const err = await rejectsWith(h.client.request('slow'), 'TIMEOUT');
    assert.equal(err.id, firstId);
    assert.equal(h.client.pendingCount, 0);
    // A late reply for the expired id must not poison the stream or reject other requests.
    h.child.respond({ id: firstId, ok: true, result: 'too-late' });
    assert.equal(await h.client.request<string>('quick'), 'fast');
    assert.equal(h.client.state, 'ready');
    await h.client.shutdown();
  });

  it('rejects every pending request on malformed output and fails closed', async () => {
    const h = makeHarness();
    h.setHandler((req, child) => {
      if (req.method === 'a') setTimeout(() => child.raw('not-json-at-all\n'), 5);
    });
    const a = h.client.request('a');
    const b = h.client.request('b');
    await rejectsWith(a, 'PROTOCOL_ERROR');
    await rejectsWith(b, 'PROTOCOL_ERROR');
    assert.equal(h.client.pendingCount, 0);
    assert.equal(h.client.state, 'failed');
    assert.equal(h.child.killed, true);
    // Fail-closed: later requests are rejected with the same protocol error.
    await rejectsWith(h.client.request('c'), 'PROTOCOL_ERROR');
  });

  it('fails closed on a response with an unknown id', async () => {
    const h = makeHarness();
    h.setHandler((req, child) => {
      if (req.method === 'a') setTimeout(() => child.respond({ id: 999_999, ok: true, result: 1 }), 5);
    });
    const a = h.client.request('a');
    const b = h.client.request('b');
    const errA = await rejectsWith(a, 'PROTOCOL_ERROR');
    await rejectsWith(b, 'PROTOCOL_ERROR');
    assert.match(errA.message, /unknown id 999999/);
    assert.equal(h.client.state, 'failed');
    assert.equal(h.child.killed, true);
  });

  it('fails closed on non-object JSON, invalid ids and missing ok flags', async () => {
    for (const badLine of ['[1,2,3]\n', '"hello"\n', `${JSON.stringify({ id: 'x', ok: true })}\n`, `${JSON.stringify({ id: 1 })}\n`]) {
      const h = makeHarness();
      h.setHandler((_req, child) => setTimeout(() => child.raw(badLine), 5));
      await rejectsWith(h.client.request('a'), 'PROTOCOL_ERROR');
      assert.equal(h.client.state, 'failed');
    }
  });

  it('fails closed when a stdout line exceeds maxLineBytes without a newline', async () => {
    const h = makeHarness({ maxLineBytes: 64 });
    h.setHandler((_req, child) => setTimeout(() => child.raw('x'.repeat(200)), 5));
    const err = await rejectsWith(h.client.request('a'), 'PROTOCOL_ERROR');
    assert.match(err.message, /exceeded 64 bytes/);
    assert.equal(h.client.state, 'failed');
  });
});

describe('NativeLayer1Client process lifecycle', () => {
  it('rejects in-flight and later requests when the child exits unexpectedly', async () => {
    const exits: NativeExitInfo[] = [];
    const h = makeHarness({ onExit: (i) => exits.push(i) });
    const p1 = h.client.request('never-answered-1');
    const p2 = h.client.request('never-answered-2');
    h.child.exit(3, null);
    const e1 = await rejectsWith(p1, 'PROCESS_EXITED');
    await rejectsWith(p2, 'PROCESS_EXITED');
    assert.match(e1.message, /code 3/);
    assert.equal(h.client.state, 'closed');
    assert.equal(h.client.isRunning, false);
    assert.equal(exits.length, 1);
    assert.deepEqual(exits[0], { code: 3, signal: null, expected: false });
    await rejectsWith(h.client.request('after-exit'), 'PROCESS_EXITED');
    // Idempotent shutdown after the process is already gone.
    const info = await h.client.shutdown();
    assert.equal(info?.code, 3);
  });

  it('maps spawn errors and synchronous spawn throws to SPAWN_FAILED', async () => {
    // Asynchronous 'error' event.
    {
      let child!: FakeChild;
      const client = new NativeLayer1Client({
        binaryPath: 'fake',
        spawnFn: () => {
          child = new FakeChild(() => {});
          return child;
        },
      });
      client.start();
      const p = client.request('x');
      child.emitError(new Error('ENOENT'));
      await rejectsWith(p, 'SPAWN_FAILED');
      assert.equal(client.state, 'closed');
      await rejectsWith(client.request('y'), 'SPAWN_FAILED');
    }
    // Synchronous throw from spawn.
    {
      const client = new NativeLayer1Client({
        binaryPath: 'fake',
        spawnFn: () => {
          throw new Error('EACCES');
        },
      });
      assert.throws(() => client.start(), (e: unknown) => e instanceof NativeLayer1Error && e.code === 'SPAWN_FAILED');
      assert.equal(client.state, 'failed');
      await rejectsWith(client.request('x'), 'SPAWN_FAILED');
    }
  });

  it('shutdown sends the shutdown request, waits for exit, and is idempotent', async () => {
    const exits: NativeExitInfo[] = [];
    const h = makeHarness({ onExit: (i) => exits.push(i) });
    h.setHandler((req, child) => {
      if (req.method === 'shutdown') {
        child.respond({ id: req.id, ok: true, result: { stopped: true } });
        setTimeout(() => child.exit(0, null), 5);
      }
    });
    const info = await h.client.shutdown(500);
    assert.deepEqual(info, { code: 0, signal: null, expected: true });
    assert.equal(h.client.state, 'closed');
    assert.equal(exits.length, 1);
    assert.equal(exits[0]!.expected, true);
    assert.equal(h.child.killed, false);
    assert.equal(h.child.stdinEnded, true);
    assert.deepEqual(await h.client.shutdown(50), info);
    await rejectsWith(h.client.request('after'), 'PROCESS_EXITED');
  });

  it('shutdown kills a daemon that ignores the shutdown request', async () => {
    const h = makeHarness();
    h.setHandler(() => {
      /* never responds, never exits */
    });
    const info = await h.client.shutdown(40);
    assert.equal(h.child.stdinEnded, true);
    assert.equal(h.child.killed, true);
    assert.equal(h.client.state, 'closed');
    // The forced kill is not a protocol failure.
    assert.equal(info, null);
  });

  it('rejects new requests while closing and force-close rejects pending ones', async () => {
    const h = makeHarness();
    const held: number[] = [];
    h.setHandler((req) => held.push(req.id));
    const pending = h.client.request('holding');
    const closing = h.client.shutdown(1000);
    await rejectsWith(h.client.request('too-late'), 'CLIENT_CLOSING');
    h.client.close('test teardown');
    await rejectsWith(pending, 'CLIENT_CLOSED');
    await closing;
    assert.equal(h.client.state, 'closed');
  });

  it('rejects requests before start and when maxPending is exceeded', async () => {
    const idle = new NativeLayer1Client({ binaryPath: 'fake', spawnFn: () => new FakeChild(() => {}) });
    await rejectsWith(idle.request('x'), 'CLIENT_NOT_RUNNING');
    const h = makeHarness({ maxPending: 2 });
    h.setHandler(() => {});
    const a = h.client.request('a');
    const b = h.client.request('b');
    await rejectsWith(h.client.request('c'), 'TOO_MANY_PENDING');
    h.child.exit(0);
    await rejectsWith(a, 'PROCESS_EXITED');
    await rejectsWith(b, 'PROCESS_EXITED');
  });

  it('streams stderr diagnostics without affecting request correlation', async () => {
    const diags: string[] = [];
    const h = makeHarness({ onDiagnostic: (l) => diags.push(l) });
    h.child.stderr.write('win-layer1 v2.0.0 pid=1\npartial');
    h.child.stderr.write('-line\n');
    assert.equal(await h.client.request<string>('status').then((r) => String(r)), '[object Object]');
    assert.deepEqual(diags, ['win-layer1 v2.0.0 pid=1', 'partial-line']);
    await h.client.shutdown();
  });

  it('typed wrappers produce protocol-shaped requests', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      child.respond({ id: req.id, ok: true, result: {} });
    });
    await h.client.init({ capabilities: { overlay: false } });
    await h.client.applyOverlay([{ op: 'upsert', id: 'a', rect: { x: 1, y: 2, width: 3, height: 4 }, kind: 'text', content: 'hi', zIndex: 1 }]);
    await h.client.applyOverlay([
      {
        op: 'upsert',
        id: 'paper',
        rect: { x: 1, y: 2, width: 30, height: 12 },
        kind: 'callout',
        content: 'note',
        style: { adaptive: true, background: [250, 246, 238], margins: { left: 8, right: 8, top: 4, bottom: 4 }, textColor: [17, 24, 39] },
      },
    ]);
    await h.client.applyOverlay([{ op: 'clear_all' }]);
    await h.client.overlayBounds();
    await h.client.overlayControl({ action: 'move', x: 5, y: 6 });
    await h.client.snapshot({ mode: 'primary' });
    await h.client.uia({ maxDepth: 3, maxNodes: 10 });
    await h.client.ocr({ rect: { x: 0, y: 0, width: 10, height: 10 } });
    await h.client.registerHotkeys([{ id: 'trigger', key: 'space', modifiers: ['ctrl', 'alt'] }]);
    await h.client.pollHotkeys();
    await h.client.executeAction({ id: 'a1', kind: 'pointer.move', summary: 'move' }, { preview: true, confirmed: true });
    await h.client.rollback('a1');
    await h.client.rollback();
    await h.client.pollInput();
    assert.deepEqual(
      seen.map((s) => s.method),
      [
        'init',
        'overlay/apply',
        'overlay/apply',
        'overlay/apply',
        'overlay/bounds',
        'overlay/control',
        'sense/snapshot',
        'sense/uia',
        'sense/ocr',
        'hotkey/register',
        'hotkey/poll',
        'act/execute',
        'act/rollback',
        'act/rollback',
        'input/poll',
      ],
    );
    assert.deepEqual(seen[4]!.params, {});
    assert.deepEqual((seen[2]!.params as { ops: unknown[] }).ops[0], {
      op: 'upsert',
      id: 'paper',
      rect: { x: 1, y: 2, width: 30, height: 12 },
      kind: 'callout',
      content: 'note',
      style: { adaptive: true, background: [250, 246, 238], margins: { left: 8, right: 8, top: 4, bottom: 4 }, textColor: [17, 24, 39] },
    });
    assert.deepEqual(seen[9]!.params, { hotkeys: [{ id: 'trigger', key: 'space', modifiers: ['ctrl', 'alt'] }] });
    assert.deepEqual(seen[11]!.params, { action: { id: 'a1', kind: 'pointer.move', summary: 'move' }, preview: true, confirmed: true });
    assert.deepEqual(seen[12]!.params, { id: 'a1' });
    assert.deepEqual(seen[13]!.params, {});
    await h.client.shutdown();
  });

  it('AI wrappers emit protocol-shaped requests and surface typed daemon errors', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      if (req.method === 'ai/gaze') {
        child.respond({ id: req.id, ok: false, error: { code: 'BACKEND_UNAVAILABLE', message: 'stub build' } });
        return;
      }
      child.respond({ id: req.id, ok: true, result: { ok: true } });
    });
    const frame = { width: 8, height: 8, format: 'rgb8' as const, dataBase64: 'AAAA' };
    await h.client.aiStatus();
    await h.client.aiLoadModel('openseeface/track', 'C:/models/gaze.onnx');
    await h.client.aiValidateModel('openseeface/track', 'C:/models/gaze.onnx');
    await h.client.aiSegment(frame, [{ x: 4, y: 4 }]);
    await h.client.aiElements(1920, 1080, [{ box: [1, 2, 3, 4], confidence: 0.8, label: 'OK' }]);
    await h.client.aiAsrStart(['hello', 'world'], 0.03);
    await h.client.aiAsrPush('AAAA', true);
    await rejectsWith(h.client.aiGaze(frame, 42), 'BACKEND_UNAVAILABLE');
    assert.deepEqual(
      seen.map((s) => s.method),
      ['ai/status', 'ai/load-model', 'ai/validate-model', 'ai/segment', 'ai/elements', 'ai/asr/start', 'ai/asr/push', 'ai/gaze'],
    );
    assert.deepEqual(seen[0]!.params, {});
    assert.deepEqual(seen[1]!.params, { modelId: 'openseeface/track', modelPath: 'C:/models/gaze.onnx' });
    assert.deepEqual(seen[2]!.params, { modelId: 'openseeface/track', modelPath: 'C:/models/gaze.onnx' });
    assert.deepEqual(seen[3]!.params, { frame, points: [{ x: 4, y: 4 }] });
    assert.deepEqual(seen[4]!.params, { sourceWidth: 1920, sourceHeight: 1080, detections: [{ box: [1, 2, 3, 4], confidence: 0.8, label: 'OK' }] });
    assert.deepEqual(seen[5]!.params, { vocab: ['hello', 'world'], speechRmsThreshold: 0.03 });
    assert.deepEqual(seen[6]!.params, { pcmBase64: 'AAAA', flush: true });
    assert.deepEqual(seen[7]!.params, { frame, tsMs: 42 });
    await h.client.shutdown();
  });

  it('P3 anchor wrappers emit protocol-shaped requests', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      if (req.method === 'anchor/snapshot') {
        child.respond({
          id: req.id,
          ok: true,
          result: {
            foregroundHwnd: 42,
            windowCount: 2,
            windows: [
              { hwnd: 42, zOrder: 0, visible: true, minimized: false, clientRect: { x: 0, y: 0, width: 800, height: 600 } },
              { hwnd: 7, zOrder: 1, visible: true, minimized: false, clientRect: { x: 900, y: 0, width: 300, height: 200 } },
            ],
            target: { hwnd: 42, foreground: true, minimized: false, anchoredVisible: true, visibleRects: [{ x: 10, y: 20, width: 100, height: 50 }] },
            policy: 'on_foreground',
          },
        });
        return;
      }
      child.respond({ id: req.id, ok: true, result: { watching: true, events: [] } });
    });
    const snapshot = await h.client.anchorSnapshot(42, 'follow_surface');
    assert.equal(snapshot.target.anchoredVisible, true);
    assert.equal(snapshot.target.visibleRects[0]!.width, 100);
    assert.equal(snapshot.windows.length, 2);
    assert.equal(snapshot.windows[0]!.zOrder, 0);
    await h.client.anchorWatch(false);
    const polled = await h.client.anchorPoll();
    assert.deepEqual(polled.events, []);
    assert.deepEqual(seen.map((r) => r.method), ['anchor/snapshot', 'anchor/watch', 'anchor/poll']);
    assert.deepEqual(seen[0]!.params, { hwnd: 42, policy: 'follow_surface' });
    assert.deepEqual(seen[1]!.params, { enable: false });
    assert.deepEqual(seen[2]!.params, {});
    await h.client.shutdown();
  });

  it('P3-2 hook wrappers emit protocol-shaped requests and surface fail-closed errors', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      if (req.method === 'hook/attach' && (req.params as { processName?: string }).processName === 'notepad.exe') {
        child.respond({
          id: req.id,
          ok: false,
          error: { code: 'HOOK_NOT_WHITELISTED', message: 'process not whitelisted' },
        });
        return;
      }
      if (req.method === 'hook/overlay') {
        child.respond({ id: req.id, ok: true, result: { enabled: true, textLength: 5 } });
        return;
      }
      if (req.method === 'hook/attach') {
        child.respond({
          id: req.id,
          ok: true,
          result: { attached: true, pid: 4321, processName: 'game.exe', whitelist: ['game'], dllPath: 'C:/overlay.dll', graphicsApi: 'dx11', renderFrames: 6, visibleFrames: 3, lastTextLen: 5 },
        });
        return;
      }
      child.respond({
        id: req.id,
        ok: true,
        result: { attached: false, whitelist: ['game'], dllPath: 'C:/overlay.dll', graphicsApi: null, renderFrames: 0, visibleFrames: 0, lastTextLen: 0 },
      });
    });

    const initial = await h.client.hookStatus();
    assert.equal(initial.attached, false);
    assert.deepEqual(initial.whitelist, ['game']);

    await rejectsWith(h.client.hookAttach('notepad.exe'), 'HOOK_NOT_WHITELISTED');

    const attached = await h.client.hookAttach('game.exe');
    assert.equal(attached.attached, true);
    assert.equal(attached.pid, 4321);
    assert.equal(attached.graphicsApi, 'dx11');
    assert.equal(attached.renderFrames, 6);
    assert.equal(attached.visibleFrames, 3);
    assert.equal(attached.lastTextLen, 5);

    const overlay = await h.client.hookOverlay(true, 'hello', [10, 20, 30, 40]);
    assert.equal(overlay.textLength, 5);

    const detached = await h.client.hookDetach();
    assert.equal(detached.attached, false);
    assert.equal(detached.renderFrames, 0);
    assert.equal(detached.graphicsApi, null);

    assert.deepEqual(seen.map((r) => r.method), ['hook/status', 'hook/attach', 'hook/attach', 'hook/overlay', 'hook/detach']);
    assert.deepEqual(seen[0]!.params, {});
    assert.deepEqual(seen[1]!.params, { processName: 'notepad.exe' });
    assert.deepEqual(seen[2]!.params, { processName: 'game.exe' });
    assert.deepEqual(seen[3]!.params, { enabled: true, text: 'hello', box: [10, 20, 30, 40] });
    assert.deepEqual(seen[4]!.params, {});
    await h.client.shutdown();
  });

  it('issue #37 prewarm wrapper emits the ROI request and surfaces native errors', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      if (req.method === 'sense/prewarm' && (req.params as { includeOcr?: boolean }).includeOcr === false) {
        child.respond({ id: req.id, ok: false, error: { code: 'CAPTURE_DISABLED', message: 'capture disabled' } });
        return;
      }
      if (req.method === 'sense/prewarm') {
        child.respond({
          id: req.id,
          ok: true,
          result: {
            roi: { x: 704, y: 284, width: 512, height: 512 },
            uia: ['Open settings'],
            ocr: ['Settings'],
            background: [248, 250, 250],
            frameSeq: 12,
            frameHash: '4beff38f30e51d0a',
            reusedFrame: true,
            ringSize: 1,
            elapsedMs: 4,
            budgetMs: 50,
            withinBudget: true,
          },
        });
        return;
      }
      child.respond({ id: req.id, ok: true, result: {} });
    });

    const warm = await h.client.sensePrewarm({ x: 960, y: 540, size: 512 });
    assert.deepEqual(warm.roi, { x: 704, y: 284, width: 512, height: 512 });
    assert.deepEqual(warm.uia, ['Open settings']);
    assert.equal(warm.background[2], 250);
    assert.equal(warm.reusedFrame, true);
    assert.equal(warm.withinBudget, true);

    await rejectsWith(h.client.sensePrewarm({ includeOcr: false }), 'CAPTURE_DISABLED');

    assert.deepEqual(seen.map((r) => r.method), ['sense/prewarm', 'sense/prewarm']);
    assert.deepEqual(seen[0]!.params, { x: 960, y: 540, size: 512 });
    assert.deepEqual(seen[1]!.params, { includeOcr: false });
    await h.client.shutdown();
  });

  it('issue #37/#40 wrappers emit frame, L0, stream and nack protocol shapes', async () => {
    const h = makeHarness();
    const seen: FakeRequest[] = [];
    h.setHandler((req, child) => {
      seen.push(req);
      if (req.method === 'frame/create' || req.method === 'frame/duplicate') {
        child.respond({
          id: req.id,
          ok: true,
          result: { frameId: 'frame-1', handle: 123, offset: 0, size: 1024, width: 16, height: 16, stride: 64, encoding: 'bgra8' },
        });
        return;
      }
      if (req.method === 'frame/probe') {
        child.respond({
          id: req.id,
          ok: true,
          result: { frameId: 'frame-1', size: 1024, hashHex: '0123456789abcdef', firstByte: 0xa5, lastByte: 0x5a },
        });
        return;
      }
      child.respond({ id: req.id, ok: true, result: { ok: true, nacks: [] } });
    });
    const frame = await h.client.frameCreate(16, 16, 64);
    assert.equal(frame.frameId, 'frame-1');
    assert.equal(frame.handle, 123);
    assert.ok(!JSON.stringify(frame).includes('base64'));
    const dup = await h.client.frameDuplicate('frame-1', 5678);
    assert.equal(dup.handle, 123);
    assert.equal(dup.frameId, 'frame-1');
    const probe = await h.client.frameProbe('frame-1');
    assert.equal(probe.hashHex, '0123456789abcdef');
    assert.equal(probe.firstByte, 0xa5);
    assert.equal(probe.lastByte, 0x5a);
    await h.client.frameClose('frame-1');
    await h.client.frameCount();
    await h.client.paintL0Glow({ x: 1, y: 2, width: 3, height: 4 }, 99);
    await h.client.paintStream('s1', 'begin');
    await h.client.paintStream('s1', 'delta', { op: 'upsert', id: 'g', rect: { x: 0, y: 0, width: 8, height: 8 }, kind: 'outline', content: 'glow' });
    const input = await h.client.pollInput();
    assert.deepEqual(input.nacks, []);
    assert.deepEqual(seen.map((r) => r.method), [
      'frame/create',
      'frame/duplicate',
      'frame/probe',
      'frame/close',
      'frame/count',
      'paint/l0-glow',
      'paint/stream',
      'paint/stream',
      'input/poll',
    ]);
    assert.deepEqual(seen[1]!.params, { frameId: 'frame-1', pid: 5678 });
    assert.deepEqual(seen[2]!.params, { frameId: 'frame-1' });
    assert.deepEqual(seen[5]!.params, { rect: { x: 1, y: 2, width: 3, height: 4 }, tsMs: 99 });
    assert.deepEqual(seen[7]!.params, {
      streamId: 's1',
      phase: 'delta',
      op: { op: 'upsert', id: 'g', rect: { x: 0, y: 0, width: 8, height: 8 }, kind: 'outline', content: 'glow' },
    });
    await h.client.shutdown();
  });
});
