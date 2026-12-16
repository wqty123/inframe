import type {
  MultimodalTargetResolution,
  OsAssetKind,
  OsAssetRollbackRecord
} from '@inframe/core-types';

export interface ResolveVisualTargetToolInput {
  readonly utterance: string;
  readonly includePartMask?: boolean;
  readonly resolveUnderlyingAsset?: boolean;
}

export interface ResolveVisualTargetToolOutput {
  readonly resolution: MultimodalTargetResolution;
  readonly underlyingAssetPath?: string;
  readonly partMaskRef?: string;
}

export interface ApplyOsAssetToolInput {
  readonly assetKind: OsAssetKind;
  readonly newAssetPathOrState: string;
  readonly previewFirst?: boolean;
  readonly reason: string;
}

export interface ApplyOsAssetToolOutput {
  readonly applied: boolean;
  readonly rollbackRecord?: OsAssetRollbackRecord;
  readonly requiresUserConfirmation?: boolean;
}

export const VISUAL_AND_ASSET_MCP_TOOL_SPECS = [
  {
    name: 'inframe_resolve_visual_target',
    description:
      'Resolves the user target on screen by fusing pointer hover, eye-tracking gaze (~200ms Eye-Voice Span), and spatial referring language ("从左往右第三个"), optionally extracting a part-level segmentation mask and underlying OS asset path (e.g. desktop wallpaper).',
    readOnly: true
  },
  {
    name: 'inframe_os_asset_apply',
    description:
      'Applies a non-destructive OS-level visual asset change (such as setting an edited desktop wallpaper or relocating a desktop icon) while recording the exact previous state in Recall Ledger for zero-loss rollback.',
    readOnly: false
  }
] as const;
