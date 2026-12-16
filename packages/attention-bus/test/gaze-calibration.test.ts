import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FACE_MESH_INDICES,
  FACE_MESH_LANDMARK_COUNT,
  GazeCalibrationError,
  GazeCalibrationRepository,
  HEAD_POSE_SHIFT_THRESHOLD_DEG,
  HeadPoseCompensator,
  InMemoryCalibrationStorage,
  FileCalibrationStorage,
  KernelRidgeCalibration,
  REST_NOSE_DROP_RATIO,
  WebcamGazePipeline,
  createCalibrationTargets,
  estimateEyeOpenness,
  estimateHeadPose,
  extractGazeFeatures,
  toGazeSample,
  type CalibrationSample,
  type Landmark3D,
} from '../src/index.js';
import type { VisualEntityCandidate } from '@inframe/core-types';

interface SyntheticLandmarkOptions {
  readonly right?: readonly [number, number];
  readonly left?: readonly [number, number];
  readonly yawDeg?: number;
  readonly pitchDeg?: number;
  readonly openness?: number;
}

const HALF_EYE_WIDTH = 0.06;
const EYE_GEOMETRY_IOD = 0.30;

function makeLandmarks(opts: SyntheticLandmarkOptions = {}): Landmark3D[] {
  const landmarks: Landmark3D[] = Array.from({ length: FACE_MESH_LANDMARK_COUNT }, () => ({ x: 0, y: 0 }));
  const rCenter = { x: 0.35, y: 0.5 };
  const lCenter = { x: 0.65, y: 0.5 };
  landmarks[FACE_MESH_INDICES.RIGHT_EYE_OUTER] = { x: rCenter.x - HALF_EYE_WIDTH, y: rCenter.y };
  landmarks[FACE_MESH_INDICES.RIGHT_EYE_INNER] = { x: rCenter.x + HALF_EYE_WIDTH, y: rCenter.y };
  landmarks[FACE_MESH_INDICES.LEFT_EYE_INNER] = { x: lCenter.x - HALF_EYE_WIDTH, y: lCenter.y };
  landmarks[FACE_MESH_INDICES.LEFT_EYE_OUTER] = { x: lCenter.x + HALF_EYE_WIDTH, y: lCenter.y };

  const [rdx, rdy] = opts.right ?? [0, 0];
  const [ldx, ldy] = opts.left ?? [0, 0];
  landmarks[FACE_MESH_INDICES.RIGHT_IRIS_CENTER] = { x: rCenter.x + rdx * EYE_GEOMETRY_IOD, y: rCenter.y + rdy * EYE_GEOMETRY_IOD };
  landmarks[FACE_MESH_INDICES.LEFT_IRIS_CENTER] = { x: lCenter.x + ldx * EYE_GEOMETRY_IOD, y: lCenter.y + ldy * EYE_GEOMETRY_IOD };

  const open = opts.openness ?? 0.3;
  landmarks[FACE_MESH_INDICES.RIGHT_EYE_TOP] = { x: rCenter.x, y: rCenter.y - open * HALF_EYE_WIDTH };
  landmarks[FACE_MESH_INDICES.RIGHT_EYE_BOTTOM] = { x: rCenter.x, y: rCenter.y + open * HALF_EYE_WIDTH };
  landmarks[FACE_MESH_INDICES.LEFT_EYE_TOP] = { x: lCenter.x, y: lCenter.y - open * HALF_EYE_WIDTH };
  landmarks[FACE_MESH_INDICES.LEFT_EYE_BOTTOM] = { x: lCenter.x, y: lCenter.y + open * HALF_EYE_WIDTH };

  const eyeMid = { x: 0.5, y: 0.5 };
  const yawRad = ((opts.yawDeg ?? 0) * Math.PI) / 180;
  const pitchRad = ((opts.pitchDeg ?? 0) * Math.PI) / 180;
  landmarks[FACE_MESH_INDICES.NOSE_TIP] = {
    x: eyeMid.x + Math.tan(yawRad) * EYE_GEOMETRY_IOD,
    y: eyeMid.y + (REST_NOSE_DROP_RATIO + Math.tan(pitchRad)) * EYE_GEOMETRY_IOD,
  };
  return landmarks;
}

/** Deterministic synthetic feature map: screen (x,y) → 4 eye features. */
function featuresForTarget(x: number, y: number): number[] {
  return [(x - 0.5) * 0.08, (y - 0.5) * 0.05, (x - 0.5) * 0.08 * 0.95, (y - 0.5) * 0.05 * 0.95];
}

function fitSyntheticCalibration(points: 5 | 9, deviceId = 'cam_0', dpiScale = 1): KernelRidgeCalibration {
  const model = new KernelRidgeCalibration({ deviceId, dpiScale });
  const samples: CalibrationSample[] = createCalibrationTargets(points).map((target) => ({
    features: featuresForTarget(target.x, target.y),
    target,
  }));
  model.fit(samples);
  return model;
}

describe('@inframe/attention-bus — eye features and head pose', () => {
  it('extracts scale-invariant iris offsets divided by inter-ocular distance', () => {
    const features = extractGazeFeatures(makeLandmarks({ right: [0.03, -0.02], left: [0.04, -0.01] }));
    assert.equal(features.length, 4);
    assert.ok(Math.abs(features[0] - 0.03) < 1e-9);
    assert.ok(Math.abs(features[1] - -0.02) < 1e-9);
    assert.ok(Math.abs(features[2] - 0.04) < 1e-9);
    assert.ok(Math.abs(features[3] - -0.01) < 1e-9);

    // Scaling the whole geometry leaves the normalized features unchanged.
    const scaled = makeLandmarks({ right: [0.03, -0.02], left: [0.04, -0.01] }).map((p) => ({ x: p.x * 2, y: p.y * 2 }));
    const scaledFeatures = extractGazeFeatures(scaled);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs((scaledFeatures[i] as number) - (features[i] as number)) < 1e-9);
    }
  });

  it('rejects too-few, non-finite and degenerate landmarks with typed errors', () => {
    assert.throws(
      () => extractGazeFeatures([]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_LANDMARKS_TOO_FEW',
    );
    const bad = makeLandmarks();
    bad[FACE_MESH_INDICES.NOSE_TIP] = { x: Number.NaN, y: 0 };
    assert.throws(
      () => estimateHeadPose(bad),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_LANDMARKS_INVALID',
    );
    const degenerate = makeLandmarks();
    for (const idx of [
      FACE_MESH_INDICES.RIGHT_EYE_OUTER,
      FACE_MESH_INDICES.RIGHT_EYE_INNER,
      FACE_MESH_INDICES.LEFT_EYE_INNER,
      FACE_MESH_INDICES.LEFT_EYE_OUTER,
    ]) {
      degenerate[idx] = { x: 0.5, y: 0.5 };
    }
    assert.throws(
      () => extractGazeFeatures(degenerate),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_LANDMARKS_INVALID',
    );
  });

  it('estimates yaw, pitch and roll from FaceMesh landmarks', () => {
    const pose = estimateHeadPose(makeLandmarks({ yawDeg: 12, pitchDeg: -5 }));
    assert.ok(Math.abs(pose.yawDeg - 12) < 1e-6);
    assert.ok(Math.abs(pose.pitchDeg - -5) < 1e-6);
    assert.ok(Math.abs(pose.rollDeg) < 1e-6);

    const rolled = makeLandmarks();
    for (const idx of [
      FACE_MESH_INDICES.LEFT_EYE_INNER,
      FACE_MESH_INDICES.LEFT_EYE_OUTER,
      FACE_MESH_INDICES.LEFT_EYE_TOP,
      FACE_MESH_INDICES.LEFT_EYE_BOTTOM,
      FACE_MESH_INDICES.LEFT_IRIS_CENTER,
    ]) {
      const p = rolled[idx] as Landmark3D;
      rolled[idx] = { x: p.x, y: p.y + 0.02 };
    }
    const rolledPose = estimateHeadPose(rolled);
    const expectedRoll = (Math.atan2(0.02, 0.3) * 180) / Math.PI;
    assert.ok(Math.abs(rolledPose.rollDeg - expectedRoll) < 1e-6);
  });

  it('derives blink confidence from eyelid openness', () => {
    assert.equal(estimateEyeOpenness(makeLandmarks({ openness: 0.3 })).confidence, 1);
    assert.equal(estimateEyeOpenness(makeLandmarks({ openness: 0.05 })).confidence, 0);
    const half = estimateEyeOpenness(makeLandmarks({ openness: 0.18 }));
    assert.ok(Math.abs(half.confidence - 0.5) < 1e-9);
    assert.ok(Math.abs(half.rightRatio - 0.18) < 1e-9);
  });

  it('absorbs head-pose drift into a feature bias while keeping gaze changes visible', () => {
    const compensator = new HeadPoseCompensator();
    const base = { right: [0.01, 0.0] as const, left: [0.01, 0.0] as const };

    const first = compensator.process(makeLandmarks({ ...base, yawDeg: 0 }));
    assert.equal(first.shifted, false);
    assert.equal(compensator.isCalibrated, true);
    const baseFeatures = first.features;

    // Small pose jitter (1° < 2°) is ignored.
    const jitter = compensator.process(makeLandmarks({ ...base, yawDeg: 1 }));
    assert.equal(jitter.shifted, false);
    assert.deepEqual(jitter.features, baseFeatures);

    // Head turns 10°: raw iris features jump by +0.04 on both eyes' dx.
    const jump = 0.04;
    const turned = compensator.process(
      makeLandmarks({ right: [0.01 + jump, 0.0], left: [0.01 + jump, 0.0], yawDeg: 10 }),
    );
    assert.equal(turned.shifted, true);
    assert.ok(Math.abs(turned.poseDeltaDeg.yawDeg - 10) < 1e-6);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(Math.abs((turned.features[i] as number) - (baseFeatures[i] as number)) < 1e-9);
    }
    assert.ok(Math.abs(compensator.snapshot().bias[0] - jump) < 1e-9);

    // A gaze change at the new pose stays visible through the bias.
    const gazeDelta = 0.012;
    const looked = compensator.process(
      makeLandmarks({ right: [0.01 + jump + gazeDelta, 0.0], left: [0.01 + jump + gazeDelta, 0.0], yawDeg: 10 }),
    );
    assert.equal(looked.shifted, false);
    assert.ok(Math.abs((looked.features[0] as number) - ((baseFeatures[0] as number) + gazeDelta)) < 1e-9);
    assert.equal(HEAD_POSE_SHIFT_THRESHOLD_DEG, 2);

    compensator.reset();
    assert.equal(compensator.isCalibrated, false);
  });
});

describe('@inframe/attention-bus — kernel ridge calibration', () => {
  it('fits 5-point and 9-point targets with near-zero training error and generalises between targets', () => {
    for (const points of [5, 9] as const) {
      const model = fitSyntheticCalibration(points);
      assert.equal(model.isFitted, true);
      assert.equal(model.sampleCount, points);
      assert.ok(model.trainingRmse < 0.02, `rmse=${model.trainingRmse}`);

      for (const target of createCalibrationTargets(points)) {
        const predicted = model.predict(featuresForTarget(target.x, target.y));
        assert.ok(Math.abs(predicted.x - target.x) < 0.05, `x=${predicted.x} target=${target.x}`);
        assert.ok(Math.abs(predicted.y - target.y) < 0.05, `y=${predicted.y} target=${target.y}`);
      }
    }

    const nine = fitSyntheticCalibration(9);
    const probe = nine.predict(featuresForTarget(0.3, 0.72));
    assert.ok(Math.abs(probe.x - 0.3) < 0.06, `probe.x=${probe.x}`);
    assert.ok(Math.abs(probe.y - 0.72) < 0.06, `probe.y=${probe.y}`);
  });

  it('validates samples, singular systems and feature dimensions with typed errors', () => {
    const model = new KernelRidgeCalibration();
    assert.throws(
      () => model.predict([1, 2, 3, 4]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_NOT_FITTED',
    );
    const four = createCalibrationTargets(5)
      .slice(0, 4)
      .map((target) => ({ features: featuresForTarget(target.x, target.y), target }));
    assert.throws(
      () => model.fit(four),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INSUFFICIENT_SAMPLES',
    );
    assert.throws(
      () =>
        model.fit([
          ...four,
          { features: [1, 2], target: { x: 0.5, y: 0.5 } },
        ]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_SAMPLE',
    );
    assert.throws(
      () =>
        model.fit([
          ...four,
          { features: [0, 0, 0, 0], target: { x: Number.NaN, y: 0.5 } },
        ]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_SAMPLE',
    );

    const singular = new KernelRidgeCalibration({ lambda: 0 });
    const identical = createCalibrationTargets(5).map((target) => ({
      features: [0.01, 0.02, 0.03, 0.04],
      target,
    }));
    assert.throws(
      () => singular.fit(identical),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_SINGULAR',
    );

    const fitted = fitSyntheticCalibration(5);
    assert.throws(
      () => fitted.predict([0.01, 0.02]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_FEATURE_DIM_MISMATCH',
    );
    assert.throws(
      () => fitted.predict([0.01, Number.NaN, 0, 0]),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_SAMPLE',
    );
    assert.throws(
      () => new KernelRidgeCalibration({ gamma: 0 }),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_PROFILE',
    );
  });

  it('serialises, validates and restores calibration profiles per device and DPI', () => {
    const model = fitSyntheticCalibration(9, 'logitech_brio', 1.5);
    const json = model.toJSON();
    assert.equal(json.version, 1);
    assert.equal(json.kind, 'kernel_ridge_rbf');
    assert.equal(json.deviceId, 'logitech_brio');
    assert.equal(json.dpiScale, 1.5);
    assert.equal(json.featureDim, 4);
    assert.equal(json.sampleCount, 9);

    const restored = KernelRidgeCalibration.fromJSON(JSON.parse(JSON.stringify(json)));
    assert.equal(restored.isFitted, true);
    assert.equal(restored.deviceId, 'logitech_brio');
    assert.equal(restored.dpiScale, 1.5);
    for (const [fx, fy] of [
      [0.02, -0.01],
      [-0.03, 0.015],
      [0, 0],
    ] as const) {
      const features = [fx, fy, fx * 0.95, fy * 0.95];
      const a = model.predict(features);
      const b = restored.predict(features);
      assert.ok(Math.abs(a.x - b.x) < 1e-12 && Math.abs(a.y - b.y) < 1e-12);
    }

    const bad: unknown[] = [
      null,
      {},
      { ...json, version: 2 },
      { ...json, kind: 'mlp' },
      { ...json, trainFeatures: json.trainFeatures.slice(0, 3), alphaX: json.alphaX.slice(0, 3), alphaY: json.alphaY.slice(0, 3) },
      { ...json, alphaX: json.alphaX.slice(0, 8) },
      { ...json, featureDim: 0 },
      { ...json, trainFeatures: json.trainFeatures.map((row, i) => (i === 0 ? [...row, 9] : row)) },
      { ...json, alphaY: [...json.alphaY.slice(0, 8), Number.NaN] },
    ];
    for (const candidate of bad) {
      assert.throws(
        () => KernelRidgeCalibration.fromJSON(candidate),
        (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_PROFILE',
      );
    }
    assert.throws(
      () => new KernelRidgeCalibration().toJSON(),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_NOT_FITTED',
    );

    // In-memory repository: separate profiles per (deviceId, dpiScale).
    const memoryRepo = new GazeCalibrationRepository(new InMemoryCalibrationStorage());
    assert.equal(memoryRepo.load('logitech_brio', 1.5), null);
    memoryRepo.save(model);
    const loaded = memoryRepo.load('logitech_brio', 1.5);
    assert.ok(loaded !== null);
    assert.equal(loaded.sampleCount, 9);
    assert.equal(memoryRepo.load('logitech_brio', 2), null);
    memoryRepo.save(fitSyntheticCalibration(5, 'logitech_brio', 2));
    assert.equal(memoryRepo.load('logitech_brio', 2)?.sampleCount, 5);
    assert.equal(memoryRepo.load('logitech_brio', 1.5)?.sampleCount, 9);

    // File-backed storage: atomic write, survives a new storage instance, rejects corrupt JSON.
    const dir = mkdtempSync(join(tmpdir(), 'inframe-gaze-cal-'));
    try {
      const fileRepo = new GazeCalibrationRepository(new FileCalibrationStorage(join(dir, 'nested')));
      fileRepo.save(model);
      const reopened = new GazeCalibrationRepository(new FileCalibrationStorage(join(dir, 'nested')));
      const fromDisk = reopened.load('logitech_brio', 1.5);
      assert.ok(fromDisk !== null);
      const a = model.predict([0.02, -0.01, 0.019, -0.0095]);
      const b = fromDisk.predict([0.02, -0.01, 0.019, -0.0095]);
      assert.ok(Math.abs(a.x - b.x) < 1e-12 && Math.abs(a.y - b.y) < 1e-12);
      assert.equal(reopened.load('other_device', 1.5), null);

      const filePath = join(dir, 'nested', 'gaze-calibration_logitech_brio_dpi1.5.json');
      writeFileSync(filePath, '{ corrupted', 'utf8');
      assert.throws(
        () => fileRepo.load('logitech_brio', 1.5),
        (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_PROFILE',
      );
      fileRepo.remove('logitech_brio', 1.5);
      assert.equal(fileRepo.load('logitech_brio', 1.5), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds 5/9-point target grids and clamps gaze samples into [0,1]', () => {
    const five = createCalibrationTargets(5);
    assert.equal(five.length, 5);
    assert.deepEqual(five[2], { x: 0.5, y: 0.5 });
    const nine = createCalibrationTargets(9);
    assert.equal(nine.length, 9);
    assert.deepEqual(nine[0], { x: 0.1, y: 0.1 });
    assert.deepEqual(nine[4], { x: 0.5, y: 0.5 });
    assert.deepEqual(nine[8], { x: 0.9, y: 0.9 });

    const sample = toGazeSample({ x: 1.2, y: -0.3 }, 1.4, 1234);
    assert.deepEqual(sample, { x: 1, y: 0, conf: 1, ts: 1234 });
  });
});

describe('@inframe/attention-bus — WebcamGazePipeline', () => {
  it('runs the full Tier A pipeline: features → calibration → filter → fixation → timeline → resolver', () => {
    const calibration = fitSyntheticCalibration(9);
    const pipeline = new WebcamGazePipeline({
      calibration,
      screen: { width: 1920, height: 1080 },
      sigmaPx: 60,
      eyeVoiceLeadMs: 200,
    });

    const lookAt = (x: number, y: number, ts: number, openness = 0.3) => {
      const f = featuresForTarget(x, y);
      return pipeline.processFrame({
        landmarks: makeLandmarks({ right: [f[0] as number, f[1] as number], left: [f[2] as number, f[3] as number], openness }),
        tsMs: ts,
      });
    };

    // 1) Dwell on the top-right chart region for ~210ms at 30Hz.
    let fixationResult = null;
    let firstFixationAt: number | null = null;
    for (let i = 0; i < 8; i += 1) {
      const ts = 1000 + i * 30;
      const res = lookAt(0.8, 0.2, ts);
      assert.equal(res.accepted, true);
      assert.equal(res.fixation, null);
      if (firstFixationAt === null) firstFixationAt = ts;
    }

    // 2) Saccade to the bottom-left text block: flushes the first fixation, then dwell until the
    //    adaptive 1€ filter has settled on the new region.
    for (let i = 0; i < 30; i += 1) {
      const ts = 1240 + i * 30;
      const res = lookAt(0.2, 0.8, ts);
      assert.equal(res.accepted, true);
      if (res.fixation && fixationResult === null) fixationResult = res.fixation;
    }

    assert.ok(fixationResult !== null);
    assert.ok(Math.abs(fixationResult.cx - 0.8) < 0.05, `cx=${fixationResult.cx}`);
    assert.ok(Math.abs(fixationResult.cy - 0.2) < 0.05, `cy=${fixationResult.cy}`);
    assert.ok(fixationResult.durationMs >= 150, `duration=${fixationResult.durationMs}`);
    assert.ok(firstFixationAt !== null);

    // Current gaze evidence has converged to the bottom-left region in screen pixels.
    const evidence = pipeline.currentGazeEvidence();
    assert.ok(evidence !== null);
    assert.ok(Math.abs(evidence.x - 0.2 * 1920) < 60, `x=${evidence.x}`);
    assert.ok(Math.abs(evidence.y - 0.8 * 1080) < 60, `y=${evidence.y}`);
    assert.equal(evidence.confidence, 1);
    assert.equal(evidence.sigmaPx, 60);
    assert.ok(evidence.dwellMs > 0);

    // 3) Eye-voice span: utterance spoken 200ms after the fixation mid lands on the first fixation.
    const spokenTs = Math.round((fixationResult.startTs + fixationResult.endTs) / 2) + 200;
    const attachment = pipeline.bindUtterance('为什么这个图表掉了？', spokenTs);
    assert.ok(attachment !== null);
    assert.equal(attachment.outlineStyle, 'gaze_blue_ring');
    assert.ok(attachment.gazeFixation !== undefined);
    assert.ok(Math.abs((attachment.gazeFixation?.cx ?? 0) - 0.8) < 0.05);

    // 4) Resolver fusion: gaze evidence in px selects the bottom-left paragraph candidate.
    const candidates: VisualEntityCandidate[] = [
      { id: 'chart', kind: 'chart', label: 'Revenue chart', box: { x: 1250, y: 120, width: 520, height: 320 }, prior: 0.5 },
      { id: 'para', kind: 'text_block', label: 'Paragraph', box: { x: 150, y: 700, width: 640, height: 260 }, prior: 0.5 },
    ];
    const resolution = pipeline.resolveTarget(candidates);
    assert.equal(resolution.status, 'resolved');
    assert.equal(resolution.resolvedTarget?.id, 'para');
    assert.ok(resolution.activeModalities.includes('gaze'));

    // 5) Dropped (blink) frame clears evidence and yields no_match with gaze-only evidence.
    const blink = lookAt(0.2, 0.8, 2200, 0.05);
    assert.equal(blink.accepted, false);
    assert.equal(pipeline.currentGazeEvidence(), null);
    const afterBlink = pipeline.resolveTarget(candidates);
    assert.equal(afterBlink.status, 'no_match');

    // 6) AttentionBus integration: accepted frame -> gaze event in px.
    const busEvents: unknown[] = [];
    const bus = { ingest: (event: unknown) => busEvents.push(event) };
    assert.equal(pipeline.ingestIntoBus(bus, 2260), false);
    const recovered = lookAt(0.2, 0.8, 2260);
    assert.equal(recovered.accepted, true);
    assert.equal(pipeline.ingestIntoBus(bus, 2260), true);
    assert.equal(busEvents.length, 1);
    const gazeEvent = busEvents[0] as { t: string; x: number; y: number; conf: number; dwellMs: number; ts: number };
    assert.equal(gazeEvent.t, 'gaze');
    assert.equal(gazeEvent.ts, 2260);
    assert.equal(gazeEvent.conf, 1);
    assert.ok(Math.abs(gazeEvent.x - 0.2 * 1920) < 80);
    assert.ok(Math.abs(gazeEvent.y - 0.8 * 1080) < 80);

    const stats = pipeline.getStats();
    assert.equal(stats.acceptedFrames, 39);
    assert.equal(stats.droppedFrames, 1);
    assert.ok(stats.fixations >= 1);
    assert.equal(pipeline.getStats().headPoseShifts, 0);
  });

  it('counts head-pose shifts, flushes final fixations and rejects malformed confidence', () => {
    const calibration = fitSyntheticCalibration(9);
    const pipeline = new WebcamGazePipeline({ calibration });
    const f = featuresForTarget(0.5, 0.5);

    for (let i = 0; i < 5; i += 1) {
      pipeline.processFrame({
        landmarks: makeLandmarks({ right: [f[0] as number, f[1] as number], left: [f[2] as number, f[3] as number] }),
        tsMs: 2000 + i * 30,
      });
    }
    // Head turns 8° while gaze is unchanged: the compensator re-baselines and the prediction stays centred.
    const turned = pipeline.processFrame({
      landmarks: makeLandmarks({
        right: [(f[0] as number) + 0.04, f[1] as number],
        left: [(f[2] as number) + 0.04, f[3] as number],
        yawDeg: 8,
      }),
      tsMs: 2150,
    });
    assert.equal(turned.accepted, true);
    assert.equal(turned.headPoseShifted, true);
    assert.ok(Math.abs((turned.rawScreen?.x ?? 0) - 0.5) < 0.05, `x=${turned.rawScreen?.x}`);
    assert.equal(pipeline.getStats().headPoseShifts, 1);

    const flushed = pipeline.flush();
    assert.ok(flushed !== null);
    assert.ok(flushed.durationMs >= 100);

    assert.throws(
      () =>
        pipeline.processFrame({
          landmarks: makeLandmarks(),
          tsMs: 2200,
          confidence: Number.NaN,
        }),
      (err: unknown) => err instanceof GazeCalibrationError && err.code === 'GAZE_CALIBRATION_INVALID_SAMPLE',
    );
  });
});
