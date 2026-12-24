export type McpPermissionMode = 'read_only' | 'confirm_writes' | 'full_access';

export const MCP_PERMISSION_MODES: readonly McpPermissionMode[] = [
  'read_only',
  'confirm_writes',
  'full_access',
];

export interface InframeMcpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly readOnly: boolean;
}

export const CORE_MCP_TOOL_SPECS: readonly InframeMcpToolSpec[] = [
  { name: 'inframe_get_attention_context', description: 'Read current attention weights, gaze/hover focus, and active window context.', readOnly: true },
  { name: 'inframe_render_overlay', description: 'Render or update a zero-reflow Layer 1 SVG/HTML frame anchored to a screen region.', readOnly: false },
  { name: 'inframe_apply_text_policy', description: 'Apply or revoke a scoped language/rewrite policy with safety exclude defaults.', readOnly: false },
  { name: 'inframe_recall_ledger', description: 'Query spatial or temporal Recall Ledger history for prior overlays and edits.', readOnly: true },
  { name: 'inframe_resolve_visual_target', description: 'Fuse pointer, gaze, and spatial language to lock onto a visual entity or sub-part.', readOnly: true },
  { name: 'inframe_os_asset_apply', description: 'Apply reversible OS asset updates (e.g. desktop wallpaper, desktop icon move) with Ledger rollback.', readOnly: false }
];

export function isToolAllowedUnderMode(tool: InframeMcpToolSpec, mode: McpPermissionMode): boolean {
  if (tool.readOnly) return true;
  return mode !== 'read_only';
}

/**
 * True when a non-read-only tool must pass the host confirmation gate before
 * executing. Only `confirm_writes` requires it; `read_only` blocks writes
 * outright and `full_access` runs them without confirmation.
 */
export function requiresWriteConfirmation(tool: InframeMcpToolSpec, mode: McpPermissionMode): boolean {
  return mode === 'confirm_writes' && !tool.readOnly;
}

/**
 * Parses a permission mode from CLI/env input. Empty input fails safe to
 * `read_only`; an unknown value is an explicit error rather than a silent
 * downgrade/upgrade.
 */
export function parsePermissionMode(raw: string | undefined): McpPermissionMode {
  if (raw === undefined || raw.trim() === '') return 'read_only';
  const normalized = raw.trim().toLowerCase();
  if ((MCP_PERMISSION_MODES as readonly string[]).includes(normalized)) {
    return normalized as McpPermissionMode;
  }
  throw new Error(
    `INVALID_PERMISSION_MODE: ${raw} (expected one of ${MCP_PERMISSION_MODES.join(', ')})`,
  );
}
