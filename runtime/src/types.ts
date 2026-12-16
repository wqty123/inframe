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

export interface VisualSample {
  readonly rect: Rect;
  readonly marginPx: number;
  readonly backgroundRgb: readonly [number, number, number];
  readonly marginRgb: readonly [number, number, number];
  readonly contrast: number;
  readonly marginWhitespaceRatio: number;
}

export interface ObserveResult {
  readonly ts: TimestampMs;
  readonly focus: FocusFrame;
  readonly intent?: string;
  readonly activeOverlays: readonly PaintOp[];
  readonly recentSignalsCount: number;
  readonly spatialObjects?: readonly unknown[];
  readonly visualSamples?: readonly VisualSample[];
}

export interface OverlayStyle {
  readonly backgroundRgb?: readonly [number, number, number];
  readonly textRgb?: readonly [number, number, number];
  readonly accentRgb?: readonly [number, number, number];
}

export interface AnchoredRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

/** Host-window surface binding for spatial overlays. Rect units are client pixels by default, or 0..1 normalized client ratios. */
export interface PaintAnchor {
  readonly hwnd: number;
  readonly rect: AnchoredRect;
  readonly coordinateSpace?: 'clientPixels' | 'clientNormalized';
  readonly scrollXRatio?: number;
  readonly scrollYRatio?: number;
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
      readonly anchor?: PaintAnchor;
      readonly style?: OverlayStyle;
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
