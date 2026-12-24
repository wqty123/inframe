import type {
  BoundingBox,
  ISceneGraphProvider,
  SceneGraphSnapshot,
  SceneQueryContext,
  VisualEntityCandidate,
  VisualEntityKind,
} from '@inframe/core-types';

/** A single UI Automation element snapshot (already in screen pixel coordinates). */
export interface WinUiaElement {
  /** Stable native reference for the element (UIA RuntimeId). */
  readonly runtimeId: string;
  readonly name?: string;
  readonly controlType: string;
  readonly boundingBox: BoundingBox;
  readonly isPassword?: boolean;
  readonly isEditable?: boolean;
  readonly isEnabled?: boolean;
  readonly automationId?: string;
}

export interface WinUiaTreePort {
  /** Snapshot the UIA tree for `ctx.windowHandle`; throws when the window is gone or UIA is unavailable. */
  capture(ctx: SceneQueryContext): Promise<readonly WinUiaElement[]>;
}

export type WinUiaSceneErrorCode = 'UIA_SCENE_UNSUPPORTED' | 'UIA_TREE_UNAVAILABLE';

export class WinUiaSceneError extends Error {
  readonly code: WinUiaSceneErrorCode;

  constructor(code: WinUiaSceneErrorCode, message: string) {
    super(message);
    this.name = 'WinUiaSceneError';
    this.code = code;
  }
}

export interface WinUiaSceneProviderOptions {
  readonly tree: WinUiaTreePort;
  readonly id?: string;
  readonly priority?: number;
  readonly appIds?: readonly string[];
  readonly now?: () => number;
  readonly maxLabelLength?: number;
}

const UIA_CONTROL_TYPES: ReadonlySet<string> = new Set([
  'button',
  'splitbutton',
  'edit',
  'combobox',
  'checkbox',
  'radiobutton',
  'slider',
  'spinner',
  'hyperlink',
  'menuitem',
  'tabitem',
  'treeitem',
  'listitem',
  'scrollbar',
  'thumb',
  'calendar',
  'datagrid',
]);
const UIA_TEXT_TYPES: ReadonlySet<string> = new Set(['text', 'document', 'paragraph', 'header', 'footer']);
const UIA_IMAGE_TYPES: ReadonlySet<string> = new Set(['image']);

/** Map a UIA `ControlType` name to a `VisualEntityKind`. */
export function uiaControlTypeKind(controlType: string): VisualEntityKind {
  if (typeof controlType !== 'string') return 'unknown';
  const normalized = controlType.trim().toLowerCase();
  if (UIA_CONTROL_TYPES.has(normalized)) return 'ui_control';
  if (UIA_TEXT_TYPES.has(normalized)) return 'text_block';
  if (UIA_IMAGE_TYPES.has(normalized)) return 'image_region';
  return 'unknown';
}

function isPositiveBox(box: BoundingBox | undefined | null): boolean {
  if (!box || typeof box !== 'object') return false;
  return (
    Number.isFinite(box.x) &&
    Number.isFinite(box.y) &&
    Number.isFinite(box.width) &&
    Number.isFinite(box.height) &&
    box.width > 0 &&
    box.height > 0
  );
}

function intersects(a: BoundingBox, b: BoundingBox): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
}

function normalizeLabel(text: string | undefined, maxLen: number): string | undefined {
  if (!text) return undefined;
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length === 0) return undefined;
  return collapsed.length > maxLen ? `${collapsed.slice(0, Math.max(0, maxLen - 1))}…` : collapsed;
}

function containsPoint(box: BoundingBox, point: { readonly x: number; readonly y: number }): boolean {
  return point.x >= box.x && point.x <= box.x + box.width && point.y >= box.y && point.y <= box.y + box.height;
}

/**
 * Windows UI Automation scene provider (`ISceneGraphProvider`, source `win_uia`).
 * Windows that expose no UIA tree, or apps outside `appIds`, are rejected explicitly
 * so the scene chain can fall through to pixel segmentation.
 */
export class WinUiaSceneProvider implements ISceneGraphProvider {
  readonly id: string;
  readonly source = 'win_uia' as const;
  readonly priority: number;

  private readonly tree: WinUiaTreePort;
  private readonly appIds: readonly string[] | undefined;
  private readonly now: () => number;
  private readonly maxLabelLength: number;

  constructor(options: WinUiaSceneProviderOptions) {
    this.tree = options.tree;
    this.id = options.id ?? 'win-uia';
    this.priority = options.priority ?? 90;
    this.appIds = options.appIds ? [...options.appIds] : undefined;
    this.now = options.now ?? (() => Date.now());
    this.maxLabelLength =
      Number.isInteger(options.maxLabelLength) && (options.maxLabelLength as number) > 0 ? (options.maxLabelLength as number) : 120;
  }

  supports(ctx: SceneQueryContext): boolean {
    if (!ctx || typeof ctx !== 'object') return false;
    if (typeof ctx.windowHandle !== 'string' || ctx.windowHandle.length === 0) return false;
    if (!isPositiveBox(ctx.viewport)) return false;
    if (this.appIds && !this.appIds.includes(ctx.appId)) return false;
    return true;
  }

  async extractCandidates(ctx: SceneQueryContext): Promise<SceneGraphSnapshot> {
    if (!this.supports(ctx)) {
      throw new WinUiaSceneError('UIA_SCENE_UNSUPPORTED', `UIA scene provider cannot serve app "${ctx?.appId ?? 'unknown'}" window "${ctx?.windowHandle ?? ''}"`);
    }
    let elements: readonly WinUiaElement[];
    try {
      elements = await this.tree.capture(ctx);
    } catch (err) {
      throw new WinUiaSceneError(
        'UIA_TREE_UNAVAILABLE',
        `UIA tree capture failed for window ${ctx.windowHandle}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!Array.isArray(elements)) {
      throw new WinUiaSceneError('UIA_TREE_UNAVAILABLE', 'UIA tree port returned a non-array snapshot');
    }

    const requestedKinds = Array.isArray(ctx.requestedKinds) ? ctx.requestedKinds : undefined;
    const seenIds = new Set<string>();
    const focusPoint =
      ctx.focusPoint &&
      Number.isFinite(ctx.focusPoint.x) &&
      Number.isFinite(ctx.focusPoint.y)
        ? ctx.focusPoint
        : undefined;
    const candidates: VisualEntityCandidate[] = [];
    for (const element of elements) {
      if (!element || typeof element !== 'object') continue;
      if (typeof element.runtimeId !== 'string' || element.runtimeId.trim().length === 0) continue;
      // Duplicate RuntimeIds would produce ambiguous scene candidates; keep the first.
      if (seenIds.has(element.runtimeId)) continue;
      if (!isPositiveBox(element.boundingBox)) continue;
      if (!intersects(element.boundingBox, ctx.viewport)) continue;
      const controlTypeRaw = typeof element.controlType === 'string' ? element.controlType : '';
      const kind = uiaControlTypeKind(controlTypeRaw);
      if (requestedKinds && !requestedKinds.includes(kind)) continue;

      const attributes: string[] = [];
      const controlType = controlTypeRaw.trim().toLowerCase();
      if (controlType) attributes.push(controlType);
      // Fail-closed protection markers: policy layers rely on these attributes
      // to classify the candidate under HARD_PROTECTED_EXCLUDES.
      if (element.isEditable) attributes.push('editable');
      if (element.isPassword) attributes.push('password');
      if (element.isEnabled === false) attributes.push('disabled');
      if (typeof element.automationId === 'string' && element.automationId.length > 0) {
        attributes.push(`automation:${element.automationId}`);
      }

      const label = normalizeLabel(typeof element.name === 'string' ? element.name : undefined, this.maxLabelLength);
      seenIds.add(element.runtimeId);
      candidates.push({
        id: element.runtimeId,
        kind,
        ...(label === undefined ? {} : { label }),
        box: { ...element.boundingBox },
        attributes,
        nativeRef: element.runtimeId,
        prior: focusPoint && containsPoint(element.boundingBox, focusPoint) ? 1 : 0.8,
      });
    }

    return { source: this.source, capturedAtMonotonicMs: this.now(), candidates };
  }
}
