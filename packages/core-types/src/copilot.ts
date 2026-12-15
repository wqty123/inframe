import type { Rect, RGBA, TimestampMs } from './primitives.js';

export type InputModality = 'voice' | 'text' | 'mixed';

export type CursorSpeedProfile = 'watchable' | 'normal' | 'fastest';

export type ActionRiskClass = 'routine' | 'reversible' | 'irreversible';

export type LiveCopilotState =
  | 'idle'
  | 'listening'
  | 'speculating'
  | 'acting'
  | 'paused_for_review'
  | 'human_override';

export type ActuationAction =
  | { kind: 'move'; x: number; y: number; risk: ActionRiskClass }
  | { kind: 'click'; x: number; y: number; button?: 'left' | 'right' | 'middle'; risk: ActionRiskClass; label?: string }
  | { kind: 'double_click'; x: number; y: number; risk: ActionRiskClass; label?: string }
  | { kind: 'type'; text: string; risk: ActionRiskClass; label?: string }
  | { kind: 'hotkey'; chord: string; risk: ActionRiskClass; label?: string }
  | { kind: 'scroll'; x: number; y: number; deltaY: number; risk: ActionRiskClass }
  | { kind: 'drag'; fromX: number; fromY: number; toX: number; toY: number; risk: ActionRiskClass; label?: string };

export type VisualAnnotation =
  | { id: string; kind: 'circle'; cx: number; cy: number; radius: number; stroke: RGBA; label?: string }
  | { id: string; kind: 'arrow'; fromX: number; fromY: number; toX: number; toY: number; stroke: RGBA; label?: string }
  | { id: string; kind: 'highlight_box'; rect: Rect; stroke: RGBA; fill?: RGBA; label?: string }
  | { id: string; kind: 'caption'; x: number; y: number; text: string; bg: RGBA; fg: RGBA };

export interface ActuationPort {
  setCursorSpeed(profile: CursorSpeedProfile): void;
  execute(action: ActuationAction): Promise<void>;
  abortInFlight(): void;
}

export type CopilotAuditEvent = {
  ts: TimestampMs;
  state: LiveCopilotState;
  detail: string;
};
