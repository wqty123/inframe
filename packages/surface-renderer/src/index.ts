import type { Rect, StreamEvent } from '@inframe/core-types';

export type RGB = { r: number; g: number; b: number };
export type PlacementSide = 'right' | 'bottom' | 'left' | 'top';

export type PlacementResult = {
  rect: Rect;
  side: PlacementSide;
  overlapRatio: number;
};

export type InheritedTheme = {
  mode: 'light' | 'dark';
  backgroundCss: string;
  foregroundCss: string;
  borderCss: string;
};

function intersectionArea(a: Rect, b: Rect): number {
  const x1 = Math.max(a.x, b.x);
  const y1 = Math.max(a.y, b.y);
  const x2 = Math.min(a.x + a.width, b.x + b.width);
  const y2 = Math.min(a.y + a.height, b.y + b.height);
  if (x2 <= x1 || y2 <= y1) return 0;
  return (x2 - x1) * (y2 - y1);
}

/**
 * Places a transparent Frame in the lowest-occupancy blank space around the anchor
 * following the priority order: right -> bottom -> left -> top.
 */
export function placeInBlankSpace(
  anchor: Rect,
  frameSize: { width: number; height: number },
  viewport: { width: number; height: number },
  occupiedRects: Rect[] = [],
  margin = 12,
): PlacementResult {
  const candidates: Array<{ side: PlacementSide; rect: Rect }> = [
    {
      side: 'right',
      rect: { x: anchor.x + anchor.width + margin, y: anchor.y, width: frameSize.width, height: frameSize.height },
    },
    {
      side: 'bottom',
      rect: { x: anchor.x, y: anchor.y + anchor.height + margin, width: frameSize.width, height: frameSize.height },
    },
    {
      side: 'left',
      rect: { x: anchor.x - frameSize.width - margin, y: anchor.y, width: frameSize.width, height: frameSize.height },
    },
    {
      side: 'top',
      rect: { x: anchor.x, y: anchor.y - frameSize.height - margin, width: frameSize.width, height: frameSize.height },
    },
  ];

  const allObstacles = [anchor, ...occupiedRects];
  const frameArea = Math.max(1, frameSize.width * frameSize.height);

  let best: PlacementResult | null = null;
  for (const cand of candidates) {
    const clamped: Rect = {
      x: Math.max(margin, Math.min(cand.rect.x, viewport.width - frameSize.width - margin)),
      y: Math.max(margin, Math.min(cand.rect.y, viewport.height - frameSize.height - margin)),
      width: frameSize.width,
      height: frameSize.height,
    };

    const overlapArea = allObstacles.reduce((acc, obs) => acc + intersectionArea(clamped, obs), 0);
    const overlapRatio = Math.min(1, overlapArea / frameArea);

    if (best === null || overlapRatio < best.overlapRatio) {
      best = { rect: clamped, side: cand.side, overlapRatio };
      if (overlapRatio === 0) break;
    }
  }

  return best!;
}

/**
 * Computes WCAG-compliant translucent foreground/background tokens from sampled surrounding color.
 */
export function inheritSurfaceTheme(sampledBg: RGB): InheritedTheme {
  const toLinear = (c: number) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const luminance = 0.2126 * toLinear(sampledBg.r) + 0.7152 * toLinear(sampledBg.g) + 0.0722 * toLinear(sampledBg.b);
  const isLight = luminance > 0.42;

  return isLight
    ? {
        mode: 'light',
        backgroundCss: `rgba(${sampledBg.r}, ${sampledBg.g}, ${sampledBg.b}, 0.86)`,
        foregroundCss: '#111827',
        borderCss: 'rgba(17, 24, 39, 0.14)',
      }
    : {
        mode: 'dark',
        backgroundCss: `rgba(${sampledBg.r}, ${sampledBg.g}, ${sampledBg.b}, 0.86)`,
        foregroundCss: '#F9FAFB',
        borderCss: 'rgba(249, 250, 251, 0.18)',
      };
}

export type FrameState = {
  id: string;
  status: 'streaming' | 'ready' | 'fading' | 'closed';
  placement: PlacementResult;
  theme: InheritedTheme;
  text: string;
  html?: string;
  svg?: string;
  hostToken: string;
};

export class FrameController {
  private frames = new Map<string, FrameState>();

  open(id: string, placement: PlacementResult, theme: InheritedTheme, hostToken: string): FrameState {
    const state: FrameState = {
      id,
      status: 'streaming',
      placement,
      theme,
      text: '',
      hostToken,
    };
    this.frames.set(id, state);
    return state;
  }

  applyStreamEvent(id: string, event: StreamEvent): FrameState | null {
    const frame = this.frames.get(id);
    if (!frame || frame.status === 'closed') return null;

    if (event.type === 'text') frame.text += event.delta;
    else if (event.type === 'html') frame.html = event.html;
    else if (event.type === 'svg') frame.svg = event.svg;
    else if (event.type === 'done') frame.status = 'ready';
    return frame;
  }

  fadeOut(id: string): void {
    const frame = this.frames.get(id);
    if (frame) frame.status = 'fading';
  }

  close(id: string): void {
    const frame = this.frames.get(id);
    if (frame) {
      frame.status = 'closed';
      this.frames.delete(id);
    }
  }

  closeAll(): void {
    this.frames.clear();
  }

  get(id: string): FrameState | undefined {
    return this.frames.get(id);
  }
}
