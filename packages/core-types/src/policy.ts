import type { Rect, Region, TimestampMs, WriteDepth } from './primitives.js';
import type { TextSurface } from './surface.js';

export type ExcludeCategory =
  | 'code_block'
  | 'ide_editor'
  | 'terminal'
  | 'editable_input'
  | 'password_field'
  | 'math_formula';

export const HARD_PROTECTED_EXCLUDES: readonly ExcludeCategory[] = [
  'password_field',
  'editable_input',
] as const;

export const DEFAULT_POLICY_EXCLUDES: readonly ExcludeCategory[] = [
  'code_block',
  'ide_editor',
  'terminal',
  'editable_input',
  'password_field',
  'math_formula',
] as const;

export type PolicyScope =
  | 'all_text_surfaces'
  | { app: string }
  | { surfaceKind: TextSurface['kind'] }
  | { region: Region };

export type ExecutionTier = 'local_fast_path' | 'byok_slow_path';

export type Policy = {
  id: string;
  from: string;
  scope: PolicyScope;
  transform: string;
  exclude: ExcludeCategory[];
  fallbackChain: WriteDepth[];
  executionTier: ExecutionTier;
  since: TimestampMs;
  until: 'revoked' | TimestampMs;
  active: boolean;
};

export type DirtyTileBatch = {
  hwnd: number;
  ts: TimestampMs;
  dirtyRects: Rect[];
  tileSizePx: number;
};
