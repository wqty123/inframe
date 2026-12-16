/**
 * Gaze pronoun stack & subconscious friction hint (issue #37 §3).
 *
 * Recent dwell targets become `$1/$2/$3` for verb-only voice commands, and
 * regression saccades (A → B → A) raise a paper-margin microglow that fades
 * one second after attention leaves the region.
 */
import { centeredRoi } from './fastpath.js';
import type { GazeSample } from './reference.js';
import type { Rect, ScreenSize } from './types.js';

export interface AttentionSample extends GazeSample {
  readonly targetId?: string;
}

export interface GazeSlot {
  readonly pronoun: '$1' | '$2' | '$3';
  readonly targetId: string | null;
  readonly x: number;
  readonly y: number;
  readonly roi: Rect;
  readonly ts: number;
  readonly durationMs: number;
}

export interface PronounResolution {
  readonly tokens: readonly string[];
  readonly slots: readonly GazeSlot[];
}

const PRONOUNS = ['$1', '$2', '$3'] as const;

const sampleKey = (sample: AttentionSample, roiSize: number): string =>
  sample.targetId && sample.targetId.trim()
    ? `id:${sample.targetId}`
    : `grid:${Math.floor(sample.x / roiSize)}:${Math.floor(sample.y / roiSize)}`;

const keyFromCoords = (x: number, y: number, targetId: string | null, roiSize: number): string =>
  targetId && targetId.trim()
    ? `id:${targetId}`
    : `grid:${Math.floor(x / roiSize)}:${Math.floor(y / roiSize)}`;

/** Bounded recent-fixation stack with 5s TTL and stable `$1/$2/$3` naming. */
export class GazePronounStack {
  private readonly screen: ScreenSize;
  private readonly roiSize: number;
  private readonly dwellMs: number;
  private readonly windowMs: number;
  private readonly maxSlots: number;
  private slots: GazeSlot[] = [];
  private activeKey: string | null = null;
  private activeStartedAt = 0;
  private activeTargetId: string | null = null;
  private activeX = 0;
  private activeY = 0;
  private activeWarmed = false;

  constructor(
    screen: ScreenSize,
    options: { readonly roiSize?: number; readonly dwellMs?: number; readonly windowMs?: number; readonly maxSlots?: number } = {},
  ) {
    this.screen = screen;
    this.roiSize = options.roiSize ?? 256;
    this.dwellMs = options.dwellMs ?? 150;
    this.windowMs = options.windowMs ?? 5000;
    this.maxSlots = Math.max(1, Math.min(3, options.maxSlots ?? 3));
  }

  /** Returns slots created by this sample. */
  push(sample: AttentionSample): readonly GazeSlot[] {
    this.prune(sample.ts);
    const key = sampleKey(sample, this.roiSize);
    if (key !== this.activeKey) {
      this.close(sample.ts);
      this.activeKey = key;
      this.activeStartedAt = sample.ts;
      this.activeTargetId = sample.targetId ?? null;
      this.activeX = sample.x;
      this.activeY = sample.y;
      this.activeWarmed = false;
    } else {
      this.activeX = sample.x;
      this.activeY = sample.y;
    }
    if (!this.activeWarmed && sample.ts - this.activeStartedAt >= this.dwellMs && sample.confidence > 0) {
      return this.commitSlot(sample.ts);
    }
    return [];
  }

  slotsSnapshot(): readonly GazeSlot[] {
    return this.slots.map((slot) => ({ ...slot, roi: { ...slot.roi } }));
  }

  resolve(phrase: string, now?: number): PronounResolution {
    const reference = now ?? (this.slots.at(-1)?.ts ?? Date.now());
    this.prune(reference);
    const explicit = [...phrase.matchAll(/\$([1-3])/g)].map((match) => `$ ${match[1]}`.replace(' ', ''));
    const tokens = explicit.length > 0
      ? explicit
      : /两个|它们俩|俩/.test(phrase)
        ? this.slots.slice(0, 2).map((slot) => slot.pronoun)
        : /三个/.test(phrase)
          ? this.slots.map((slot) => slot.pronoun)
          : /这个|这里|它/.test(phrase)
            ? this.slots.slice(-1).map((slot) => slot.pronoun)
            : [];
    const tokensAsPronouns = tokens.filter((token): token is GazeSlot['pronoun'] =>
      token === '$1' || token === '$2' || token === '$3');
    return {
      tokens,
      slots: tokensAsPronouns
        .map((token) => this.slots.find((slot) => slot.pronoun === token))
        .filter((slot): slot is GazeSlot => Boolean(slot))
        .map((slot) => ({ ...slot, roi: { ...slot.roi } })),
    };
  }

  private commitSlot(now: number): readonly GazeSlot[] {
    const key = this.activeKey!;
    const slot: GazeSlot = {
      pronoun: PRONOUNS[0],
      targetId: this.activeTargetId,
      x: this.activeX,
      y: this.activeY,
      roi: centeredRoi(this.screen, this.activeX, this.activeY, this.roiSize),
      ts: now,
      durationMs: now - this.activeStartedAt,
    };
    this.slots.push(slot);
    if (this.slots.length > this.maxSlots) this.slots.shift();
    this.slots.forEach((entry, index) => {
      (entry as { pronoun: GazeSlot['pronoun'] }).pronoun = PRONOUNS[index] ?? '$3';
    });
    this.activeWarmed = true;
    // Keep future samples in the same region from creating duplicate slots.
    this.activeKey = key;
    return [slot];
  }

  private close(now: number): void {
    if (this.activeKey && !this.activeWarmed && now - this.activeStartedAt >= this.dwellMs) {
      this.commitSlot(now);
    }
    this.activeKey = null;
    this.activeStartedAt = 0;
    this.activeTargetId = null;
    this.activeWarmed = false;
  }

  private prune(now: number): void {
    this.slots = this.slots.filter((slot) => now - slot.ts <= this.windowMs);
    this.slots.forEach((entry, index) => {
      (entry as { pronoun: GazeSlot['pronoun'] }).pronoun = PRONOUNS[index] ?? '$3';
    });
  }
}

export interface FrustrationHint {
  readonly visible: boolean;
  readonly roi: Rect | null;
  readonly reason: 'regression' | 'idle' | 'none';
}

/** Detects A → B → A regression saccades and expires the hint after 1s of gaze absence. */
export class RegressionHintDetector {
  private readonly screen: ScreenSize;
  private readonly roiSize: number;
  private readonly regressionWindowMs: number;
  private readonly fadeMs: number;
  private recent: Array<{ readonly key: string; readonly x: number; readonly y: number; readonly ts: number }> = [];
  private active: { roi: Rect; lastSeen: number } | null = null;

  constructor(
    screen: ScreenSize,
    options: { readonly roiSize?: number; readonly regressionWindowMs?: number; readonly fadeMs?: number } = {},
  ) {
    this.screen = screen;
    this.roiSize = options.roiSize ?? 256;
    this.regressionWindowMs = options.regressionWindowMs ?? 1200;
    this.fadeMs = options.fadeMs ?? 1000;
  }

  push(sample: AttentionSample): FrustrationHint {
    const key = keyFromCoords(sample.x, sample.y, sample.targetId ?? null, this.roiSize);
    if (this.active && this.insideActive(sample)) this.active.lastSeen = sample.ts;
    const previous = this.recent.at(-1);
    const beforePrevious = this.recent.at(-2);
    if (previous && beforePrevious && previous.key !== beforePrevious.key && key === beforePrevious.key
      && sample.ts - previous.ts <= this.regressionWindowMs && sample.confidence > 0) {
      this.active = {
        roi: centeredRoi(this.screen, sample.x, sample.y, this.roiSize),
        lastSeen: sample.ts,
      };
      this.recent = [previous, { key, x: sample.x, y: sample.y, ts: sample.ts }];
      return this.state(sample.ts);
    }
    if (!previous || previous.key !== key) {
      this.recent = [...this.recent.slice(-1), { key, x: sample.x, y: sample.y, ts: sample.ts }];
    }
    return this.state(sample.ts);
  }

  tick(now: number): FrustrationHint {
    return this.state(now);
  }

  private insideActive(sample: AttentionSample): boolean {
    if (!this.active) return false;
    const { roi } = this.active;
    return sample.x >= roi.x && sample.x <= roi.x + roi.width
      && sample.y >= roi.y && sample.y <= roi.y + roi.height;
  }

  private state(now: number): FrustrationHint {
    if (!this.active) return { visible: false, roi: null, reason: 'none' };
    if (now - this.active.lastSeen >= this.fadeMs) {
      this.active = null;
      return { visible: false, roi: null, reason: 'idle' };
    }
    return { visible: true, roi: { ...this.active.roi }, reason: 'regression' };
  }
}
