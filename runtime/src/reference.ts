/**
 * P3 gaze-first deictic reference fusion (issue #35 §3).
 *
 * ASR word-level timestamps ( gaze sampled at `t_word - 200ms`), gaze fixations,
 * MobileSAM/UIA candidates, plus mouse hover and text selection as precision
 * handover signals. Pure logic: the daemon/runtime only feeds timestamped
 * samples in and gets a stable scene-candidate id out.
 */
import type { Rect, SceneCandidate } from './types.js';

export interface GazeSample {
  readonly ts: number;
  readonly x: number;
  readonly y: number;
  readonly confidence: number;
  readonly sigmaPx: number;
}

export interface PointerSample {
  readonly ts: number;
  readonly x: number;
  readonly y: number;
}

export interface SelectionSample {
  readonly ts: number;
  readonly rect: Rect;
}

export interface WordTiming {
  readonly word: string;
  readonly startMs: number;
  readonly endMs: number;
}

export type ResolutionMethod = 'selection' | 'pointer' | 'gaze' | 'gaze_spatial' | 'none';

export interface ReferenceResolution {
  readonly target: SceneCandidate | null;
  readonly method: ResolutionMethod;
  readonly confidence: number;
  readonly gazePoint: { readonly x: number; readonly y: number } | null;
  readonly alternatives: readonly string[];
}

export interface DeicticDetection {
  readonly deictic: boolean;
  readonly selector: 'point' | 'center' | 'label' | null;
  readonly label?: string;
}

const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });
const inside = (r: Rect, x: number, y: number) => x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height;

/** Recognizes the Chinese deictic forms used in acceptance criteria. */
export function detectDeictic(phrase: string): DeicticDetection {
  if (/中间|中央|正中/.test(phrase)) return { deictic: true, selector: 'center' };
  const label = phrase.match(/图表|图片|图像|公式|段落|这段|这行|图标|公式块/)?.[0];
  if (/这里|这儿|这个|这块|那段|那个|那里|此处/.test(phrase)) {
    return { deictic: true, selector: 'point', ...(label ? { label } : {}) };
  }
  if (label) return { deictic: true, selector: 'label', label };
  return { deictic: false, selector: null };
}

export class ReferenceFusion {
  private readonly gazes: GazeSample[] = [];
  private readonly pointers: PointerSample[] = [];
  private selection: SelectionSample | null = null;

  pushGaze(sample: GazeSample): this {
    this.gazes.push(sample);
    if (this.gazes.length > 256) this.gazes.shift();
    return this;
  }

  pushPointer(sample: PointerSample): this {
    this.pointers.push(sample);
    if (this.pointers.length > 64) this.pointers.shift();
    return this;
  }

  setSelection(sample: SelectionSample | null): this {
    this.selection = sample;
    return this;
  }

  reset(): void {
    this.gazes.length = 0;
    this.pointers.length = 0;
    this.selection = null;
  }

  /**
   * Picks the gaze sample inside `[word.endMs - 200, word.endMs]` (the Eye-Voice
   * Span), preferring the latest high-confidence sample. Falls back to the
   * nearest earlier sample within 500 ms when the 200 ms window is empty.
   */
  gazeAtWord(word: WordTiming): GazeSample | null {
    const window = this.gazes.filter((g) => g.ts >= word.endMs - 200 && g.ts <= word.endMs && g.confidence > 0);
    if (window.length > 0) {
      return window.reduce((best, g) => (g.confidence >= best.confidence && g.ts >= best.ts ? g : best));
    }
    const earlier = this.gazes.filter((g) => g.ts < word.endMs && word.endMs - g.ts <= 500 && g.confidence > 0);
    return earlier.length ? earlier[earlier.length - 1]! : null;
  }

  resolve(
    phrase: string,
    word: WordTiming,
    candidates: readonly SceneCandidate[],
  ): ReferenceResolution {
    if (candidates.length === 0) {
      return { target: null, method: 'none', confidence: 0, gazePoint: null, alternatives: [] };
    }
    const detection = detectDeictic(phrase);
    const gaze = this.gazeAtWord(word);
    const gazePoint = gaze ? { x: gaze.x, y: gaze.y } : null;
    const rankedByGaze = gaze
      ? [...candidates].sort((a, b) => {
          const da = Math.hypot(center(a.box).x - gaze.x, center(a.box).y - gaze.y);
          const db = Math.hypot(center(b.box).x - gaze.x, center(b.box).y - gaze.y);
          return da - db;
        })
      : [...candidates];

    // Text selection has the highest spatial precision (explicitly marked text).
    if (this.selection && word.endMs - this.selection.ts <= 1000) {
      const sel = this.selection.rect;
      const selected = candidates.find((c) =>
        c.box.x <= sel.x + sel.width && c.box.x + c.box.width >= sel.x &&
        c.box.y <= sel.y + sel.height && c.box.y + c.box.height >= sel.y);
      if (selected) return this.result(selected, 'selection', 0.96, gazePoint, rankedByGaze);
    }

    // Mouse hover takes over from gaze when it is fresher and lands in a candidate.
    const hover = [...this.pointers].reverse().find((p) => p.ts <= word.endMs && word.endMs - p.ts <= 300);
    if (hover) {
      const hovered = candidates.find((c) => inside(c.box, hover.x, hover.y));
      if (hovered) return this.result(hovered, 'pointer', 0.9, gazePoint, rankedByGaze);
    }

    if (detection.selector === 'center') {
      // Eye first: restrict to the gaze row/band, then pick the middle object.
      const band = gaze
        ? rankedByGaze.filter((c) => Math.abs(center(c.box).y - gaze!.y) <= 140)
        : candidates;
      const pool = band.length > 0 ? band : candidates;
      const ordered = [...pool].sort((a, b) => center(a.box).x - center(b.box).x);
      const middle = ordered[Math.floor(ordered.length / 2)]!;
      return this.result(middle, gaze ? 'gaze_spatial' : 'none', gaze ? 0.85 * gaze.confidence : 0.5, gazePoint, ordered);
    }

    if (detection.selector === 'label' && detection.label) {
      const matching = candidates.find((c) =>
        c.label === detection.label || c.text === detection.label || c.kind === detection.label);
      if (matching) return this.result(matching, gaze ? 'gaze_spatial' : 'none', gaze ? 0.82 * gaze.confidence : 0.5, gazePoint, rankedByGaze);
    }

    if (gaze) {
      const hit = rankedByGaze.find((c) => inside(c.box, gaze.x, gaze.y))
        ?? rankedByGaze.find((c) => {
            const cc = center(c.box);
            return Math.hypot(cc.x - gaze.x, cc.y - gaze.y) <= gaze.sigmaPx * 4;
          });
      if (hit) {
        const cc = center(hit.box);
        const dist = Math.hypot(cc.x - gaze.x, cc.y - gaze.y);
        const confidence = Math.max(0, Math.min(1, gaze.confidence * Math.exp(-dist / Math.max(1, gaze.sigmaPx * 3))));
        return this.result(hit, 'gaze', confidence, gazePoint, rankedByGaze);
      }
    }
    return { target: null, method: 'none', confidence: 0, gazePoint, alternatives: rankedByGaze.map((c) => c.id) };
  }

  private result(
    target: SceneCandidate,
    method: ResolutionMethod,
    confidence: number,
    gazePoint: { readonly x: number; readonly y: number } | null,
    alternatives: readonly SceneCandidate[],
  ): ReferenceResolution {
    return {
      target,
      method,
      confidence: Number(Math.max(0, Math.min(1, confidence)).toFixed(3)),
      gazePoint,
      alternatives: alternatives.filter((c) => c.id !== target.id).map((c) => c.id),
    };
  }
}
