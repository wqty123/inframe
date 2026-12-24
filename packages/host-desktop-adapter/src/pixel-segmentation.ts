import type {
  BoundingBox,
  ISceneGraphProvider,
  SceneGraphSnapshot,
  SceneQueryContext,
  VisualEntityCandidate,
  VisualEntityKind,
} from '@inframe/core-types';

export interface RawSegmentationSegment {
  readonly id: string;
  readonly label: string;
  readonly box: BoundingBox;
  /** Confidence in [0,1]. */
  readonly score: number;
  readonly maskRef?: string;
}

export interface SegmentationBackendRequest {
  readonly viewport: BoundingBox;
  /** Restrict open-vocabulary prompts when supplied by the caller/provider options. */
  readonly labels?: readonly string[];
  readonly maxSegments?: number;
}

/** Local open-vocabulary segmentation worker (e.g. Grounded-SAM / ONNX segmentation). */
export interface SegmentationBackendPort {
  readonly name?: string;
  isAvailable?(): boolean | Promise<boolean>;
  segment(request: SegmentationBackendRequest): Promise<readonly RawSegmentationSegment[]>;
}

export type PixelSegmentationErrorCode =
  | 'SEGMENTATION_UNSUPPORTED'
  | 'SEGMENTATION_BACKEND_UNAVAILABLE'
  | 'SEGMENTATION_FAILED';

export class PixelSegmentationError extends Error {
  readonly code: PixelSegmentationErrorCode;

  constructor(code: PixelSegmentationErrorCode, message: string) {
    super(message);
    this.name = 'PixelSegmentationError';
    this.code = code;
  }
}

export interface PixelSegmentationProviderOptions {
  readonly backend: SegmentationBackendPort;
  readonly id?: string;
  readonly priority?: number;
  readonly minScore?: number;
  /** IoU above which a lower-scored overlapping segment is suppressed. Defaults to 0.65. */
  readonly iouThreshold?: number;
  readonly now?: () => number;
  readonly maxLabelLength?: number;
  readonly maxSegments?: number;
  /** Open-vocabulary prompts forwarded to the backend (e.g. `['person', 'chart', 'icon', 'text']`). */
  readonly labels?: readonly string[];
  /** Explicit label → kind overrides, checked before the built-in heuristics. */
  readonly kindOverrides?: Readonly<Record<string, VisualEntityKind>>;
}

const LABEL_RULES: ReadonlyArray<{ readonly kind: VisualEntityKind; readonly pattern: RegExp }> = [
  { kind: 'desktop_icon', pattern: /desktop[\s_-]*icon|桌面图标|桌面快捷方式/ },
  { kind: 'person', pattern: /\b(person|people|human|face|man|woman|child)\b|人物|人像|人脸|身体/ },
  { kind: 'chart', pattern: /\b(chart|graph|plot|diagram|table)\b|图表|曲线|柱状图|饼图|折线图|表格/ },
  { kind: 'ui_control', pattern: /\b(icon|button|menu|toolbar|checkbox|widget)\b|按钮|图标|控件|菜单/ },
  { kind: 'text_block', pattern: /\b(text|caption|paragraph|title|label)\b|文字|文本|段落|标题/ },
  { kind: 'image_region', pattern: /\b(image|photo|picture|thumbnail|wallpaper|background)\b|图片|图像|照片|壁纸|背景/ },
];

/** Deterministic open-vocabulary label → `VisualEntityKind` heuristic. */
export function segmentationLabelKind(label: string, overrides?: Readonly<Record<string, VisualEntityKind>>): VisualEntityKind {
  if (typeof label !== 'string') return 'unknown';
  const normalized = label.trim().toLowerCase();
  if (normalized.length === 0) return 'unknown';
  if (overrides && typeof overrides === 'object') {
    for (const [key, kind] of Object.entries(overrides)) {
      if (key.trim().toLowerCase() === normalized) return kind;
    }
  }
  for (const rule of LABEL_RULES) {
    if (rule.pattern.test(normalized)) return rule.kind;
  }
  return 'unknown';
}

function isPositiveBox(box: BoundingBox): boolean {
  return (
    !!box &&
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

function clipToViewport(box: BoundingBox, viewport: BoundingBox): BoundingBox | null {
  const x1 = Math.max(box.x, viewport.x);
  const y1 = Math.max(box.y, viewport.y);
  const x2 = Math.min(box.x + box.width, viewport.x + viewport.width);
  const y2 = Math.min(box.y + box.height, viewport.y + viewport.height);
  if (!(x2 > x1) || !(y2 > y1)) return null;
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 };
}

function intersectionOverUnion(a: BoundingBox, b: BoundingBox): number {
  const overlap = clipToViewport(a, b);
  if (!overlap) return 0;
  const overlapArea = overlap.width * overlap.height;
  const union = a.width * a.height + b.width * b.height - overlapArea;
  return union > 0 ? overlapArea / union : 0;
}

function compareIds(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeLabel(text: string | undefined, maxLen: number): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, Math.max(0, maxLen - 1))}…` : collapsed;
}

/**
 * Open-vocabulary pixel segmentation scene provider (`ISceneGraphProvider`, source
 * `pixel_segmentation`). Used when DOM / UIA trees are unavailable (games, canvas
 * apps, wallpaper / media surfaces). Segments are thresholded, NMS-suppressed,
 * clipped to the viewport and classified by label heuristics.
 */
export class PixelSegmentationProvider implements ISceneGraphProvider {
  readonly id: string;
  readonly source = 'pixel_segmentation' as const;
  readonly priority: number;

  private readonly backend: SegmentationBackendPort;
  private readonly minScore: number;
  private readonly iouThreshold: number;
  private readonly now: () => number;
  private readonly maxLabelLength: number;
  private readonly maxSegments: number | undefined;
  private readonly labels: readonly string[] | undefined;
  private readonly kindOverrides: Readonly<Record<string, VisualEntityKind>> | undefined;

  constructor(options: PixelSegmentationProviderOptions) {
    this.backend = options.backend;
    this.id = options.id ?? 'pixel-segmentation';
    this.priority = options.priority ?? 50;
    this.minScore = Number.isFinite(options.minScore) ? (options.minScore as number) : 0.35;
    this.iouThreshold = Number.isFinite(options.iouThreshold)
      ? Math.min(1, Math.max(0, options.iouThreshold as number))
      : 0.65;
    this.now = options.now ?? (() => Date.now());
    this.maxLabelLength =
      Number.isInteger(options.maxLabelLength) && (options.maxLabelLength as number) > 0 ? (options.maxLabelLength as number) : 80;
    this.maxSegments =
      Number.isInteger(options.maxSegments) && (options.maxSegments as number) > 0 ? (options.maxSegments as number) : undefined;
    this.labels = options.labels ? [...options.labels] : undefined;
    this.kindOverrides = options.kindOverrides ? { ...options.kindOverrides } : undefined;
  }

  supports(ctx: SceneQueryContext): boolean {
    if (!ctx || typeof ctx !== 'object') return false;
    if (!isPositiveBox(ctx.viewport)) return false;
    return typeof ctx.appId === 'string' && ctx.appId.trim().length > 0;
  }

  async extractCandidates(ctx: SceneQueryContext): Promise<SceneGraphSnapshot> {
    if (!this.supports(ctx)) {
      throw new PixelSegmentationError('SEGMENTATION_UNSUPPORTED', `Pixel segmentation cannot serve app "${ctx?.appId ?? 'unknown'}"`);
    }
    if (this.backend.isAvailable) {
      let available: boolean;
      try {
        available = Boolean(await this.backend.isAvailable());
      } catch {
        available = false;
      }
      if (!available) {
        throw new PixelSegmentationError('SEGMENTATION_BACKEND_UNAVAILABLE', 'Segmentation backend is not available');
      }
    }

    let rawSegments: readonly RawSegmentationSegment[];
    try {
      rawSegments = await this.backend.segment({
        viewport: ctx.viewport,
        ...(this.labels ? { labels: this.labels } : {}),
        ...(this.maxSegments === undefined ? {} : { maxSegments: this.maxSegments }),
      });
    } catch (err) {
      throw new PixelSegmentationError(
        'SEGMENTATION_FAILED',
        `Segmentation backend failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(rawSegments)) {
      throw new PixelSegmentationError('SEGMENTATION_FAILED', 'Segmentation backend returned a non-array result');
    }

    const requestedKinds = Array.isArray(ctx.requestedKinds) ? ctx.requestedKinds : undefined;
    const usable: Array<{ raw: RawSegmentationSegment; clipped: BoundingBox; score: number; kind: VisualEntityKind }> = [];
    for (const raw of rawSegments) {
      if (!raw || typeof raw !== 'object') continue;
      if (typeof raw.id !== 'string' || raw.id.trim().length === 0 || typeof raw.label !== 'string') continue;
      if (typeof raw.score !== 'number' || !Number.isFinite(raw.score) || raw.score < 0 || raw.score > 1) continue;
      if (raw.score < this.minScore) continue;
      if (!isPositiveBox(raw.box)) continue;
      const clipped = clipToViewport(raw.box, ctx.viewport);
      if (!clipped) continue;
      const kind = segmentationLabelKind(raw.label, this.kindOverrides);
      if (requestedKinds && !requestedKinds.includes(kind)) continue;
      usable.push({ raw, clipped, score: raw.score, kind });
    }

    // Greedy class-agnostic NMS in descending score order. Ties break on the
    // raw id by code point (locale-independent) so output order is stable.
    usable.sort((a, b) => b.score - a.score || compareIds(a.raw.id, b.raw.id));
    const kept: typeof usable = [];
    const seenIds = new Set<string>();
    for (const candidate of usable) {
      // Duplicate backend ids would emit colliding scene candidate ids; keep the highest-scored one.
      if (seenIds.has(candidate.raw.id)) continue;
      const suppressed = kept.some((existing) => intersectionOverUnion(existing.clipped, candidate.clipped) > this.iouThreshold);
      if (suppressed) continue;
      seenIds.add(candidate.raw.id);
      kept.push(candidate);
    }
    // Highest scores survive: `kept` is already ordered by descending score.
    const limited = this.maxSegments === undefined ? kept : kept.slice(0, this.maxSegments);

    const candidates: VisualEntityCandidate[] = limited.map(({ raw, clipped, score, kind }) => {
      const attributes: string[] = [];
      const attrLabel = raw.label.trim().toLowerCase();
      if (attrLabel.length > 0) attributes.push(attrLabel);
      if (typeof raw.maskRef === 'string' && raw.maskRef.length > 0) attributes.push(`mask:${raw.maskRef}`);
      const label = normalizeLabel(raw.label, this.maxLabelLength);
      return {
        id: `seg:${raw.id}`,
        kind,
        ...(label === undefined ? {} : { label }),
        box: clipped,
        attributes,
        nativeRef: raw.id,
        prior: Math.min(1, Math.max(0, score)),
      };
    });

    return { source: this.source, capturedAtMonotonicMs: this.now(), candidates };
  }
}
