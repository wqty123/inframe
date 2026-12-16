import type { RGBA, Rect, Ref, WriteDepth } from './primitives.js';
import type { SurfaceErrorCode } from './errors.js';

export type FontSpec = {
  family: string;
  sizePx: number;
  weight?: number;
  color?: RGBA;
};

export type WriteResult =
  | { ok: true; applied: boolean; depthUsed: WriteDepth }
  | { ok: false; code: SurfaceErrorCode; message: string };

export interface TextSurface {
  id: string;
  kind: 'dom' | 'a11y' | 'ocr' | 'dwrite_hook' | 'engine_hook' | 'pdf';
  maxDepth: WriteDepth;
  capabilities: string[];
  locate(ref: Ref): Rect | null;
  read(ref: Ref): Promise<{ text: string; lang?: string; font?: FontSpec; bgColor?: RGBA }>;
  write(ref: Ref, text: string, opts: { depth: WriteDepth; fitBox: boolean }): Promise<WriteResult>;
}
