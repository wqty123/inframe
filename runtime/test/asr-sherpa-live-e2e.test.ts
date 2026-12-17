/**
 * Live P2-2 real speech-recognition E2E: the daemon loads the real
 * sherpa-onnx C API DLL + streaming zipformer transducer weights and turns a
 * synthesized Chinese PCM stream into word-level bindable timestamps, which
 * anchor `ReferenceFusion` at `t_word - 200ms`.
 *
 * Enabled with `INFRAME_NATIVE_E2E=1`. Assets default to the repo-local
 * `.tmp/` directory prepared during verification and can be overridden with
 * `INFRAME_SHERPA_ONNX_DLL`, `INFRAME_SHERPA_ONNX_MODEL_DIR`,
 * `INFRAME_SHERPA_SPEECH_WAV`.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AttentionEngine,
  NativeLayer1Client,
  ReferenceFusion,
} from '../src/index.js';
import type { SceneCandidate } from '../src/index.js';

const enabled = process.env['INFRAME_NATIVE_E2E'] === '1';

function parsePcm16Wav(path: string): { sampleRate: number; channels: number; pcm: Buffer } {
  const buf = readFileSync(path);
  assert.equal(buf.toString('ascii', 0, 4), 'RIFF', 'expected RIFF wav');
  assert.equal(buf.toString('ascii', 8, 12), 'WAVE', 'expected WAVE wav');
  let off = 12;
  let sampleRate = 0;
  let channels = 0;
  let bits = 0;
  let data: Buffer | null = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ') {
      channels = buf.readUInt16LE(body + 2);
      sampleRate = buf.readUInt32LE(body + 4);
      bits = buf.readUInt16LE(body + 14);
    } else if (id === 'data') {
      data = buf.subarray(body, body + size);
    }
    off = body + size + (size % 2);
  }
  assert.ok(data, 'wav has no data chunk');
  assert.equal(sampleRate, 16_000, 'ASR expects 16 kHz PCM');
  assert.equal(channels, 1, 'ASR expects mono PCM');
  assert.equal(bits, 16, 'ASR expects PCM16');
  return { sampleRate, channels, pcm: data };
}

interface BindableWord {
  readonly utterance_id: number;
  readonly word: string;
  readonly start_ms: number;
  readonly end_ms: number;
  readonly spoken_ts_ms: number;
  readonly confidence: number;
  readonly is_final: boolean;
}

describe('P2-2 real sherpa-onnx streaming ASR', { skip: !enabled }, () => {
  it('transcribes live PCM with bindable word timestamps that anchor gaze at t_word-200ms', async (t) => {
    const root = resolve(fileURLToPath(new URL('../../..', import.meta.url)));
    const daemon = join(root, 'native/win-layer1/target/debug/win-layer1.exe');
    const dll = process.env['INFRAME_SHERPA_ONNX_DLL'] || join(root, '.tmp/pydeps/Scripts/sherpa-onnx-c-api.dll');
    const modelDir =
      process.env['INFRAME_SHERPA_ONNX_MODEL_DIR'] ||
      join(root, '.tmp/zh-model/sherpa-onnx-streaming-zipformer-zh-14M-2023-02-23');
    const wavPath = process.env['INFRAME_SHERPA_SPEECH_WAV'] || join(root, '.tmp/speech-zh.wav');
    const vadPath = process.env['INFRAME_SHERPA_ONNX_VAD_MODEL'] || join(root, '.tmp/silero_vad.onnx');
    assert.ok(existsSync(daemon), `missing daemon binary: ${daemon}`);
    assert.ok(existsSync(dll), `missing sherpa-onnx C API DLL: ${dll}`);
    assert.ok(existsSync(modelDir), `missing sherpa-onnx model dir: ${modelDir}`);
    assert.ok(existsSync(wavPath), `missing speech wav: ${wavPath}`);
    assert.ok(existsSync(vadPath), `missing silero_vad.onnx: ${vadPath}`);

    const wav = parsePcm16Wav(wavPath);
    const client = new NativeLayer1Client({
      binaryPath: daemon,
      defaultTimeoutMs: 60_000,
      env: {
        ...process.env,
        INFRAME_SHERPA_ONNX_DLL: dll,
        INFRAME_SHERPA_ONNX_MODEL_DIR: modelDir,
        INFRAME_SHERPA_ONNX_VAD_MODEL: vadPath,
      },
    });
    try {
      client.start();
      await client.init({
        capabilities: { overlay: false, capture: false, uia: false, hotkey: false, ocr: false, input: false, actions: false, ai: true },
      });

      const before = await client.aiStatus();
      assert.equal(before.sherpaAsr?.configured, true, 'daemon must see sherpa-onnx env config');
      assert.equal(before.sherpaAsr?.vadConfigured, true, 'daemon must see silero_vad.onnx');
      assert.ok(before.sherpaAsr?.files, 'daemon resolved encoder/decoder/joiner/tokens');
      assert.equal(before.sherpaAsrActive ?? false, false);
      assert.equal(before.asrSessionActive, false);

      const started = await client.aiAsrStart([]);
      assert.equal(started.active, true);
      const startedTyped = started as unknown as { active: boolean; backend?: string; libraryVersion?: string };
      assert.equal(startedTyped.backend, 'sherpa-onnx', 'real backend must take precedence over builtin');
      const during = await client.aiStatus();
      assert.equal(during.sherpaAsrActive, true);
      assert.equal(during.asrSessionActive, true);

      // Stream the synthesized utterance in 100 ms PCM16 chunks like a live mic.
      const chunkBytes = 3200;
      let text = '';
      let words: BindableWord[] = [];
      let partialEvents = 0;
      let finalEvents = 0;
      const finalTexts: string[] = [];
      let vadSeen = false;
      let vadSpeakingPushes = 0;
      let vadSegments = 0;
      const pushStart = performance.now();
      for (let off = 0; off < wav.pcm.length; off += chunkBytes) {
        const chunk = wav.pcm.subarray(off, Math.min(off + chunkBytes, wav.pcm.length));
        const last = off + chunkBytes >= wav.pcm.length;
        const res = await client.aiAsrPush(chunk.toString('base64'), last);
        assert.equal(res.backend, 'sherpa-onnx');
        if (res.vad?.enabled) {
          vadSeen = true;
          if (res.vad.speaking) vadSpeakingPushes += 1;
          vadSegments += res.vad.completedSegments;
        }
        if (res.text) text = res.text;
        for (const ev of res.events) {
          if (ev['type'] === 'partial') partialEvents += 1;
          if (ev['type'] === 'final') {
            finalEvents += 1;
            const hyp = ev['hypothesis'] as { text?: string } | undefined;
            if (hyp?.text) finalTexts.push(hyp.text);
          }
        }
        if (res.bindableWords.length > 0) words.push(...(res.bindableWords as unknown as BindableWord[]));
      }
      const decodeMs = performance.now() - pushStart;

      assert.equal(vadSeen, true, 'responses must carry real Silero VAD state');
      assert.ok(vadSpeakingPushes > 0, 'Silero VAD never detected speech in the utterance');
      assert.ok(vadSegments >= 1 || finalEvents > 0, 'Silero VAD or endpoint must close the utterance');
      if (finalTexts.length > 0) text = finalTexts.join('');

      assert.ok(text.length > 0, 'live ASR produced empty transcript');
      for (const expected of ['没', '懂', '解', '释']) {
        assert.ok(text.includes(expected), `transcript "${text}" missing "${expected}"`);
      }
      assert.ok(partialEvents > 0, 'streaming partials must be emitted before flush');
      assert.ok(finalEvents > 0, 'flush must emit a final hypothesis');
      assert.ok(words.length >= 4, `expected bindable words, got ${JSON.stringify(words)}`);
      for (let i = 0; i < words.length; i++) {
        const w = words[i]!;
        assert.equal(w.is_final, true);
        assert.ok(w.start_ms < w.end_ms, `word ${w.word} has non-positive span`);
        assert.ok(w.spoken_ts_ms >= w.start_ms && w.spoken_ts_ms <= w.end_ms);
        if (i > 0) {
          assert.ok(w.start_ms >= words[i - 1]!.start_ms, 'word start timestamps must be monotonic');
          assert.ok(w.end_ms >= words[i - 1]!.end_ms, 'word end timestamps must be monotonic');
        }
      }
      const joined = words.map((w) => w.word).join('');
      assert.equal(joined, text, 'bindable word stream must reconstruct the final text');

      // Feed the live ASR timings into the deictic reference fusion: the gaze
      // fixation at t_word - 200ms lands on the formula, not the paragraph.
      const anchorWord = words.find((w) => w.word === '懂') ?? words[Math.min(2, words.length - 1)]!;
      const candidates: readonly SceneCandidate[] = [
        { id: 'p1', kind: 'paragraph', label: '段落 A', box: { x: 200, y: 300, width: 180, height: 60 } },
        { id: 'f1', kind: 'formula', label: '公式 E=mc²', box: { x: 520, y: 300, width: 160, height: 60 } },
      ];
      const formulaCenter = { x: 600, y: 330 };
      const fixationTs = anchorWord.end_ms - 200;
      assert.ok(fixationTs > 0, `word "${anchorWord.word}" ends too early for a t-200ms fixation`);
      const timing = { word: anchorWord.word, startMs: anchorWord.start_ms, endMs: anchorWord.end_ms };
      const fusion = new ReferenceFusion()
        .pushGaze({ ts: fixationTs, x: formulaCenter.x, y: formulaCenter.y, confidence: 0.95, sigmaPx: 12 })
        .pushGaze({ ts: anchorWord.end_ms + 300, x: 240, y: 330, confidence: 0.9, sigmaPx: 10 });
      assert.equal(fusion.gazeAtWord(timing)!.ts, fixationTs, 'gaze is pinned to t_word - 200ms');
      const resolved = fusion.resolve(text, timing, candidates);
      assert.equal(resolved.method, 'gaze');
      assert.equal(resolved.target?.id, 'f1');

      // AttentionEngine's DeicticTimeline binds the spoken utterance at
      // `spoken_ts_ms - 200ms` (eye-voice lead) onto the recorded fixation.
      const leadTs = anchorWord.spoken_ts_ms - 200;
      const attention = new AttentionEngine({ eyeVoiceLeadMs: 200 });
      attention.recordFixation({
        cx: formulaCenter.x,
        cy: formulaCenter.y,
        startTs: leadTs - 60,
        endTs: leadTs + 60,
        durationMs: 120,
        confidence: 0.95,
      });
      const deictic = attention.bindUtterance('这里没看懂', anchorWord.spoken_ts_ms);
      assert.ok(deictic, 'attention engine must resolve a deictic reference');
      assert.equal(deictic.spokenTs, anchorWord.spoken_ts_ms);
      assert.equal(deictic.targetPoint.x, formulaCenter.x);
      assert.equal(deictic.targetPoint.y, formulaCenter.y);
      assert.equal(deictic.fixation?.cx, formulaCenter.x);

      t.diagnostic(
        `INFRAME_SHERPA_ASR_E2E backend=sherpa-onnx lib=${startedTyped.libraryVersion ?? '?'} vad=silero vad_segments=${vadSegments} vad_speaking_pushes=${vadSpeakingPushes} chunks=${Math.ceil(wav.pcm.length / chunkBytes)} partials=${partialEvents} finals=${finalEvents} text=${text} words=${joined} anchor_word=${anchorWord.word}@${anchorWord.start_ms}-${anchorWord.end_ms}ms fixation_ts=${fixationTs}ms target=${resolved.target?.id} method=${resolved.method} deictic_lead_ts=${leadTs}ms decode_ms=${decodeMs.toFixed(1)}`,
      );
      assert.equal((await client.aiStatus()).asrSessionActive, true);
    } finally {
      try {
        await client.shutdown();
      } catch {
        /* best effort */
      }
    }
  });
});
