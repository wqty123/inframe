import type { Rect, TimestampMs } from '@inframe/core-types';

/**
 * 1€ (One-Euro) adaptive low-pass filter (Casiez et al., CHI 2012).
 * Heavily smooths jitter during slow fixations while remaining lag-free during fast saccades.
 */
class OneEuroFilter1D {
  private prevValue: number | null = null;
  private prevDeriv = 0;
  private prevTs: TimestampMs | null = null;

  constructor(
    private readonly minCutoff = 1.0,
    private readonly beta = 0.007,
    private readonly dCutoff = 1.0,
  ) {}

  filter(value: number, ts: TimestampMs): number {
    if (this.prevValue === null || this.prevTs === null || ts <= this.prevTs) {
      this.prevValue = value;
      this.prevTs = ts;
      return value;
    }

    const dtSec = Math.max(1e-3, (ts - this.prevTs) / 1000);
    const dVal = (value - this.prevValue) / dtSec;
    const alphaD = this.alpha(dtSec, this.dCutoff);
    const smoothedDeriv = alphaD * dVal + (1 - alphaD) * this.prevDeriv;

    const cutoff = this.minCutoff + this.beta * Math.abs(smoothedDeriv);
    const alphaV = this.alpha(dtSec, cutoff);
    const filtered = alphaV * value + (1 - alphaV) * this.prevValue;

    this.prevValue = filtered;
    this.prevDeriv = smoothedDeriv;
    this.prevTs = ts;
    return filtered;
  }

  private alpha(dtSec: number, cutoffHz: number): number {
    const tau = 1 / (2 * Math.PI * cutoffHz);
    return 1 / (1 + tau / dtSec);
  }
}

export class OneEuroFilter2D {
  private readonly fx: OneEuroFilter1D;
  private readonly fy: OneEuroFilter1D;

  constructor(minCutoff = 1.0, beta = 0.007, dCutoff = 1.0) {
    this.fx = new OneEuroFilter1D(minCutoff, beta, dCutoff);
    this.fy = new OneEuroFilter1D(minCutoff, beta, dCutoff);
  }

  filter(x: number, y: number, ts: TimestampMs): { x: number; y: number } {
    return {
      x: this.fx.filter(x, ts),
      y: this.fy.filter(y, ts),
    };
  }
}

export type GazeSample = {
  x: number; // normalized [0, 1]
  y: number; // normalized [0, 1]
  conf: number;
  ts: TimestampMs;
};

export type Fixation = {
  cx: number;
  cy: number;
  startTs: TimestampMs;
  endTs: TimestampMs;
  durationMs: number;
};

/**
 * I-DT (Dispersion-Threshold Identification) fixation detector.
 */
export class IdtFixationDetector {
  private window: GazeSample[] = [];
  private readonly maxDispersion: number;
  private readonly minDurationMs: number;
  private readonly minConf: number;

  constructor(opts: { maxDispersion?: number; minDurationMs?: number; minConf?: number } = {}) {
    this.maxDispersion = opts.maxDispersion ?? 0.03;
    this.minDurationMs = opts.minDurationMs ?? 100;
    this.minConf = opts.minConf ?? 0.65;
  }

  push(sample: GazeSample): Fixation | null {
    if (sample.conf < this.minConf) return null;
    this.window.push(sample);

    const disp = this.dispersion(this.window);
    if (disp > this.maxDispersion) {
      const prior = this.window.slice(0, -1);
      const fixation = this.tryBuildFixation(prior);
      this.window = [sample];
      return fixation;
    }

    return null;
  }

  flush(): Fixation | null {
    const fixation = this.tryBuildFixation(this.window);
    this.window = [];
    return fixation;
  }

  private dispersion(samples: GazeSample[]): number {
    if (samples.length === 0) return 0;
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (const s of samples) {
      if (s.x < minX) minX = s.x;
      if (s.x > maxX) maxX = s.x;
      if (s.y < minY) minY = s.y;
      if (s.y > maxY) maxY = s.y;
    }
    return (maxX - minX) + (maxY - minY);
  }

  private tryBuildFixation(samples: GazeSample[]): Fixation | null {
    if (samples.length < 2) return null;
    const startTs = samples[0].ts;
    const endTs = samples[samples.length - 1].ts;
    const durationMs = endTs - startTs;
    if (durationMs < this.minDurationMs) return null;

    let sumX = 0;
    let sumY = 0;
    for (const s of samples) {
      sumX += s.x;
      sumY += s.y;
    }
    return {
      cx: Number((sumX / samples.length).toFixed(4)),
      cy: Number((sumY / samples.length).toFixed(4)),
      startTs,
      endTs,
      durationMs,
    };
  }
}

export type DeicticAttachment = {
  index: number;
  phrase: string;
  spokenTs: TimestampMs;
  gazeFixation?: Fixation;
  selectedRegion?: Rect;
  outlineStyle: 'gaze_blue_ring' | 'selection_box';
};

const DEICTIC_REGEX = /\b(this|that|here|these|those)\b|(这个|那个|这里|这块|这段)/i;

/**
 * Fovea-style Multi-Deictic Timeline:
 * Aligns spoken deictic phrases ("Why did this chart drop? Was it this change?")
 * with the user's gaze fixation ~200ms prior (eye-voice span compensation).
 */
export class DeicticTimeline {
  private fixations: Fixation[] = [];
  private attachments: DeicticAttachment[] = [];
  private readonly eyeVoiceLeadMs: number;

  constructor(eyeVoiceLeadMs = 200) {
    this.eyeVoiceLeadMs = eyeVoiceLeadMs;
  }

  recordFixation(fixation: Fixation): void {
    this.fixations.push(fixation);
  }

  bindUtterance(phrase: string, spokenTs: TimestampMs, selectedRegion?: Rect): DeicticAttachment | null {
    if (!DEICTIC_REGEX.test(phrase) && !selectedRegion) {
      return null;
    }

    const targetTs = spokenTs - this.eyeVoiceLeadMs;
    let bestFixation: Fixation | undefined;
    let bestDist = Infinity;

    for (const f of this.fixations) {
      const mid = (f.startTs + f.endTs) / 2;
      const dist = Math.abs(mid - targetTs);
      if (dist < bestDist && dist <= 1_500) {
        bestDist = dist;
        bestFixation = f;
      }
    }

    const attachment: DeicticAttachment = {
      index: this.attachments.length + 1,
      phrase,
      spokenTs,
      gazeFixation: selectedRegion ? undefined : bestFixation,
      selectedRegion,
      outlineStyle: selectedRegion ? 'selection_box' : 'gaze_blue_ring',
    };
    this.attachments.push(attachment);
    return attachment;
  }

  getAttachments(): DeicticAttachment[] {
    return [...this.attachments];
  }

  clear(): void {
    this.fixations = [];
    this.attachments = [];
  }
}
