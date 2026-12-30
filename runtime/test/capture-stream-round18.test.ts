import test from 'node:test';
import assert from 'node:assert/strict';
import { Duplex } from 'node:stream';
import {
  CAPTURE_FRAME_FLAGS,
  CAPTURE_PRIORITY_ORDER,
  CAPTURE_STAGE_COUNT,
  CAPTURE_STAGE_NAMES,
  CAPTURE_VIEWPORT_FIRST_BUDGET_MS,
  CaptureQpcSampler,
  FIRST_VISUAL_FEEDBACK_SLA_MS,
  NewtypeRuntime,
  Layer1RuntimeConnector,
  WindowsLayer1IpcClient,
  captureFrameDiffEvent,
  capturePriorityRank,
  captureStreamEventFrameSeq,
  orderCaptureStreamEventsByPriority,
  sampleCaptureQpcStagesWith,
  validateCaptureQpcTicks,
  validateCaptureStreamDiffEvent,
  validateCaptureStreamFrame,
  validateCaptureStreamTransition,
  viewportFirstFeedbackWithinBudget,
  type CaptureKind,
  type CapturePriorityHint,
  type CaptureSourceHandle,
  type CaptureStreamFrame,
  type CaptureStreamViolation,
  type Layer1Rpc,
  type NativeCaptureStreamEvent,
  type NativeCaptureStreamPoll,
  type NativeObserveResult,
} from '../src/index.js';

function rect(x: number, y: number, width: number, height: number) {
  return { x, y, width, height };
}

function frameOf(event: NativeCaptureStreamEvent): CaptureStreamFrame {
  if (!('frame' in event)) throw new Error('expected a frame event');
  return event.frame;
}

function duplexPair(): [Duplex, Duplex] {
  let firstPeer: Duplex | null = null;
  let secondPeer: Duplex | null = null;
  const make = (getPeer: () => Duplex | null) => new Duplex({
    write(chunk, _encoding, callback) {
      getPeer()?.push(chunk);
      callback();
    },
    read() {},
  });
  const first = make(() => secondPeer);
  const second = make(() => firstPeer);
  firstPeer = first;
  secondPeer = second;
  return [first, second];
}

const ROI: CaptureSourceHandle = { hwnd: 0x1234, kind: 'roi' };
const TEXT: CaptureSourceHandle = { hwnd: 0x1234, kind: 'text' };
const GEOMETRY: CaptureSourceHandle = { hwnd: 0x5678, kind: 'geometry' };

// One observe response interleaving all three capture kinds, a diff event and a
// sequence-gap padding, exactly as the Rust serde externally-tagged enum emits.
const STREAM_EVENTS: readonly NativeCaptureStreamEvent[] = [
  { frame: { frameSeq: 1, source: ROI, qpcTicks: [100, 101, 102, 103, 104], bytes: 4096,
    flags: CAPTURE_FRAME_FLAGS.KEYFRAME | CAPTURE_FRAME_FLAGS.PARTIAL, roi: rect(0, 0, 64, 48), payloadRef: 1 } },
  { diff: { frameSeq: 1, source: ROI, diffRefs: [{ frameSeq: 1, rect: rect(4, 4, 8, 8), bytes: 64 }], bytes: 64, flags: 0 } },
  { frame: { frameSeq: 2, source: TEXT, qpcTicks: [110, 111, 112, 113, 114], bytes: 240,
    flags: 0, roi: rect(0, 0, 64, 48), payloadRef: 2 } },
  { padding: { afterSeq: 2, nextSeq: 4 } },
  { frame: { frameSeq: 4, source: GEOMETRY, qpcTicks: [120, 121, 122, 123, 124], bytes: 96,
    flags: CAPTURE_FRAME_FLAGS.KEYFRAME, roi: rect(0, 0, 64, 48), payloadRef: 4 } },
  { frame: { frameSeq: 5, source: ROI, qpcTicks: [130, 131, 132, 133, 134], bytes: 4096,
    flags: CAPTURE_FRAME_FLAGS.KEYFRAME | CAPTURE_FRAME_FLAGS.PARTIAL, roi: rect(0, 0, 64, 48), payloadRef: 5 } },
];

test('round18: observe parses interleaved roi/text/geometry streamEvents via JSON-RPC', async () => {
  const [clientSide, serverSide] = duplexPair();
  const streamResult = {
    tsMs: 7, ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [],
    streamEvents: STREAM_EVENTS,
  };
  const legacyResult = { tsMs: 8, ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [] };
  const pollResult: NativeCaptureStreamPoll = {
    events: STREAM_EVENTS.slice(0, 2),
    pending: 0, pendingLimit: 256, droppedEvents: 0, coalescedEvents: 0,
    lastFrame: frameOf(STREAM_EVENTS[STREAM_EVENTS.length - 1]!),
  };
  const observeResults = [streamResult, legacyResult];
  let observeCount = 0;
  let pollRequests = 0;
  let buffer = '';
  serverSide.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const request = JSON.parse(buffer.slice(0, newline)) as { id: number; method: string };
      buffer = buffer.slice(newline + 1);
      let result: unknown;
      if (request.method === 'layer1.observe') result = observeResults[observeCount++]!;
      else if (request.method === 'layer1.captureStream.poll') {
        pollRequests += 1;
        result = pollResult;
      } else result = {};
      serverSide.write(`${JSON.stringify({ jsonrpc: '2.0', id: request.id, result })}\n`);
    }
  });
  const client = new WindowsLayer1IpcClient({ connectTransport: () => clientSide, timeoutMs: 1_000 });
  try {
    const observed = await client.observe({ includeCaptureMeta: true });
    assert.deepEqual(observed.streamEvents, STREAM_EVENTS);
    assert.deepEqual(observed.streamEvents?.map((event) => captureStreamEventFrameSeq(event)), [1, 1, 2, 4, 4, 5]);
    assert.equal(observed.streamEvents?.length, 6);
    assert.equal('frame' in observed.streamEvents![2]!, true);
    assert.equal('padding' in observed.streamEvents![3]!, true);
    assert.deepEqual(observed.streamEvents!.map((event) => ('frame' in event ? event.frame.source.kind : '')),
      ['roi', '', 'text', '', 'geometry', 'roi']);

    // Older daemons omit streamEvents entirely: no new fields appear retroactively.
    const legacy = await client.observe({});
    assert.equal('streamEvents' in legacy, false);
    assert.equal(JSON.stringify(legacy).includes('streamEvents'), false);

    const poll = await client.captureStreamPoll(8);
    assert.equal(pollRequests, 1);
    assert.deepEqual(poll.events, STREAM_EVENTS.slice(0, 2));
    assert.equal(poll.lastFrame?.frameSeq, 5);
  } finally {
    client.close();
  }
});

test('round18: five-stage QPC ticks are monotonic and clamp anomalies', () => {
  assert.equal(CAPTURE_STAGE_COUNT, 5);
  assert.deepEqual([...CAPTURE_STAGE_NAMES], ['grab', 'copy', 'encode', 'diff', 'publish']);
  assert.equal(validateCaptureQpcTicks([7, 7, 7, 7, 7]), null);
  assert.deepEqual(validateCaptureQpcTicks([10, 11, 12, 11, 13]),
    { code: 'qpc_regressed', stage: 3, previous: 12, current: 11 } satisfies CaptureStreamViolation);
  assert.deepEqual(validateCaptureQpcTicks([10, 9, 10, 11, 12]),
    { code: 'qpc_regressed', stage: 1, previous: 10, current: 9 });

  const reads = [100, 90, 100, 99, 120];
  let readIndex = 0;
  const sampled = sampleCaptureQpcStagesWith(() => reads[readIndex++]!);
  assert.deepEqual([...sampled], [100, 100, 100, 100, 120]);
  assert.equal(validateCaptureQpcTicks(sampled), null);

  const samplerReads = [50, 40, 60, 60, 70, 80];
  let samplerIndex = 0;
  const sampler = new CaptureQpcSampler(() => samplerReads[samplerIndex++]!);
  assert.equal(sampler.stagesRecorded, 1); // constructor records grab
  assert.equal(sampler.lastTick, 50);
  assert.equal(sampler.advance(), 50); // copy clamps a backwards QPC reading
  assert.equal(sampler.advance(), 60);
  assert.equal(sampler.advance(), 60);
  const ticks = sampler.finish();
  assert.deepEqual([...ticks], [50, 50, 60, 60, 70]);
  assert.equal(sampler.stagesRecorded, 5);
  assert.equal(sampler.advance(), null);
  assert.equal(validateCaptureQpcTicks(ticks), null);

  const good = frameOf(STREAM_EVENTS[0]!);
  assert.equal(validateCaptureStreamFrame(good), null);
  assert.equal(validateCaptureStreamTransition(good, frameOf(STREAM_EVENTS[2]!)), null);
  assert.deepEqual(validateCaptureStreamTransition(good, { ...frameOf(STREAM_EVENTS[2]!), frameSeq: 1 }),
    { code: 'sequence_not_advancing', previous: 1, current: 1 });
  assert.deepEqual(validateCaptureStreamTransition(good, { ...frameOf(STREAM_EVENTS[2]!), qpcTicks: [90, 111, 112, 113, 114] }),
    { code: 'qpc_went_backwards', previous: 104, current: 90 });

  const skipped: CaptureStreamFrame = { ...good, flags: CAPTURE_FRAME_FLAGS.SKIPPED, bytes: 0 };
  assert.equal(validateCaptureStreamFrame(skipped), null);
  assert.deepEqual(validateCaptureStreamFrame({ ...skipped, bytes: 1 }),
    { code: 'skipped_frame_has_payload', frameSeq: 1 });
  assert.deepEqual(validateCaptureStreamFrame({ ...skipped, flags: CAPTURE_FRAME_FLAGS.SKIPPED | CAPTURE_FRAME_FLAGS.KEYFRAME }),
    { code: 'skipped_frame_is_keyframe', frameSeq: 1 });
  assert.equal(captureFrameDiffEvent(skipped), null);
  const diffFrame: CaptureStreamFrame = {
    ...good,
    diffRefs: [{ frameSeq: 1, rect: rect(4, 4, 8, 8), bytes: 64 }],
  };
  assert.equal(validateCaptureStreamFrame(diffFrame), null);
  assert.equal(captureFrameDiffEvent(good), null);
  const diffEvent = captureFrameDiffEvent(diffFrame);
  assert.equal(diffEvent?.bytes, 64);
  assert.equal(diffEvent?.diffRefs.length, 1);
  assert.equal(diffEvent && validateCaptureStreamDiffEvent(diffEvent, diffFrame), null);
  assert.deepEqual(diffEvent && validateCaptureStreamDiffEvent(diffEvent, frameOf(STREAM_EVENTS[4]!)),
    { code: 'diff_frame_mismatch', frameSeq: 4, current: 1 });
  assert.deepEqual(validateCaptureStreamDiffEvent(diffEvent!, null), { code: 'diff_without_frame' });
  assert.deepEqual(validateCaptureStreamDiffEvent({ ...diffEvent!, diffRefs: [] }, diffFrame),
    { code: 'empty_diff', frameSeq: 1 });
});

function hintedFrame(seq: number, priority?: CapturePriorityHint, kind: CaptureKind = 'geometry'): CaptureStreamFrame {
  const grab = 1000 + seq * 10;
  return {
    frameSeq: seq,
    source: { hwnd: 9, kind },
    qpcTicks: [grab, grab + 1, grab + 2, grab + 3, grab + 4],
    bytes: 32,
    ...(priority ? { priority } : {}),
  };
}

function prioritizedEvents(): NativeCaptureStreamEvent[] {
  const geometry = { hwnd: 9, kind: 'geometry' as const };
  return [
    { frame: hintedFrame(1, 'visible') },
    { diff: { frameSeq: 1, source: geometry, diffRefs: [{ frameSeq: 1, rect: rect(0, 0, 4, 4), bytes: 8 }], bytes: 8 } },
    { frame: hintedFrame(2, 'viewport') },
    { frame: hintedFrame(3, 'offscreen') },
    { frame: hintedFrame(4, 'viewport') },
    { diff: { frameSeq: 4, source: geometry, diffRefs: [{ frameSeq: 4, rect: rect(4, 4, 4, 4), bytes: 8 }], bytes: 8 } },
    { padding: { afterSeq: 4, nextSeq: 6 } },
    { frame: hintedFrame(6, 'visible') },
  ];
}

test('round18: viewport-first priority transform is stable and budget-wired', () => {
  assert.deepEqual([...CAPTURE_PRIORITY_ORDER], ['viewport', 'visible', 'offscreen']);
  assert.equal(CAPTURE_VIEWPORT_FIRST_BUDGET_MS, FIRST_VISUAL_FEEDBACK_SLA_MS);
  assert.equal(viewportFirstFeedbackWithinBudget(FIRST_VISUAL_FEEDBACK_SLA_MS), true);
  assert.equal(viewportFirstFeedbackWithinBudget(FIRST_VISUAL_FEEDBACK_SLA_MS + 1), false);
  assert.equal(viewportFirstFeedbackWithinBudget(-1), false);
  assert.equal(capturePriorityRank('viewport'), 0);
  assert.equal(capturePriorityRank('visible'), 1);
  assert.equal(capturePriorityRank('offscreen'), 2);
  assert.equal(capturePriorityRank(undefined), 1);

  const events = prioritizedEvents();
  const ordered = orderCaptureStreamEventsByPriority(events);
  assert.deepEqual(ordered.map((event) => captureStreamEventFrameSeq(event)), [2, 4, 4, 1, 1, 6, 6, 3]);
  // Frame, diff and leading padding for one frame stay contiguous and in order.
  assert.equal('frame' in ordered[0]! && ordered[0]!.frame.frameSeq, 2);
  assert.equal('frame' in ordered[1]! && ordered[1]!.frame.frameSeq, 4);
  assert.equal('diff' in ordered[2]!, true);
  assert.equal('padding' in ordered[5]!, true);
  assert.equal('frame' in ordered[6]! && ordered[6]!.frame.frameSeq, 6);
  // Original relative order within a priority tier is preserved (1 before 6).
  assert.equal('frame' in ordered[3]! && ordered[3]!.frame.frameSeq, 1);
  assert.equal(ordered.length, events.length);
  // Unhinted legacy streams keep their exact original order.
  assert.deepEqual(orderCaptureStreamEventsByPriority(STREAM_EVENTS), STREAM_EVENTS);
});

test('round18: capture stream JSON never serialises bitmap bytes', () => {
  const json = JSON.stringify(STREAM_EVENTS);
  assert.equal(json.includes('bitmap'), false);
  assert.equal(/data:image|iVBOR|base64|[A-Za-z0-9+/]{200,}/i.test(json), false);
  assert.ok(Buffer.byteLength(json, 'utf8') < 4096, `metadata envelope unexpectedly large: ${json.length}`);

  const forbiddenKeys = /^(bitmap|bitmaps|pixels?|bgra|bgra8|buffer|raw|rawBytes|data|base64|png|jpeg|image|scanlines?)$/i;
  const keys = new Set<string>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) { for (const item of value) visit(item); return; }
    if (value && typeof value === 'object') {
      for (const [key, child] of Object.entries(value)) {
        keys.add(key);
        visit(child);
      }
    }
  };
  visit(STREAM_EVENTS);
  for (const key of keys) assert.equal(forbiddenKeys.test(key), false, `pixel payload field present: ${key}`);

  const frames = STREAM_EVENTS.filter((event) => 'frame' in event).map((event) => event.frame);
  for (const frame of frames) {
    assert.equal(typeof frame.payloadRef, 'number');
    assert.equal(Number.isSafeInteger(frame.payloadRef), true);
    assert.equal(Array.isArray(frame.payloadRef), false);
    assert.equal(Object.keys(frame).includes('payload'), false);
    assert.equal(Object.keys(frame).includes('bitmap'), false);
  }
  // Every envelope is far smaller than the pixel payload it just references.
  assert.ok(JSON.stringify(frames[0]).length < frames[0]!.bytes);
  assert.equal(JSON.parse(JSON.stringify(frames[0])).payloadRef, 1);
  // payloadRef is the only handle to pixel bytes; bytes is just a count.
  assert.equal(typeof frames[0]!.bytes, 'number');
});

test('round18: connector exposes viewport-first ordered stream metadata from observe', async () => {
  const events = prioritizedEvents();
  const runtime = new NewtypeRuntime();
  await runtime.start();
  try {
    const native: NativeObserveResult = {
      tsMs: 10, ocrWords: [], uia: [], hotkeyEvents: [], asrWordEvents: [], streamEvents: events,
    };
    const rpc = { observe: async () => native } as unknown as Layer1Rpc;
    const connector = new Layer1RuntimeConnector(runtime, rpc);
    await connector.syncOnce(false);
    assert.deepEqual(connector.latestCaptureStreamEvents.map((event) => captureStreamEventFrameSeq(event)),
      [2, 4, 4, 1, 1, 6, 6, 3]);
  } finally {
    await runtime.stop();
  }
});
