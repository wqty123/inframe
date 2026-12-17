/**
 * P3 stateful spatial object graph (issue #35 §4).
 *
 * Gives every observed chart/icon/paragraph a stable `object_id` across frames
 * and across conversation turns, keeps its box/text/style/topology, and lets
 * `inframe.paint`/`inframe.act` mutate one object locally (layout → rename →
 * recolor) without a full-screen redraw or target drift.
 */
import type { Rect, SceneCandidate } from './types.js';

export interface SpatialStyle {
  readonly fill?: string;
  readonly stroke?: string;
  readonly textColor?: string;
}

export interface SpatialObject {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly text: string;
  readonly box: Rect;
  readonly style: SpatialStyle;
  readonly groupId?: string;
}

export type SpatialReference =
  | { readonly kind: 'id'; readonly id: string }
  | { readonly kind: 'point'; readonly x: number; readonly y: number }
  | { readonly kind: 'kind'; readonly value: string }
  | { readonly kind: 'label'; readonly value: string }
  | {
      readonly kind: 'selector';
      readonly selector: 'center' | 'leftmost' | 'rightmost' | 'topmost' | 'bottommost' | 'largest';
      readonly matchKind?: string;
    };

export interface SpatialNeighbor {
  readonly id: string;
  readonly direction: 'left' | 'right' | 'above' | 'below';
  readonly distance: number;
}

export interface SpatialTopology {
  readonly center: { readonly x: number; readonly y: number };
  readonly neighbors: readonly SpatialNeighbor[];
  readonly groupId?: string;
}

const centerOf = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 });

export function iou(a: Rect, b: Rect): number {
  const ix = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const iy = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const inter = ix * iy;
  const union = a.width * a.height + b.width * b.height - inter;
  return union > 0 ? inter / union : 0;
}

export class SpatialObjectGraph {
  private readonly objects = new Map<string, SpatialObject>();
  private readonly aliases = new Map<string, string>();
  private nextId = 1;

  /** Reconciles fresh UIA/SAM observations into stable ids (IoU >= 0.5 keeps an id). */
  ingest(candidates: readonly SceneCandidate[]): { readonly added: string[]; readonly updated: string[] } {
    const added: string[] = [];
    const updated: string[] = [];
    const claimed = new Set<string>();
    for (const c of candidates) {
      const aliasId = this.aliases.get(c.id);
      const existing = aliasId
        ? this.objects.get(aliasId)
        : [...this.objects.values()].find((o) =>
            !claimed.has(o.id) && o.kind === c.kind &&
            (iou(o.box, c.box) >= 0.5 || (o.text === c.text && o.label === c.label)),
          );
      if (existing) {
        claimed.add(existing.id);
        this.aliases.set(c.id, existing.id);
        this.objects.set(existing.id, {
          ...existing,
          label: c.label || existing.label,
          text: c.text ?? existing.text,
          box: c.box,
        });
        updated.push(existing.id);
      } else {
        const id = `obj-${this.nextId++}`;
        this.aliases.set(c.id, id);
        this.objects.set(id, {
          id,
          kind: c.kind,
          label: c.label,
          text: c.text ?? c.label,
          box: c.box,
          style: {},
        });
        claimed.add(id);
        added.push(id);
      }
    }
    return { added, updated };
  }

  snapshot(): readonly SpatialObject[] {
    return [...this.objects.values()];
  }

  get(id: string): SpatialObject | undefined {
    return this.objects.get(id);
  }

  /** Resolves id / point / kind / label / spatial selectors to objects. */
  resolve(ref: SpatialReference): readonly SpatialObject[] {
    const all = this.snapshot();
    switch (ref.kind) {
      case 'id': {
        const obj = this.objects.get(ref.id);
        return obj ? [obj] : [];
      }
      case 'point':
        return all.filter((o) =>
          ref.x >= o.box.x && ref.x <= o.box.x + o.box.width &&
          ref.y >= o.box.y && ref.y <= o.box.y + o.box.height,
        );
      case 'kind':
        return all.filter((o) => o.kind === ref.value);
      case 'label':
        return all.filter((o) => o.label === ref.value || o.text === ref.value);
      case 'selector': {
        const pool = ref.matchKind ? all.filter((o) => o.kind === ref.matchKind) : all;
        if (pool.length === 0) return [];
        const byX = [...pool].sort((a, b) => centerOf(a.box).x - centerOf(b.box).x);
        const byY = [...pool].sort((a, b) => centerOf(a.box).y - centerOf(b.box).y);
        switch (ref.selector) {
          case 'leftmost': return [byX[0]!];
          case 'rightmost': return [byX[byX.length - 1]!];
          case 'topmost': return [byY[0]!];
          case 'bottommost': return [byY[byY.length - 1]!];
          case 'largest': return [[...pool].sort((a, b) => b.box.width * b.box.height - a.box.width * a.box.height)[0]!];
          case 'center': return [byX[Math.floor(byX.length / 2)]!];
        }
      }
    }
  }

  topology(id: string): SpatialTopology | null {
    const obj = this.objects.get(id);
    if (!obj) return null;
    const center = centerOf(obj.box);
    const neighbors = this.snapshot()
      .filter((o) => o.id !== id)
      .map((o) => {
        const c = centerOf(o.box);
        const dx = c.x - center.x;
        const dy = c.y - center.y;
        return {
          id: o.id,
          direction: (Math.abs(dx) >= Math.abs(dy) ? (dx >= 0 ? 'right' : 'left') : (dy >= 0 ? 'below' : 'above')) as SpatialNeighbor['direction'],
          distance: Math.round(Math.hypot(dx, dy)),
        };
      })
      .sort((a, b) => a.distance - b.distance);
    return { center, neighbors, ...(obj.groupId ? { groupId: obj.groupId } : {}) };
  }

  rename(id: string, text: string): SpatialObject {
    const obj = this.require(id);
    const next = { ...obj, text };
    this.objects.set(id, next);
    return next;
  }

  recolor(id: string, fill: string): SpatialObject {
    const obj = this.require(id);
    const next = { ...obj, style: { ...obj.style, fill } };
    this.objects.set(id, next);
    return next;
  }

  setGroup(ids: readonly string[], groupId: string): void {
    for (const id of ids) {
      const obj = this.require(id);
      this.objects.set(id, { ...obj, groupId });
    }
  }

  /** Re-lays out objects in the given bounds, preserving their stable ids. */
  arrange(ids: readonly string[], pattern: 'row' | 'grid' | 'heart', bounds: Rect): readonly SpatialObject[] {
    const items = ids.map((id) => this.require(id));
    const placed: SpatialObject[] = [];
    if (pattern === 'row') {
      const gap = 12;
      const total = items.reduce((s, o) => s + o.box.width, 0) + gap * Math.max(0, items.length - 1);
      let x = bounds.x + Math.max(0, (bounds.width - total) / 2);
      for (const o of items) {
        const next = { ...o, box: { ...o.box, x: Math.round(x), y: Math.round(bounds.y + (bounds.height - o.box.height) / 2) } };
        this.objects.set(o.id, next);
        placed.push(next);
        x += o.box.width + gap;
      }
    } else if (pattern === 'grid') {
      const cols = Math.max(1, Math.ceil(Math.sqrt(items.length)));
      const cw = bounds.width / cols;
      const rows = Math.ceil(items.length / cols);
      const ch = bounds.height / Math.max(1, rows);
      items.forEach((o, i) => {
        const col = i % cols;
        const row = Math.floor(i / cols);
        const next = {
          ...o,
          box: {
            ...o.box,
            x: Math.round(bounds.x + col * cw + (cw - o.box.width) / 2),
            y: Math.round(bounds.y + row * ch + (ch - o.box.height) / 2),
          },
        };
        this.objects.set(o.id, next);
        placed.push(next);
      });
    } else {
      const cx = bounds.x + bounds.width / 2;
      const cy = bounds.y + bounds.height / 2;
      const sx = Math.max(1, bounds.width / 34);
      const sy = Math.max(1, bounds.height / 30);
      const count = items.length;
      items.forEach((o, i) => {
        // Evenly sample the heart curve from the bottom tip: for three charts
        // this gives tip + symmetric left/right lobes with distinct coordinates
        // (the old `i/(n-1)*2π` sampling placed the first and last on the same
        // point and overlapped two objects).
        let px: number;
        let py: number;
        if (count === 1) {
          px = cx;
          py = cy;
        } else {
          const t = Math.PI + (i / count) * 2 * Math.PI;
          px = cx + sx * 16 * Math.sin(t) ** 3;
          py = cy - sy * (13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t));
        }
        const next = {
          ...o,
          box: { ...o.box, x: Math.round(px - o.box.width / 2), y: Math.round(py - o.box.height / 2) },
        };
        this.objects.set(o.id, next);
        placed.push(next);
      });
    }
    return placed;
  }

  forget(ids: readonly string[]): number {
    let count = 0;
    for (const id of ids) {
      if (this.objects.delete(id)) count++;
      for (const [alias, mapped] of this.aliases) if (mapped === id) this.aliases.delete(alias);
    }
    return count;
  }

  private require(id: string): SpatialObject {
    const obj = this.objects.get(id);
    if (!obj) throw new Error(`SPATIAL_OBJECT_NOT_FOUND: ${id}`);
    return obj;
  }
}
