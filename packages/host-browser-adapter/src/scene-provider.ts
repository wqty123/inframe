/**
 * `BrowserDomSceneProvider` — exposes the browser/DSH DOM snapshot as a
 * `SceneGraphSnapshot` (`source: 'dom_a11y'`) so the multimodal deictic
 * resolver (`MultimodalDeicticResolver`) can fuse pointer, gaze and spatial
 * language against real DOM entities.
 */
import type {
  ISceneGraphProvider,
  SceneGraphSnapshot,
  SceneProviderSource,
  SceneQueryContext,
  VisualEntityCandidate,
  VisualEntityKind,
} from '@inframe/core-types';
import type { DomBlockNode, DomSnapshot } from './index.js';

export type BrowserDomSceneProviderOptions = {
  /** Returns the latest snapshot, or `null` when no document is attached (e.g. during navigation). */
  readonly getSnapshot: () => DomSnapshot | null;
  readonly id?: string;
  /** Restrict the provider to these `SceneQueryContext.appId` values. Default: any app. */
  readonly appIds?: readonly string[];
  /** Higher priority providers win scene-chain merges. Default 80 (DOM beats OCR/WGC). */
  readonly priority?: number;
  /** Injectable monotonic clock (ms) for `capturedAtMonotonicMs`. Default `Date.now`. */
  readonly now?: () => number;
  /** Labels longer than this are truncated (whitespace collapsed). Default 120. */
  readonly maxLabelLength?: number;
};

const CONTROL_TAGS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'A', 'OPTION', 'LABEL', 'SUMMARY']);
const MEDIA_TAGS = new Set(['IMG', 'SVG', 'CANVAS', 'VIDEO', 'PICTURE', 'FIGURE']);

/** Maps an HTML tag name to the coarse `VisualEntityKind` used for deictic ranking. */
export function domBlockKind(block: Pick<DomBlockNode, 'tagName'>): VisualEntityKind {
  const tag = block.tagName.toUpperCase();
  if (CONTROL_TAGS.has(tag)) return 'ui_control';
  if (MEDIA_TAGS.has(tag)) return 'image_region';
  return 'text_block';
}

function intersects(a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  return x2 > x1 && y2 > y1;
}

function containsPoint(rect: { x: number; y: number; width: number; height: number }, point: { x: number; y: number }): boolean {
  return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

function normalizeLabel(text: string, maxLen: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  return collapsed.length > maxLen ? `${collapsed.slice(0, Math.max(0, maxLen - 1))}…` : collapsed;
}

export class BrowserDomSceneProvider implements ISceneGraphProvider {
  readonly id: string;
  readonly source: SceneProviderSource = 'dom_a11y';
  readonly priority: number;

  private readonly getSnapshot: () => DomSnapshot | null;
  private readonly appIds?: readonly string[];
  private readonly now: () => number;
  private readonly maxLabelLength: number;

  constructor(options: BrowserDomSceneProviderOptions) {
    this.getSnapshot = options.getSnapshot;
    this.id = options.id ?? 'browser-dom-a11y';
    if (options.appIds) this.appIds = [...options.appIds];
    this.priority = options.priority ?? 80;
    this.now = options.now ?? (() => Date.now());
    this.maxLabelLength = options.maxLabelLength ?? 120;
  }

  supports(ctx: SceneQueryContext): boolean {
    const snapshot = this.getSnapshot();
    if (!snapshot) return false;
    if (ctx.viewport.width <= 0 || ctx.viewport.height <= 0) return false;
    if (this.appIds && !this.appIds.includes(ctx.appId)) return false;
    if (ctx.windowHandle !== undefined && ctx.windowHandle !== snapshot.surfaceId) return false;
    return true;
  }

  async extractCandidates(ctx: SceneQueryContext): Promise<SceneGraphSnapshot> {
    const snapshot = this.getSnapshot();
    if (!snapshot) throw new Error('DOM_SNAPSHOT_UNAVAILABLE: no document snapshot is attached');
    if (!this.supports(ctx)) throw new Error(`DOM_SCENE_UNSUPPORTED: provider ${this.id} cannot serve app "${ctx.appId}"`);

    const requested = ctx.requestedKinds ? new Set<VisualEntityKind>(ctx.requestedKinds) : null;
    const candidates: VisualEntityCandidate[] = [];

    for (const block of snapshot.blocks) {
      if (!intersects(block.rect, ctx.viewport)) continue;
      const kind = domBlockKind(block);
      if (requested && !requested.has(kind)) continue;

      const attributes = [block.tagName.toLowerCase()];
      if (block.isEditable) attributes.push('editable');
      if (block.isCode) attributes.push('code');
      if (block.isPassword) attributes.push('password');

      candidates.push({
        id: block.ref,
        kind,
        label: normalizeLabel(block.text, this.maxLabelLength),
        box: { x: block.rect.x, y: block.rect.y, width: block.rect.width, height: block.rect.height },
        attributes,
        nativeRef: block.selector,
        prior: ctx.focusPoint && containsPoint(block.rect, ctx.focusPoint) ? 1 : 0.8,
      });
    }

    return {
      source: this.source,
      capturedAtMonotonicMs: this.now(),
      candidates,
    };
  }
}
