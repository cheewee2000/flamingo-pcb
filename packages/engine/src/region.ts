/**
 * Flamingo Engine - rectangular regions (mm, y-up), for "reroute this part of
 * the board": which tracks pass through a rectangle, which points lie in it.
 */

import type { Point, Track } from './types.js';
import { tessellateSeg } from './geometry.js';

/** An axis-aligned rectangle given by two opposite corners, in any order. */
export interface Region {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

function norm(r: Region): { minX: number; minY: number; maxX: number; maxY: number } {
  return { minX: Math.min(r.x0, r.x1), minY: Math.min(r.y0, r.y1), maxX: Math.max(r.x0, r.x1), maxY: Math.max(r.y0, r.y1) };
}

export function pointInRegion(p: Point, r: Region): boolean {
  const b = norm(r);
  return p.x >= b.minX && p.x <= b.maxX && p.y >= b.minY && p.y <= b.maxY;
}

/** Does the segment a-b touch the rectangle? (Liang-Barsky clip.) */
function segmentInRegion(a: Point, b: Point, r: Region): boolean {
  const box = norm(r);
  let t0 = 0;
  let t1 = 1;
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const edges: [number, number][] = [
    [-dx, a.x - box.minX],
    [dx, box.maxX - a.x],
    [-dy, a.y - box.minY],
    [dy, box.maxY - a.y],
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) {
      if (t > t1) return false;
      if (t > t0) t0 = t;
    } else {
      if (t < t0) return false;
      if (t < t1) t1 = t;
    }
  }
  return true;
}

/** Does the track's centre line (arcs tessellated) pass through the rectangle? */
export function trackInRegion(t: Track, r: Region): boolean {
  const pts = t.seg.type === 'line' ? [t.seg.start, t.seg.end] : tessellateSeg(t.seg);
  for (let i = 0; i + 1 < pts.length; i++) {
    if (segmentInRegion(pts[i], pts[i + 1], r)) return true;
  }
  return false;
}
