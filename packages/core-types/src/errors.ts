export type SurfaceErrorCode =
  | 'TEXT_SURFACE_UNSUPPORTED'
  | 'DEPTH_UNSUPPORTED'
  | 'PROCESS_HOOK_BLOCKED_SAFETY'
  | 'PROCESS_NOT_WHITELISTED'
  | 'ANCHOR_LOST';

export type PolicyErrorCode =
  | 'POLICY_CONFLICT'
  | 'POLICY_COMPILE_FAILED'
  | 'POLICY_EXCLUDE_PROTECTED';

export type RuntimeErrorCode =
  | 'CAPABILITY_DENIED'
  | 'LEASE_EXPIRED'
  | 'PLUGIN_MANIFEST_INVALID'
  | 'PLUGIN_STOPPING'
  | 'AGENT_ADAPTER_NOT_FOUND'
  | 'AGENT_UPSTREAM_ERROR'
  | 'IPC_DISCONNECTED'
  | 'IPC_TIMEOUT';

export type InframeErrorCode = SurfaceErrorCode | PolicyErrorCode | RuntimeErrorCode;

export type InframeError = {
  code: InframeErrorCode;
  message: string;
  recoverable: boolean;
  details?: Record<string, unknown>;
};

export type Result<T, E = InframeError> =
  | { ok: true; value: T }
  | { ok: false; error: E };
