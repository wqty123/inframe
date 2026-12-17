export type TimestampMs = number;

export interface Point {
  readonly x: number;
  readonly y: number;
}

export interface Rect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ScreenSize {
  readonly width: number;
  readonly height: number;
}

export type PermissionMode = 'read_only' | 'confirm_writes' | 'full_access';

export type ProtectedTargetKind = 'password_field' | 'secure_input';

export const HARD_PROTECTED_TARGETS: ReadonlySet<string> = new Set<ProtectedTargetKind>([
  'password_field',
  'secure_input',
]);

export type AttentionSignal =
  | { readonly kind: 'pointer'; readonly x: number; readonly y: number; readonly ts: TimestampMs }
  | { readonly kind: 'gaze'; readonly x: number; readonly y: number; readonly confidence: number; readonly sigmaPx: number; readonly dwellMs: number; readonly ts: TimestampMs }
  | { readonly kind: 'hotkey'; readonly key: string; readonly pressed: boolean; readonly ts: TimestampMs }
  | { readonly kind: 'utterance'; readonly phrase: string; readonly spokenTs: TimestampMs };

export interface ExternalGazeSample {
  readonly tsMs: TimestampMs;
  readonly xNorm: number;
  readonly yNorm: number;
  readonly confidence: number;
  readonly sourceSigmaPx?: number;
}

export interface Fixation {
  readonly cx: number;
  readonly cy: number;
  readonly startTs: TimestampMs;
  readonly endTs: TimestampMs;
  readonly durationMs: number;
  readonly confidence: number;
}

export interface DeicticRef {
  readonly phrase: string;
  readonly spokenTs: TimestampMs;
  readonly targetPoint: Point;
  readonly fixation?: Fixation;
}

export interface SceneCandidate {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly box: Rect;
  readonly text?: string;
  readonly prior?: number;
}

export interface FocusFrame {
  readonly ts: TimestampMs;
  readonly pointer: Point | null;
  readonly gaze: { readonly x: number; readonly y: number; readonly confidence: number; readonly sigmaPx: number; readonly dwellMs: number } | null;
  readonly resolvedCandidate: SceneCandidate | null;
  readonly deicticRefs: readonly DeicticRef[];
}

export interface ObserveRequest {
  readonly intent?: string;
  readonly spokenTs?: TimestampMs;
  readonly candidates?: readonly SceneCandidate[];
  readonly includeRecentMs?: number;
}

/** Local, zero-API context warmed while gaze dwelled on a 512x512 ROI. */
export interface PrewarmedObserveContext {
  readonly roi: Rect;
  readonly warmedAt: TimestampMs;
  readonly uia: readonly string[];
  readonly ocr: readonly string[];
  readonly background: readonly [number, number, number];
}

export interface ObserveResult {
  readonly ts: TimestampMs;
  readonly focus: FocusFrame;
  readonly intent?: string;
  /** Present when a local prewarm provider resolved the intent's deictic ROI. */
  readonly prewarmed?: PrewarmedObserveContext;
  readonly activeOverlays: readonly PaintOp[];
  readonly recentSignalsCount: number;
}

/**
 * P3 surface anchor: binds a paint op to an OS window/document surface instead
 * of the whole desktop. The daemon re-clips it on foreground / Z-order /
 * minimize / move events, so annotations never float over unrelated windows.
 */
export interface WindowAnchor {
  readonly hwnd: number;
  readonly space: 'client_px' | 'client_norm';
  /** Rect in client pixels, or normalized 0..1 relative to the client area. */
  readonly rect: Rect;
  /** Document scroll hint: UIA ScrollPattern percent or a local visual anchor. */
  readonly scroll?: {
    readonly uiaScrollPercent?: number;
    readonly docAnchor?: readonly [number, number];
  };
}

/** P3 paper-adaptive rendering hint (see `derivePaperTheme` in surface.ts). */
export interface PaperAdaptiveHint {
  readonly adaptive: true;
  /** Background sampled by `inframe.observe` (RGB 0..255). */
  readonly background: readonly [number, number, number];
  readonly margins: { readonly left: number; readonly right: number; readonly top: number; readonly bottom: number };
  /** Optional explicit plate color (e.g. local recolor of one spatial object). */
  readonly fill?: readonly [number, number, number];
  readonly textColor?: readonly [number, number, number];
}

export type PaintOp =
  | {
      readonly op: 'upsert';
      readonly id: string;
      readonly rect: Rect;
      readonly kind: 'text' | 'callout' | 'outline' | 'image_patch';
      readonly content: string;
      readonly zIndex?: number;
      readonly ttlMs?: number;
      readonly createdAt?: TimestampMs;
      readonly anchor?: WindowAnchor;
      readonly style?: PaperAdaptiveHint;
    }
  | {
      readonly op: 'remove';
      readonly id: string;
    }
  | {
      readonly op: 'clear_all';
    };

export interface ActionOp {
  readonly id: string;
  readonly kind: string;
  readonly summary: string;
  readonly targetKind?: string;
  readonly irreversible?: boolean;
  readonly payload?: Readonly<Record<string, unknown>>;
}

export interface ReversibleAction {
  readonly op: ActionOp;
  prepare(): Promise<void> | void;
  preview?(): Promise<void> | void;
  commit(): Promise<void> | void;
  rollback(): Promise<void> | void;
}

/**
 * Resolves a serializable {@linkcode ActionOp} descriptor received over a wire protocol (e.g. MCP
 * `inframe.act`) into a concrete {@linkcode ReversibleAction} with prepare/preview/commit/rollback.
 * Hosts register resolvers per action `kind`; when no resolver is configured, write primitives fail closed.
 */
export type ActionResolver = (op: ActionOp) => ReversibleAction | Promise<ReversibleAction>;

export interface ConfirmWriteContext {
  readonly op: ActionOp;
  readonly reason: string;
}

export type ConfirmWriteHandler = (ctx: ConfirmWriteContext) => Promise<boolean> | boolean;

export interface RecallEntry {
  readonly id: number;
  readonly ts: TimestampMs;
  readonly kind: string;
  readonly text: string;
  readonly region?: Rect;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface RecallQuery {
  readonly text?: string;
  readonly kind?: string;
  readonly sinceTs?: TimestampMs;
  readonly untilTs?: TimestampMs;
  readonly limit?: number;
}
