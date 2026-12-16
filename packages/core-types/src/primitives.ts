export type TimestampMs = number;
export type Ref = string;
export type WriteDepth = 1 | 2 | 3 | 4;

export type Rect = {
  x: number;
  y: number;
  width: number;
  height: number;
};

export type Region = Rect & {
  screenId?: string;
};

export type RGB = {
  r: number;
  g: number;
  b: number;
};

export type RGBA = RGB & {
  a: number;
};

export type CapabilityId =
  | 'surface.overlay.transparent'
  | 'input.hotkey.non_conflicting'
  | 'storage.local.sqlite'
  | 'agent.bridge.stream'
  | 'capture.wgc.gpu_texture'
  | 'attention.hover_dwell'
  | 'attention.gaze_stream'
  | 'surface.text.dom_write'
  | 'surface.text.process_hook_whitelist';
