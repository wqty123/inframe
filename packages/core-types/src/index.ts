export type Rect = { x: number; y: number; width: number; height: number };
export type Region = Rect & { screenId?: string };
export type Ref = string;
export type WriteDepth = 1 | 2 | 3 | 4;

// --- Attention System (First-Class Continuous Input) ---
export type AttentionEvent =
  | { t: 'pointer'; x: number; y: number; ts: number }
  | { t: 'hover'; target: Ref; enterTs: number; leaveTs: number; dwellMs: number }
  | { t: 'gaze'; x: number; y: number; dwellMs: number; conf: number; ts: number }
  | { t: 'scroll'; target: Ref; delta: number; ts: number }
  | { t: 'regress'; target: Ref; count: number; ts: number }
  | { t: 'focus'; windowId: string; elementRef: Ref; ts: number };

export type HeatmapCell = { x: number; y: number; intensity: number };

export type AttentionState = {
  now: Region;
  dwell: Record<Ref, number>;
  gaze: Array<{ region: Region; ms: number }>;
  heat: HeatmapCell[];
  history: AttentionEvent[];
  confidence: number;
};

export type AttentionDecision = {
  target?: { ref: Ref; prob: number };
  intent?: { kind: 'ask' | 'explain' | 'rewrite' | 'act' | 'ignore'; prob: number };
  timing?: { interrupt: boolean; prob: number };
  contextWeight?: Record<Ref, number>;
};

// --- Trigger Predicates ---
export type Predicate =
  | { t: 'key'; chord: string }
  | { t: 'pointer'; button: 'right' | 'middle' | 'side1' | 'side2' }
  | { t: 'hoverDwell'; ms: number; region?: Region }
  | { t: 'gazeDwell'; ms: number; region?: Region }
  | { t: 'and'; of: Predicate[] }
  | { t: 'or'; of: Predicate[] }
  | { t: 'not'; of: Predicate };

export type Trigger = {
  id: string;
  when: Predicate;
  action: 'open_frame' | 'open_policy_prompt' | 'recall_recent';
};

// --- 3-Tier Hybrid Anchor ---
export type AnchorHandle =
  | { kind: 'dom-node'; surfaceId: string; selector: string; generation: number }
  | { kind: 'a11y-element'; hwnd: number; runtimeId: number[] }
  | { kind: 'visual-patch'; hwnd: number; lastRect: Rect; patchGpuHandle: number; confidence: number };

// --- TextSurface & Safety Fence ---
export type SurfaceErrorCode =
  | 'TEXT_SURFACE_UNSUPPORTED'
  | 'DEPTH_UNSUPPORTED'
  | 'PROCESS_HOOK_BLOCKED_SAFETY'
  | 'ANCHOR_LOST';

export type WriteResult =
  | { ok: true; applied: boolean; depthUsed: WriteDepth }
  | { ok: false; code: SurfaceErrorCode; message: string };

export interface TextSurface {
  id: string;
  kind: 'dom' | 'a11y' | 'ocr' | 'dwrite_hook' | 'engine_hook' | 'pdf';
  maxDepth: WriteDepth;
  capabilities: string[];
  locate(ref: Ref): Rect | null;
  read(ref: Ref): Promise<{ text: string; lang?: string }>;
  write(ref: Ref, text: string, opts: { depth: WriteDepth; fitBox: boolean }): Promise<WriteResult>;
}

// --- Policy & Execution Tiers ---
export type ExcludeCategory =
  | 'code_block'
  | 'ide_editor'
  | 'terminal'
  | 'editable_input'
  | 'password_field'
  | 'math_formula';

export type Policy = {
  id: string;
  from: string;
  scope: 'all_text_surfaces' | { app: string } | { surfaceKind: TextSurface['kind'] } | { region: Region };
  transform: string;
  exclude: ExcludeCategory[];
  fallbackChain: WriteDepth[];
  executionTier: 'local_fast_path' | 'byok_slow_path';
  since: number;
  until: 'revoked' | number;
  active: boolean;
};

// --- BYOK Agent Bridge ---
export type ContextBundle = {
  anchor: { handle: AnchorHandle; rect: Rect; fingerprint: string };
  text: string;
  weightedBlocks: Array<{ ref: Ref; text: string; weight: number }>;
  app: { name: string; windowId: string };
  page?: { url: string; title: string };
  attention: Pick<AttentionState, 'now' | 'confidence'>;
  screenshotRef?: string;
};

export type StreamEvent =
  | { type: 'text'; delta: string }
  | { type: 'html'; html: string }
  | { type: 'svg'; svg: string }
  | { type: 'action'; name: string; args: Record<string, unknown> }
  | { type: 'done' };

export interface AgentAdapter {
  id: string;
  name: string;
  capabilities: { text: boolean; vision: boolean; act: boolean; stream: boolean };
  invoke(ctx: ContextBundle, intent: string, onEvent: (e: StreamEvent) => void): Promise<void>;
}
