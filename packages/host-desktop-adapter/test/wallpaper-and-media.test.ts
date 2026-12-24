import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  CopilotMediaSession,
  DesktopWallpaperError,
  LocalMediaStreamBridge,
  MediaBridgeError,
  createDesktopWallpaperReplaceAction,
  type AudioChunkInput,
  type DesktopWallpaperPort,
  type DesktopWallpaperReplaceOptions,
  type DesktopWallpaperSnapshot,
  type EncodedPacketDraft,
  type EncoderConfig,
  type MediaEncoderPort,
  type TranscriptPlanSource,
  type VideoFrameInput,
} from '../src/index.js';
import {
  InMemoryLedgerStore,
  TransactionCoordinator,
  type LedgerEntry,
  type LedgerStore,
} from '@inframe/ledger-store';
import {
  LiveCopilotController,
  type CopilotEvent,
  type CopilotPlan,
} from '@inframe/live-copilot';
import type { IReversibleAction } from '@inframe/core-types';

// ------------------------------------------------------------------ helpers

async function expectCode(fn: () => unknown, ctor: new (...args: never[]) => Error, code: string, pattern?: RegExp): Promise<Error> {
  try {
    await fn();
  } catch (err) {
    assert.ok(err instanceof ctor, `expected ${ctor.name}, got ${String(err)}`);
    assert.equal((err as Error & { code?: string }).code, code);
    if (pattern) assert.match(err.message, pattern);
    return err;
  }
  assert.fail(`expected rejection with ${code}`);
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 2_000; i += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function makeWallpaper(initial: DesktopWallpaperSnapshot | null) {
  let current = initial;
  const setCalls: Array<{ path: string; monitorId?: string }> = [];
  const port: DesktopWallpaperPort = {
    async getWallpaper(monitorId) {
      if (!current) return null;
      return monitorId === undefined ? { ...current } : { ...current, monitorId };
    },
    async setWallpaper(path, monitorId) {
      setCalls.push({ path, ...(monitorId === undefined ? {} : { monitorId }) });
      current = { path, hash: `h_${path}` };
    },
  };
  return { port, setCalls, getCurrent: () => current };
}

// ------------------------------------------------------------------ wallpaper

describe('@inframe/host-desktop-adapter — desktop wallpaper reversible action', () => {
  it('validates options and builds wallpaper_replace metadata', () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    assert.throws(
      () => createDesktopWallpaperReplaceAction(fake.port, { sessionId: '', newWallpaperPath: 'C:/new.png' }),
      (err: unknown) => err instanceof DesktopWallpaperError && err.code === 'WALLPAPER_REPLACE_INVALID',
    );
    assert.throws(
      () => createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's1', newWallpaperPath: '   ' }),
      (err: unknown) => err instanceof DesktopWallpaperError && err.code === 'WALLPAPER_REPLACE_INVALID',
    );

    const primary = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 'sess_wp', newWallpaperPath: 'C:/assets/edited.png' });
    assert.equal(primary.metadata.kind, 'wallpaper_replace');
    assert.equal(primary.metadata.sessionId, 'sess_wp');
    assert.match(primary.metadata.actionId, /^wallpaper_replace:primary:/);
    assert.equal(primary.metadata.description, 'Replace wallpaper with C:/assets/edited.png');

    const secondary = createDesktopWallpaperReplaceAction(fake.port, {
      sessionId: 'sess_wp',
      newWallpaperPath: 'C:/assets/mon2.png',
      monitorId: 'DISPLAY2',
      actionId: 'act_wp_2',
      description: '换壁纸',
    });
    assert.equal(secondary.metadata.actionId, 'act_wp_2');
    assert.equal(secondary.metadata.description, '换壁纸');
    assert.match(
      createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'x', monitorId: 'DISPLAY2' }).metadata.actionId,
      /^wallpaper_replace:DISPLAY2:/,
    );
  });

  it('requires prepare() and fails loudly when the previous wallpaper cannot be resolved or mismatches', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const action = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await expectCode(() => action.commit(), DesktopWallpaperError, 'WALLPAPER_ACTION_NOT_PREPARED');
    await expectCode(() => action.preview?.(), DesktopWallpaperError, 'WALLPAPER_ACTION_NOT_PREPARED');
    // rollback before anything was applied is a silent no-op
    await action.rollback();
    assert.equal(fake.setCalls.length, 0);

    const missing = makeWallpaper(null);
    const missingAction = createDesktopWallpaperReplaceAction(missing.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await expectCode(() => missingAction.prepare(), DesktopWallpaperError, 'WALLPAPER_UNAVAILABLE');
    await expectCode(() => missingAction.commit(), DesktopWallpaperError, 'WALLPAPER_ACTION_NOT_PREPARED');

    const throwingPort: DesktopWallpaperPort = {
      getWallpaper: async () => {
        throw new Error('COM ERROR 0x80070005');
      },
      setWallpaper: async () => {},
    };
    const throwingAction = createDesktopWallpaperReplaceAction(throwingPort, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await expectCode(() => throwingAction.prepare(), DesktopWallpaperError, 'WALLPAPER_UNAVAILABLE', /0x80070005/);

    const guarded = createDesktopWallpaperReplaceAction(fake.port, {
      sessionId: 's',
      newWallpaperPath: 'C:/new.png',
      expectedPreviousHash: 'h_other',
    });
    await expectCode(() => guarded.prepare(), DesktopWallpaperError, 'WALLPAPER_PREVIOUS_MISMATCH');
    assert.equal(fake.setCalls.length, 0);
  });

  it('prepares, commits and rolls back without touching the original file twice', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const action = createDesktopWallpaperReplaceAction(fake.port, {
      sessionId: 'sess_wp',
      newWallpaperPath: 'C:/assets/edited.png',
      monitorId: 'DISPLAY1',
      expectedPreviousHash: 'h_old',
    });

    await action.prepare();
    const payload = await action.commit();
    assert.deepEqual(payload, {
      monitorId: 'DISPLAY1',
      previousWallpaperPath: 'C:/wall/orig.jpg',
      previousHash: 'h_old',
      newWallpaperPath: 'C:/assets/edited.png',
    });
    assert.deepEqual(fake.setCalls, [{ path: 'C:/assets/edited.png', monitorId: 'DISPLAY1' }]);
    assert.equal(fake.getCurrent()?.path, 'C:/assets/edited.png');

    await action.rollback();
    assert.deepEqual(fake.setCalls, [
      { path: 'C:/assets/edited.png', monitorId: 'DISPLAY1' },
      { path: 'C:/wall/orig.jpg', monitorId: 'DISPLAY1' },
    ]);
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');

    // Repeated rollback is a no-op.
    await action.rollback();
    assert.equal(fake.setCalls.length, 2);
  });

  it('preview applies the new wallpaper once and is undone by rollback or completed by commit', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const previewed = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/assets/p.png' });
    await previewed.prepare();
    await previewed.preview?.();
    assert.equal(fake.getCurrent()?.path, 'C:/assets/p.png');
    assert.equal(fake.setCalls.length, 1);
    await previewed.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    assert.equal(fake.setCalls.length, 2);

    const committed = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/assets/c.png' });
    await committed.prepare();
    await committed.preview?.();
    const payload = await committed.commit();
    assert.equal(payload.newWallpaperPath, 'C:/assets/c.png');
    assert.equal(fake.setCalls.length, 3); // commit does not re-apply after preview
    assert.equal(fake.getCurrent()?.path, 'C:/assets/c.png');
  });

  it('integrates with TransactionCoordinator and logs action_exec for commit and rollbackAll', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const base = new InMemoryLedgerStore();
    const appended: LedgerEntry[] = [];
    const ledger: LedgerStore = {
      appendEvent: (entry) => {
        const stored = base.appendEvent(entry);
        appended.push(stored);
        return stored;
      },
      upsertSpatialRecall: (record) => base.upsertSpatialRecall(record),
      lookupSpatialRecall: (key) => base.lookupSpatialRecall(key),
      getCachedTransform: (textHash, targetLang, policyId) => base.getCachedTransform(textHash, targetLang, policyId),
      putCachedTransform: (record) => base.putCachedTransform(record),
      clearAll: () => base.clearAll(),
    };
    const coordinator = new TransactionCoordinator(ledger);

    const action = createDesktopWallpaperReplaceAction(fake.port, {
      sessionId: 'sess_g',
      newWallpaperPath: 'C:/inframe-assets/wallpaper_purple.png',
      monitorId: 'DISPLAY1',
      expectedPreviousHash: 'h_old',
    });
    const record = await coordinator.execute(action, true);
    assert.equal(record.state, 'committed');
    assert.equal(record.metadata.kind, 'wallpaper_replace');
    assert.equal(fake.getCurrent()?.path, 'C:/inframe-assets/wallpaper_purple.png');
    assert.equal(appended.length, 1);
    const commitEntry = appended[0] as LedgerEntry;
    assert.equal(commitEntry.kind, 'action_exec');
    assert.equal(commitEntry.sessionId, 'sess_g');
    assert.equal(commitEntry.payload.kind, 'wallpaper_replace');
    assert.equal(commitEntry.payload.previousWallpaperPath, 'C:/wall/orig.jpg');
    assert.equal(commitEntry.payload.newWallpaperPath, 'C:/inframe-assets/wallpaper_purple.png');
    assert.equal(commitEntry.payload.monitorId, 'DISPLAY1');

    const report = await coordinator.rollbackAll();
    assert.deepEqual(report, { totalAttempted: 1, succeededIds: [action.metadata.actionId], failed: [] });
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    assert.equal(appended.length, 2);
    assert.equal(appended[1]?.payload.state, 'rolled_back');
    assert.equal(coordinator.getActiveCount(), 0);
  });
});

// ------------------------------------------------------------------ media bridge

class FakeEncoder implements MediaEncoderPort {
  readonly configs: EncoderConfig[] = [];
  readonly encodeCalls: Array<{ seq: number; tsMs: number }> = [];
  closed = 0;
  failConfigure: Error | null = null;
  failClose: Error | null = null;
  dropNext = false;

  constructor(readonly kind: 'video' | 'audio') {}

  async configure(config: EncoderConfig): Promise<void> {
    if (this.failConfigure) throw this.failConfigure;
    this.configs.push(config);
  }

  async encode(frame: VideoFrameInput | AudioChunkInput, context: { readonly seq: number }): Promise<EncodedPacketDraft | null> {
    this.encodeCalls.push({ seq: context.seq, tsMs: frame.tsMs });
    if (this.dropNext) {
      this.dropNext = false;
      return null;
    }
    return {
      tsMs: frame.tsMs,
      durationMs: this.kind === 'video' ? 33 : 20,
      keyFrame: context.seq === 1,
      payload: new Uint8Array([context.seq, this.kind === 'video' ? 1 : 2, 3]),
    };
  }

  async close(): Promise<void> {
    this.closed += 1;
    if (this.failClose) throw this.failClose;
  }
}

function makeBridge(
  encoder: FakeEncoder,
  overrides: { readonly maxQueuedPackets?: number; readonly video?: boolean; readonly onPacket?: (p: unknown) => void } = {},
) {
  const audioEncoder = new FakeEncoder('audio');
  const packets: Array<Record<string, unknown>> = [];
  const bridge = new LocalMediaStreamBridge(
    {
      sessionId: 'sess_media',
      video: overrides.video === false ? undefined : { codec: 'vp8', width: 640, height: 360, fps: 30, bitrateKbps: 800 },
      audio: { codec: 'opus', sampleRateHz: 48000, channels: 1, bitrateKbps: 32 },
      ...(overrides.maxQueuedPackets === undefined ? {} : { maxQueuedPackets: overrides.maxQueuedPackets }),
    },
    {
      videoEncoder: encoder,
      audioEncoder,
      onPacket: overrides.onPacket ? (p) => overrides.onPacket?.(p) : (p) => packets.push(p as unknown as Record<string, unknown>),
    },
  );
  return { bridge, audioEncoder, packets };
}

function videoFrame(tsMs: number): VideoFrameInput {
  return { tsMs, width: 640, height: 360, keyFrameRequested: false };
}

function audioChunk(tsMs: number): AudioChunkInput {
  return { tsMs, sampleRateHz: 48000, channels: 1, pcm16: new Int16Array([1, 2, 3, 4]) };
}

describe('@inframe/host-desktop-adapter — LocalMediaStreamBridge', () => {
  it('validates configuration at construction', () => {
    const video = new FakeEncoder('video');
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: '', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } }, { videoEncoder: video }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: 's' }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: 's', audio: { codec: 'opus', sampleRateHz: 48000, channels: 1 } }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    for (const badVideo of [
      { codec: '', width: 640, height: 360, fps: 30 },
      { codec: 'vp8', width: 0, height: 360, fps: 30 },
      { codec: 'vp8', width: 640, height: 360, fps: 0 },
      { codec: 'vp8', width: 640.5, height: 360, fps: 30 },
    ]) {
      assert.throws(
        () => new LocalMediaStreamBridge({ sessionId: 's', video: badVideo }, { videoEncoder: video }),
        (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
      );
    }
    for (const badAudio of [
      { codec: '', sampleRateHz: 48000, channels: 1 },
      { codec: 'opus', sampleRateHz: 0, channels: 1 },
      { codec: 'opus', sampleRateHz: 48000, channels: 0 },
    ]) {
      assert.throws(
        () => new LocalMediaStreamBridge({ sessionId: 's', audio: badAudio }, { audioEncoder: new FakeEncoder('audio') }),
        (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
      );
    }
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 }, maxQueuedPackets: 0 }, { videoEncoder: video }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
  });

  it('configures both encoders on start, rolls back a partial failure and stops idempotently', async () => {
    const video = new FakeEncoder('video');
    const { bridge, audioEncoder } = makeBridge(video);
    assert.equal(bridge.getState(), 'idle');
    await expectCode(() => bridge.pushVideoFrame(videoFrame(0)), MediaBridgeError, 'MEDIA_NOT_STREAMING');

    await bridge.start();
    assert.equal(bridge.getState(), 'streaming');
    assert.deepEqual(video.configs, [{ kind: 'video', codec: 'vp8', width: 640, height: 360, fps: 30, bitrateKbps: 800 }]);
    assert.deepEqual(audioEncoder.configs, [{ kind: 'audio', codec: 'opus', sampleRateHz: 48000, channels: 1, bitrateKbps: 32 }]);
    await expectCode(() => bridge.start(), MediaBridgeError, 'MEDIA_BRIDGE_ALREADY_STREAMING');

    await bridge.stop();
    assert.equal(bridge.getState(), 'stopped');
    assert.equal(video.closed, 1);
    assert.equal(audioEncoder.closed, 1);
    await bridge.stop();
    assert.equal(video.closed, 1);
    await expectCode(() => bridge.pushAudioChunk(audioChunk(0)), MediaBridgeError, 'MEDIA_NOT_STREAMING');

    // Audio configure failure: the already configured video encoder is closed and state becomes failed.
    const video2 = new FakeEncoder('video');
    const { bridge: failing, audioEncoder: badAudio } = makeBridge(video2);
    badAudio.failConfigure = new Error('opus encoder missing');
    await expectCode(() => failing.start(), MediaBridgeError, 'MEDIA_ENCODER_CONFIGURE_FAILED', /opus encoder missing/);
    assert.equal(video2.closed, 1);
    assert.equal(failing.getState(), 'failed');
    assert.equal(video2.configs.length, 1);
  });

  it('encodes video and audio frames into sequenced packets and counts encoder drops', async () => {
    const video = new FakeEncoder('video');
    const { bridge, audioEncoder, packets } = makeBridge(video, { onPacket: () => {} });
    const captured: Array<Record<string, unknown>> = [];
    // Re-create with a capturing sink to assert packet contents.
    const bridge2Video = new FakeEncoder('video');
    const bridge2Audio = new FakeEncoder('audio');
    const bridge2 = new LocalMediaStreamBridge(
      { sessionId: 'sess_media', callId: 'call_42', video: { codec: 'vp8', width: 640, height: 360, fps: 30 }, audio: { codec: 'opus', sampleRateHz: 48000, channels: 1 }, maxQueuedPackets: 8 },
      { videoEncoder: bridge2Video, audioEncoder: bridge2Audio, onPacket: (p) => captured.push(p as unknown as Record<string, unknown>) },
    );
    void video;
    void audioEncoder;
    void packets;
    void bridge;

    await bridge2.start();
    const p1 = await bridge2.pushVideoFrame(videoFrame(100));
    const p2 = await bridge2.pushVideoFrame(videoFrame(133));
    const p3 = await bridge2.pushAudioChunk(audioChunk(110));
    assert.ok(p1 !== null && p2 !== null && p3 !== null);
    assert.equal(captured.length, 3);

    const first = captured[0] as Record<string, unknown>;
    assert.equal(first.kind, 'video');
    assert.equal(first.sessionId, 'sess_media');
    assert.equal(first.callId, 'call_42');
    assert.equal(first.trackSeq, 1);
    assert.equal(first.tsMs, 100);
    assert.equal(first.durationMs, 33);
    assert.equal(first.keyFrame, true);
    assert.equal(first.codec, 'vp8');
    assert.equal(first.byteLength, 3);
    assert.deepEqual(Array.from(first.payload as Uint8Array), [1, 1, 3]);

    const second = captured[1] as Record<string, unknown>;
    assert.equal(second.trackSeq, 2);
    assert.equal(second.keyFrame, false);

    const third = captured[2] as Record<string, unknown>;
    assert.equal(third.kind, 'audio');
    assert.equal(third.trackSeq, 1);
    assert.equal(third.codec, 'opus');
    assert.equal(third.keyFrame, true);
    assert.deepEqual(Array.from(third.payload as Uint8Array), [1, 2, 3]);

    // Encoder returning null counts as an encoder-side drop.
    bridge2Video.dropNext = true;
    const dropped = await bridge2.pushVideoFrame(videoFrame(166));
    assert.equal(dropped, null);
    assert.deepEqual(bridge2.getStats(), {
      state: 'streaming',
      videoFramesIn: 3,
      audioChunksIn: 1,
      packetsEncoded: 3,
      videoPacketsOut: 2,
      audioPacketsOut: 1,
      droppedOldest: 0,
      droppedByEncoder: 1,
      sinkFailures: 0,
      queuedPackets: 0,
      transcriptsSeen: 0,
    });
    assert.deepEqual(bridge2Video.encodeCalls.map((c) => c.seq), [1, 2, 3]);
    await bridge2.stop();
  });

  it('rejects malformed frames, disabled tracks and timestamp regressions', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    await bridge.start();

    await expectCode(() => bridge.pushVideoFrame({ tsMs: 0, width: 641, height: 360 }), MediaBridgeError, 'MEDIA_FRAME_INVALID');
    await expectCode(() => bridge.pushVideoFrame({ tsMs: Number.NaN, width: 640, height: 360 }), MediaBridgeError, 'MEDIA_FRAME_INVALID');
    await expectCode(
      () => bridge.pushAudioChunk({ tsMs: 0, sampleRateHz: 44100, channels: 1, pcm16: new Int16Array([1]) }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    await expectCode(
      () => bridge.pushAudioChunk({ tsMs: 0, sampleRateHz: 48000, channels: 1, pcm16: new Int16Array([]) }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    await expectCode(
      () => bridge.pushAudioChunk({ tsMs: 0, sampleRateHz: 48000, channels: 2, pcm16: new Int16Array([1, 2, 3]) }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );

    await bridge.pushVideoFrame(videoFrame(100));
    await expectCode(() => bridge.pushVideoFrame(videoFrame(90)), MediaBridgeError, 'MEDIA_TIMESTAMP_REGRESSION');
    await bridge.pushAudioChunk(audioChunk(200));
    await expectCode(() => bridge.pushAudioChunk(audioChunk(199)), MediaBridgeError, 'MEDIA_TIMESTAMP_REGRESSION');
    // Equal timestamps are allowed (multiple frames per tick).
    assert.ok((await bridge.pushVideoFrame(videoFrame(100))) !== null);
    await bridge.stop();

    // Track disabled in one-directional configurations.
    const audioOnly = new LocalMediaStreamBridge(
      { sessionId: 's', audio: { codec: 'opus', sampleRateHz: 48000, channels: 1 } },
      { audioEncoder: new FakeEncoder('audio') },
    );
    await audioOnly.start();
    await expectCode(() => audioOnly.pushVideoFrame(videoFrame(0)), MediaBridgeError, 'MEDIA_TRACK_DISABLED');
    await audioOnly.stop();

    const videoOnly = new LocalMediaStreamBridge(
      { sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } },
      { videoEncoder: new FakeEncoder('video') },
    );
    await videoOnly.start();
    await expectCode(() => videoOnly.pushAudioChunk(audioChunk(0)), MediaBridgeError, 'MEDIA_TRACK_DISABLED');
    await videoOnly.stop();
  });

  it('bounds the outbound queue with drop-oldest semantics and retries after sink failures', async () => {
    const video = new FakeEncoder('video');
    let blocked = true;
    const delivered: number[] = [];
    const { bridge } = makeBridge(video, {
      maxQueuedPackets: 2,
      onPacket: (packet) => {
        if (blocked) throw new Error('WebRTC sender not ready');
        delivered.push((packet as { trackSeq: number }).trackSeq);
      },
    });
    await bridge.start();

    for (const ts of [0, 33, 66, 100]) {
      const packet = await bridge.pushVideoFrame(videoFrame(ts));
      assert.ok(packet !== null);
    }
    let stats = bridge.getStats();
    assert.equal(stats.packetsEncoded, 4);
    assert.equal(stats.droppedOldest, 2);
    assert.equal(stats.sinkFailures, 4);
    assert.equal(stats.queuedPackets, 2);
    assert.equal(stats.videoPacketsOut, 0);
    assert.equal(bridge.flushQueue(), 0); // still blocked -> nothing delivered

    blocked = false;
    assert.equal(bridge.flushQueue(), 2);
    assert.deepEqual(delivered, [3, 4]);
    stats = bridge.getStats();
    assert.equal(stats.queuedPackets, 0);
    assert.equal(stats.videoPacketsOut, 2);

    // Without a sink, the queue fills up to maxQueuedPackets and retains the newest packets.
    const silentVideo = new FakeEncoder('video');
    const silentBridge = new LocalMediaStreamBridge(
      { sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 }, maxQueuedPackets: 2 },
      { videoEncoder: silentVideo },
    );
    await silentBridge.start();
    for (const ts of [0, 33, 66]) await silentBridge.pushVideoFrame(videoFrame(ts));
    const silentStats = silentBridge.getStats();
    assert.equal(silentStats.queuedPackets, 2);
    assert.equal(silentStats.droppedOldest, 1);
    assert.equal(silentBridge.flushQueue(), 0);
    await silentBridge.stop();
    await bridge.stop();
  });

  it('routes transcripts to a single replaceable listener and ignores malformed input', async () => {
    const video = new FakeEncoder('video');
    const seen: Array<Record<string, unknown>> = [];
    const bridge = new LocalMediaStreamBridge(
      { sessionId: 'sess_t', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } },
      { videoEncoder: video, onTranscript: (t) => seen.push(t as unknown as Record<string, unknown>) },
    );
    const finalTranscript = bridge.pushTranscript({ text: '  把这个按钮改成紫色  ', tsMs: 1200, final: true });
    assert.deepEqual(finalTranscript, { sessionId: 'sess_t', text: '把这个按钮改成紫色', tsMs: 1200, final: true });
    assert.equal(bridge.pushTranscript({ text: '   ', tsMs: 1300, final: false }), null);
    assert.equal(bridge.pushTranscript({ text: 'x', tsMs: Number.NaN, final: false }), null);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.final, true);

    const replacement: string[] = [];
    bridge.setTranscriptListener((t) => replacement.push(`${t.final ? 'final' : 'interim'}:${t.text}`));
    bridge.pushTranscript({ text: '这个', tsMs: 1400, final: false });
    assert.deepEqual(replacement, ['interim:这个']);
    assert.equal(seen.length, 1);
    assert.equal(bridge.getStats().transcriptsSeen, 2);

    bridge.setTranscriptListener(undefined);
    bridge.pushTranscript({ text: '没有人听', tsMs: 1500, final: true });
    assert.equal(bridge.getStats().transcriptsSeen, 3);
  });
});

// ------------------------------------------------------------------ copilot session

function makePlan(id: string, onRun: () => void): CopilotPlan {
  return { id, title: `Plan ${id}`, steps: [{ id: `${id}_s1`, label: 'step one', run: onRun }] };
}

describe('@inframe/host-desktop-adapter — CopilotMediaSession', () => {
  it('starts the bridge and controller, dispatches final transcripts into plans and stops cleanly', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    const events: CopilotEvent[] = [];
    let runs = 0;
    const plans: string[] = [];
    const planSource: TranscriptPlanSource = {
      planFromUtterance: (input) => {
        plans.push(`${input.sessionId}:${input.text}`);
        return makePlan('p1', () => {
          runs += 1;
        });
      },
    };
    const session = new CopilotMediaSession({
      bridge,
      controller,
      planSource,
      onCopilotEvent: (event) => events.push(event),
    });

    assert.equal(session.isActive(), false);
    const inactive = await session.handleTranscript({ text: '把按钮改成紫色', tsMs: 100, final: true });
    assert.deepEqual(inactive, { dispatched: false, reason: 'not_active' });
    assert.equal(plans.length, 0);

    await session.start();
    assert.equal(session.isActive(), true);
    assert.equal(bridge.getState(), 'streaming');
    assert.equal(controller.getState(), 'listening');

    // Interim transcripts never reach the planner.
    const interim = await session.handleTranscript({ text: '把按钮', tsMs: 200, final: false });
    assert.deepEqual(interim, { dispatched: false, reason: 'interim' });
    assert.equal(plans.length, 0);

    const dispatched = await session.handleTranscript({ text: ' 把按钮改成紫色 ', tsMs: 300, final: true });
    assert.deepEqual(dispatched, { dispatched: true, planId: 'p1', actionStarted: true });
    assert.deepEqual(plans, ['sess_media:把按钮改成紫色']);
    await waitFor(() => runs === 1 && controller.getState() === 'listening', 'plan completion');
    assert.equal(controller.getPlan()?.id, 'p1');
    const eventTypes = events.map((e) => e.type);
    assert.ok(eventTypes.includes('plan_loaded'));
    assert.ok(eventTypes.includes('plan_completed'));

    // Transcripts pushed through the bridge are wired to the session.
    bridge.pushTranscript({ text: '再来一次', tsMs: 400, final: true });
    await waitFor(() => session.getStats().dispatchedPlans === 2, 'second dispatch');
    await waitFor(() => runs === 2 && controller.getState() === 'listening', 'second plan completion');

    await session.stop();
    assert.equal(session.isActive(), false);
    assert.equal(bridge.getState(), 'stopped');
    assert.equal(controller.getState(), 'idle');
    assert.deepEqual(await session.handleTranscript({ text: '太晚了', tsMs: 500, final: true }), { dispatched: false, reason: 'not_active' });
    assert.equal(video.closed, 1);

    await session.stop(); // idempotent
    assert.equal(video.closed, 1);
  });

  it('reports no_plan, planner_failed and controller_busy without corrupting the controller', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    let mode: 'none' | 'throw' | 'slow' = 'none';
    const planSource: TranscriptPlanSource = {
      planFromUtterance: () => {
        if (mode === 'throw') throw new Error('planner offline');
        if (mode === 'none') return null;
        return { id: 'slow_plan', steps: [{ id: 's1', label: 'slow', run: () => new Promise<void>(() => {}) }] };
      },
    };
    const session = new CopilotMediaSession({ bridge, controller, planSource });
    await session.start();

    mode = 'none';
    assert.deepEqual(await session.handleTranscript({ text: '嗯', tsMs: 100, final: true }), { dispatched: false, reason: 'no_plan' });

    mode = 'throw';
    const failed = await session.handleTranscript({ text: '打开设置', tsMs: 200, final: true });
    assert.equal(failed.dispatched, false);
    assert.equal(failed.reason, 'planner_failed');
    assert.equal(failed.error, 'planner offline');

    mode = 'slow';
    const slow = await session.handleTranscript({ text: '慢慢来', tsMs: 300, final: true });
    assert.deepEqual(slow, { dispatched: true, planId: 'slow_plan', actionStarted: true });
    assert.equal(controller.getState(), 'acting');

    // While acting, further utterances are rejected as busy instead of queueing.
    const busy = await session.handleTranscript({ text: '另一个指令', tsMs: 400, final: true });
    assert.deepEqual(busy, { dispatched: false, reason: 'controller_busy' });
    assert.equal(controller.getState(), 'acting');
    assert.equal(session.getStats().dispatchedPlans, 1);

    // Tear down without waiting for the stuck step: bridge stops, controller keeps acting until reset.
    await session.stop();
    assert.equal(bridge.getState(), 'stopped');
  });

  it('can load a plan without auto-acting when autoAct is disabled', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    let runs = 0;
    const session = new CopilotMediaSession({
      bridge,
      controller,
      autoAct: false,
      planSource: { planFromUtterance: () => makePlan('manual', () => (runs += 1)) },
    });
    await session.start();
    const result = await session.handleTranscript({ text: '帮我改一下', tsMs: 500, final: true });
    assert.deepEqual(result, { dispatched: true, planId: 'manual', actionStarted: false });
    assert.equal(controller.getState(), 'listening');
    assert.equal(controller.getPlan()?.id, 'manual');
    assert.equal(runs, 0);
    await session.stop();
  });
});


// ------------------------------------------------------------------ hardening regressions

function makeControllableWallpaper(initial: DesktopWallpaperSnapshot) {
  let current: DesktopWallpaperSnapshot | null = initial;
  const setCalls: string[] = [];
  let failureFor: ((path: string) => Error | null) | null = null;
  const port: DesktopWallpaperPort = {
    async getWallpaper(monitorId) {
      if (!current) return null;
      return monitorId === undefined ? { ...current } : { ...current, monitorId };
    },
    async setWallpaper(path, monitorId) {
      const failure = failureFor ? failureFor(path) : null;
      if (failure) throw failure;
      setCalls.push(path);
      current = { path, hash: `h_${path}`, ...(monitorId === undefined ? {} : { monitorId }) };
    },
  };
  return {
    port,
    setCalls,
    getCurrent: () => current,
    failWhen: (fn: ((path: string) => Error | null) | null) => {
      failureFor = fn;
    },
  };
}

describe('@inframe/host-desktop-adapter — wallpaper action hardening', () => {
  it('rejects malformed options and ports with typed WALLPAPER_REPLACE_INVALID errors', () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const invalid = (fn: () => unknown) =>
      assert.throws(fn, (err: unknown) => err instanceof DesktopWallpaperError && err.code === 'WALLPAPER_REPLACE_INVALID');

    invalid(() => createDesktopWallpaperReplaceAction(fake.port, undefined as unknown as DesktopWallpaperReplaceOptions));
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, null as unknown as DesktopWallpaperReplaceOptions));
    invalid(() => createDesktopWallpaperReplaceAction(null as unknown as DesktopWallpaperPort, { sessionId: 's', newWallpaperPath: 'C:/n.png' }));
    invalid(() =>
      createDesktopWallpaperReplaceAction({} as unknown as DesktopWallpaperPort, { sessionId: 's', newWallpaperPath: 'C:/n.png' }),
    );
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, { sessionId: '   ', newWallpaperPath: 'C:/n.png' }));
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 42 as unknown as string }));
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: '   ' }));
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/n.png', monitorId: ' ' }));
    invalid(() => createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/n.png', actionId: '' }));
    for (const badHash of ['', '   ', 123 as unknown as string, null as unknown as string]) {
      invalid(() =>
        createDesktopWallpaperReplaceAction(fake.port, {
          sessionId: 's',
          newWallpaperPath: 'C:/n.png',
          expectedPreviousHash: badHash,
        }),
      );
    }
  });

  it('omits previousHash from the commit payload when the port exposes no hash', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg' });
    const action = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await action.prepare();
    const payload = await action.commit();
    assert.deepEqual(Object.keys(payload).sort(), ['monitorId', 'newWallpaperPath', 'previousWallpaperPath']);
    assert.equal(payload.monitorId, 'primary');
    assert.equal(payload.previousHash, undefined);
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
  });

  it('keeps state consistent when preview or commit fails to apply', async () => {
    const fake = makeControllableWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const action = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await action.prepare();

    fake.failWhen(() => new Error('desktop locked'));
    await assert.rejects(() => action.preview!(), /desktop locked/);
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    await action.rollback(); // nothing applied yet -> silent no-op
    assert.deepEqual(fake.setCalls, []);

    await assert.rejects(() => action.commit(), /desktop locked/);
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    await action.rollback();
    assert.deepEqual(fake.setCalls, []);

    fake.failWhen(null);
    const payload = await action.commit();
    assert.equal(payload.newWallpaperPath, 'C:/new.png');
    assert.equal(fake.getCurrent()?.path, 'C:/new.png');
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    assert.deepEqual(fake.setCalls, ['C:/new.png', 'C:/wall/orig.jpg']);
  });

  it('refuses re-prepare while applied and keeps previous tracking usable for rollback', async () => {
    const fake = makeWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const action = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });

    await action.prepare();
    await action.prepare(); // idempotent while nothing is applied yet
    await action.preview?.();
    assert.equal(fake.getCurrent()?.path, 'C:/new.png');

    await expectCode(() => action.prepare(), DesktopWallpaperError, 'WALLPAPER_ACTION_ALREADY_APPLIED');
    assert.equal(fake.getCurrent()?.path, 'C:/new.png');
    // previous snapshot survived the refused re-prepare
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    assert.equal(fake.setCalls.length, 2);

    // After a successful rollback the action can be prepared again, committed and rolled back.
    await action.prepare();
    await action.commit();
    await expectCode(() => action.prepare(), DesktopWallpaperError, 'WALLPAPER_ACTION_ALREADY_APPLIED');
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
  });

  it('is idempotent on preview/rollback and retries rollback after a restore failure', async () => {
    const fake = makeControllableWallpaper({ path: 'C:/wall/orig.jpg', hash: 'h_old' });
    const action = createDesktopWallpaperReplaceAction(fake.port, { sessionId: 's', newWallpaperPath: 'C:/new.png' });
    await action.prepare();
    await action.preview?.();
    await action.preview?.(); // already applied -> no second setWallpaper
    assert.deepEqual(fake.setCalls, ['C:/new.png']);

    fake.failWhen((path) => (path === 'C:/wall/orig.jpg' ? new Error('shell busy') : null));
    await assert.rejects(() => action.rollback(), /shell busy/);
    assert.equal(fake.getCurrent()?.path, 'C:/new.png'); // still applied, retry must restore

    // A failed restore also still blocks re-prepare (state was not dropped).
    await expectCode(() => action.prepare(), DesktopWallpaperError, 'WALLPAPER_ACTION_ALREADY_APPLIED');

    fake.failWhen(null);
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    assert.deepEqual(fake.setCalls, ['C:/new.png', 'C:/wall/orig.jpg']);

    await action.rollback(); // idempotent
    assert.equal(fake.setCalls.length, 2);

    // Preview -> rollback -> commit re-applies the new wallpaper.
    await action.preview?.();
    assert.equal(fake.getCurrent()?.path, 'C:/new.png');
    await action.rollback();
    assert.equal(fake.getCurrent()?.path, 'C:/wall/orig.jpg');
    await action.commit();
    assert.equal(fake.getCurrent()?.path, 'C:/new.png');
    assert.equal(fake.setCalls.length, 5);
    assert.deepEqual(fake.setCalls, ['C:/new.png', 'C:/wall/orig.jpg', 'C:/new.png', 'C:/wall/orig.jpg', 'C:/new.png']);
  });
});

class DeferredEncodeEncoder extends FakeEncoder {
  private readonly pending: Array<(draft: EncodedPacketDraft | null) => void> = [];
  holdEncode = false;

  override async encode(frame: VideoFrameInput | AudioChunkInput, context: { readonly seq: number }): Promise<EncodedPacketDraft | null> {
    this.encodeCalls.push({ seq: context.seq, tsMs: frame.tsMs });
    if (!this.holdEncode) {
      return { tsMs: frame.tsMs, keyFrame: true, payload: new Uint8Array([context.seq, 1, 2]) };
    }
    return new Promise<EncodedPacketDraft | null>((resolve) => {
      this.pending.push(resolve);
    });
  }

  release(draft: EncodedPacketDraft | null): void {
    const resolve = this.pending.shift();
    resolve?.(draft);
  }
}

describe('@inframe/host-desktop-adapter — LocalMediaStreamBridge hardening', () => {
  it('validates extra config, pixel formats, rgba length and negative timestamps', async () => {
    const video = new FakeEncoder('video');
    assert.throws(
      () => new LocalMediaStreamBridge({ sessionId: 's', callId: '  ', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } }, { videoEncoder: video }),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    assert.throws(
      () =>
        new LocalMediaStreamBridge(
          { sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30, bitrateKbps: -1 } },
          { videoEncoder: video },
        ),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );
    assert.throws(
      () =>
        new LocalMediaStreamBridge(
          { sessionId: 's', audio: { codec: 'opus', sampleRateHz: 48000, channels: 1, bitrateKbps: Number.NaN } },
          { audioEncoder: new FakeEncoder('audio') },
        ),
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_INVALID_CONFIG',
    );

    const { bridge } = makeBridge(video);
    await bridge.start();
    await expectCode(() => bridge.pushVideoFrame({ tsMs: 0, width: 0, height: 360 }), MediaBridgeError, 'MEDIA_FRAME_INVALID');
    await expectCode(() => bridge.pushVideoFrame({ tsMs: 0, width: 640, height: -360 }), MediaBridgeError, 'MEDIA_FRAME_INVALID');
    await expectCode(() => bridge.pushVideoFrame({ tsMs: -1, width: 640, height: 360 }), MediaBridgeError, 'MEDIA_FRAME_INVALID');
    await expectCode(
      () => bridge.pushVideoFrame({ tsMs: 0, width: 640, height: 360, pixelFormat: 'yuv420p' }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    await expectCode(
      () => bridge.pushVideoFrame({ tsMs: 0, width: 640, height: 360, rgba: new Uint8Array(10) }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    const rgba = new Uint8Array(640 * 360 * 4);
    assert.ok((await bridge.pushVideoFrame({ tsMs: 0, width: 640, height: 360, rgba, pixelFormat: 'RGBA' })) !== null);

    await expectCode(
      () => bridge.pushAudioChunk({ tsMs: -5, sampleRateHz: 48000, channels: 1, pcm16: new Int16Array([1]) }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    await expectCode(
      () =>
        bridge.pushAudioChunk({
          tsMs: 0,
          sampleRateHz: 48000,
          channels: 1,
          pcm16: new Float32Array([1]) as unknown as Int16Array,
        }),
      MediaBridgeError,
      'MEDIA_FRAME_INVALID',
    );
    await bridge.stop();
  });

  it('rejects concurrent start(), retries after a failed start and reports stopped on push', async () => {
    const video = new FakeEncoder('video');
    const { bridge, audioEncoder } = makeBridge(video);
    const first = bridge.start();
    const second = bridge.start();
    await assert.rejects(
      second,
      (err: unknown) => err instanceof MediaBridgeError && err.code === 'MEDIA_BRIDGE_ALREADY_STREAMING',
    );
    await first;
    assert.equal(bridge.getState(), 'streaming');
    assert.equal(video.configs.length, 1);
    assert.equal(audioEncoder.configs.length, 1);
    await bridge.stop();

    // Failed configure leaves 'failed'; a later start() is allowed once the encoder works again.
    const video2 = new FakeEncoder('video');
    const failing = makeBridge(video2);
    failing.audioEncoder.failConfigure = new Error('opus missing');
    await expectCode(() => failing.bridge.start(), MediaBridgeError, 'MEDIA_ENCODER_CONFIGURE_FAILED');
    assert.equal(failing.bridge.getState(), 'failed');
    assert.equal(video2.closed, 1);
    await expectCode(() => failing.bridge.pushVideoFrame(videoFrame(0)), MediaBridgeError, 'MEDIA_NOT_STREAMING');

    failing.audioEncoder.failConfigure = null;
    await failing.bridge.start();
    assert.equal(failing.bridge.getState(), 'streaming');
    assert.equal(video2.configs.length, 2);
    assert.equal(video2.closed, 1);
    assert.ok((await failing.bridge.pushVideoFrame(videoFrame(0))) !== null);
    await failing.bridge.stop();
    assert.equal(failing.bridge.getState(), 'stopped');
  });

  it('drops in-flight encodes that complete after stop() without enqueueing or delivering them', async () => {
    const video = new DeferredEncodeEncoder('video');
    video.holdEncode = true;
    const { bridge, packets } = makeBridge(video);
    await bridge.start();

    const pending = bridge.pushVideoFrame(videoFrame(0));
    await waitFor(() => video.encodeCalls.length === 1, 'encode call');
    await bridge.stop();
    assert.equal(bridge.getState(), 'stopped');

    video.release({ tsMs: 0, keyFrame: true, payload: new Uint8Array([1, 2, 3]) });
    assert.equal(await pending, null);
    const stats = bridge.getStats();
    assert.equal(stats.packetsEncoded, 0);
    assert.equal(stats.queuedPackets, 0);
    assert.equal(stats.videoPacketsOut, 0);
    assert.equal(packets.length, 0);
  });

  it('resets timestamp guards on restart and closes both encoders even if close() throws', async () => {
    const video = new FakeEncoder('video');
    const { bridge, audioEncoder } = makeBridge(video);
    await bridge.start();
    assert.ok((await bridge.pushVideoFrame(videoFrame(100))) !== null);
    assert.ok((await bridge.pushAudioChunk(audioChunk(200))) !== null);
    video.failClose = new Error('video close failed');
    await bridge.stop();
    assert.equal(bridge.getState(), 'stopped');
    assert.equal(video.closed, 1);
    assert.equal(audioEncoder.closed, 1);

    await bridge.start();
    assert.ok((await bridge.pushVideoFrame(videoFrame(10))) !== null);
    assert.ok((await bridge.pushAudioChunk(audioChunk(5))) !== null);
    await bridge.stop();
    assert.equal(bridge.getState(), 'stopped');
  });

  it('contains async sink rejections, reentrant flushQueue calls and transcript listener exceptions', async () => {
    const asyncVideo = new FakeEncoder('video');
    let asyncCalls = 0;
    const asyncBridge = new LocalMediaStreamBridge(
      { sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } },
      {
        videoEncoder: asyncVideo,
        onPacket: async () => {
          asyncCalls += 1;
          throw new Error('async sink failed');
        },
      },
    );
    await asyncBridge.start();
    await asyncBridge.pushVideoFrame(videoFrame(0));
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(asyncCalls, 1);
    assert.equal(asyncBridge.getStats().sinkFailures, 1);
    assert.equal(asyncBridge.getStats().queuedPackets, 0);
    await asyncBridge.stop();

    const reentrantVideo = new FakeEncoder('video');
    const delivered: number[] = [];
    let nestedFlush = -1;
    const reentrantBridge = new LocalMediaStreamBridge(
      { sessionId: 's', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } },
      {
        videoEncoder: reentrantVideo,
        onPacket: (packet) => {
          delivered.push(packet.trackSeq);
          if (delivered.length === 1) nestedFlush = reentrantBridge.flushQueue();
        },
      },
    );
    await reentrantBridge.start();
    await reentrantBridge.pushVideoFrame(videoFrame(0));
    await reentrantBridge.pushVideoFrame(videoFrame(33));
    assert.deepEqual(delivered, [1, 2]);
    assert.equal(nestedFlush, 0);
    assert.equal(reentrantBridge.getStats().queuedPackets, 0);
    assert.equal(reentrantBridge.getStats().sinkFailures, 0);
    await reentrantBridge.stop();

    const transcriptVideo = new FakeEncoder('video');
    const transcriptBridge = new LocalMediaStreamBridge(
      { sessionId: 'sess_t', video: { codec: 'vp8', width: 640, height: 360, fps: 30 } },
      { videoEncoder: transcriptVideo },
    );
    transcriptBridge.setTranscriptListener(() => {
      throw new Error('listener exploded');
    });
    const transcript = transcriptBridge.pushTranscript({ text: '  保存 ', tsMs: 12, final: true });
    assert.deepEqual(transcript, { sessionId: 'sess_t', text: '保存', tsMs: 12, final: true });
    assert.equal(transcriptBridge.getStats().transcriptsSeen, 1);
    transcriptBridge.setTranscriptListener(undefined);
    transcriptBridge.pushTranscript({ text: '无人监听', tsMs: 13, final: true });
    assert.equal(transcriptBridge.getStats().transcriptsSeen, 2);
  });
});

function fakeReversibleAction(id: string): IReversibleAction {
  let applied = false;
  return {
    metadata: { actionId: id, kind: 'overlay_frame', description: id, sessionId: 'sess_media' },
    async prepare() {},
    async commit() {
      applied = true;
      return { id, applied };
    },
    async rollback() {
      applied = false;
    },
  };
}

describe('@inframe/host-desktop-adapter — CopilotMediaSession hardening', () => {
  it('rejects double/concurrent start() and keeps autoAct=false plans loaded', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    const session = new CopilotMediaSession({
      bridge,
      controller,
      autoAct: false,
      planSource: { planFromUtterance: () => makePlan('manual', () => {}) },
    });
    const first = session.start();
    await expectCode(() => session.start(), MediaBridgeError, 'MEDIA_BRIDGE_ALREADY_STREAMING');
    await first;
    await expectCode(() => session.start(), MediaBridgeError, 'MEDIA_BRIDGE_ALREADY_STREAMING');
    assert.equal(session.isActive(), true);
    assert.equal(controller.getState(), 'listening');
    await session.stop();
    await session.stop();
    assert.equal(session.isActive(), false);
    assert.equal(controller.getState(), 'idle');
  });

  it('never dispatches a plan that finishes planning after stop()', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    let resolvePlan!: (plan: CopilotPlan | null) => void;
    let plannerCalls = 0;
    const session = new CopilotMediaSession({
      bridge,
      controller,
      planSource: {
        planFromUtterance: () => {
          plannerCalls += 1;
          return new Promise<CopilotPlan | null>((resolve) => {
            resolvePlan = resolve;
          });
        },
      },
    });
    await session.start();
    const pending = session.handleTranscript({ text: '改一下', tsMs: 10, final: true });
    await waitFor(() => plannerCalls === 1, 'planner invocation');
    await session.stop();
    assert.equal(session.isActive(), false);
    assert.equal(controller.getState(), 'idle');

    resolvePlan(makePlan('late', () => {}));
    assert.deepEqual(await pending, { dispatched: false, reason: 'not_active' });
    assert.equal(controller.getPlan(), null);
    assert.equal(controller.getState(), 'idle');
    assert.equal(session.getStats().dispatchedPlans, 0);
  });

  it('rejects concurrent transcripts while one awaits planning or confirmation', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    let resolvePlan!: (plan: CopilotPlan | null) => void;
    let plannerCalls = 0;
    const session = new CopilotMediaSession({
      bridge,
      controller,
      autoAct: false,
      planSource: {
        planFromUtterance: () => {
          plannerCalls += 1;
          return new Promise<CopilotPlan | null>((resolve) => {
            resolvePlan = resolve;
          });
        },
      },
    });
    await session.start();
    const first = session.handleTranscript({ text: '第一句', tsMs: 1, final: true });
    const second = await session.handleTranscript({ text: '第二句', tsMs: 2, final: true });
    assert.deepEqual(second, { dispatched: false, reason: 'controller_busy' });
    assert.equal(plannerCalls, 1);
    resolvePlan(makePlan('p1', () => {}));
    assert.deepEqual(await first, { dispatched: true, planId: 'p1', actionStarted: false });
    await session.stop();

    // paused_for_confirmation is also a busy state.
    const pauseVideo = new FakeEncoder('video');
    const pauseBridge = makeBridge(pauseVideo).bridge;
    const pauseController = new LiveCopilotController();
    const pauseSession = new CopilotMediaSession({
      bridge: pauseBridge,
      controller: pauseController,
      planSource: {
        planFromUtterance: () => ({
          id: 'needs_confirm',
          steps: [{ id: 's1', label: 'irreversible', irreversible: true, run: () => {} }],
        }),
      },
    });
    await pauseSession.start();
    assert.deepEqual(await pauseSession.handleTranscript({ text: '删除', tsMs: 10, final: true }), {
      dispatched: true,
      planId: 'needs_confirm',
      actionStarted: true,
    });
    await waitFor(() => pauseController.getState() === 'paused_for_confirmation', 'confirmation pause');
    assert.deepEqual(await pauseSession.handleTranscript({ text: '再删一个', tsMs: 20, final: true }), {
      dispatched: false,
      reason: 'controller_busy',
    });
    assert.equal(pauseController.getState(), 'paused_for_confirmation');
    await pauseSession.stop();
  });

  it('maps loadPlan UNROLLED_TRANSACTIONS failures to load_failed and restores idle state', async () => {
    const video = new FakeEncoder('video');
    const { bridge } = makeBridge(video);
    const controller = new LiveCopilotController();
    let nextPlan: CopilotPlan = {
      id: 'commit_plan',
      steps: [{ id: 's1', label: 'apply', action: fakeReversibleAction('act_1') }],
    };
    const session = new CopilotMediaSession({
      bridge,
      controller,
      planSource: { planFromUtterance: () => nextPlan },
    });
    await session.start();
    const committed = await session.handleTranscript({ text: '先改一下', tsMs: 10, final: true });
    assert.deepEqual(committed, { dispatched: true, planId: 'commit_plan', actionStarted: true });
    await waitFor(() => controller.getState() === 'listening' && controller.getStepIndex() === 1, 'plan completion');

    // Force the controller to idle while its committed action is still on the undo stack.
    controller.stopListening();
    assert.equal(controller.getState(), 'idle');
    nextPlan = makePlan('second', () => {});
    const failed = await session.handleTranscript({ text: '再来一次', tsMs: 20, final: true });
    assert.equal(failed.dispatched, false);
    if (!failed.dispatched) {
      assert.equal(failed.reason, 'load_failed');
      assert.match(failed.error ?? '', /INFRAME_COPILOT_UNROLLED_TRANSACTIONS/);
    }
    // The idle → listening transition made for loadPlan was rolled back.
    assert.equal(controller.getState(), 'idle');
    assert.equal(controller.getPlan(), null);
    assert.equal(session.getStats().dispatchedPlans, 1);
    await session.stop();
  });
});
