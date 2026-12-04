/**
 * DRC check: silkscreen TEXT that would be clipped by a pad.
 *
 * All silk is clipped back from exposed pads and holes by `RuleSet.silkToPad`
 * at fab output and in every renderer (silkclip.ts), so silk can never reach
 * the copper. Outlines, lines and artwork losing a sliver to that clip is
 * harmless and not reported. Text is: a label with letters erased by a pad is
 * unreadable, so a text box that touches a pad is a violation (`check`). Text
 * that only reaches the clearance band around a pad loses a sliver of one
 * edge; that is a non-gating advisory (`clipAdvisories`).
 *
 * Approximations (documented, not exact stroke geometry):
 *  - line/arc silk items are approximated by a rectangle stroking the
 *    start->end chord at the item's width (arcs are NOT tessellated along
 *    their curve — only their endpoints are used).
 *  - circle silk items are approximated by a filled disk of radius +
 *    width/2 (conservative: may over-flag a hollow ring's center, never
 *    under-flags).
 *  - text (both footprint SilkItem 'text' and board-level SilkText) is
 *    approximated by its bounding rect: w = 0.6 * height * text.length,
 *    h = height, centered at `at` and rotated by `rotation`.
 *  - each component's auto-generated refdes label is checked at the shared
 *    placement from labels.ts (componentLabelRect), the same box the
 *    renderers and Gerber legend use.
 */
import type { Board, ComponentInst, Point, SilkItem, SilkLine, SilkText } from '../../types.js';
import { add, componentTransformPoints, pointInPolygon, polyIntersects, rotate } from '../../geometry.js';
import { componentLabelHidden, componentLabelRect, componentSilkHidden } from '../../labels.js';
import { allSilkFills, allSilkLines, allSilkTexts, fillShapes } from '../../silkgroup.js';
import { circlePolygon } from '../util.js';
import { bufferPolygon } from '../../zonefill.js';
import type { RuleSet } from '../rules.js';
import type { CopperItem, DrcViolation } from '../types.js';

interface SilkShape {
  poly: Point[];
  /** Only text is reported; everything else is clipped silently. */
  text?: boolean;
  /** Holes in `poly` (group artwork): a pad entirely inside one is clear of the ink. */
  holes?: Point[][];
  side: 'top' | 'bottom';
  ref: string;
}

function lineStrokeRect(start: Point, end: Point, halfWidth: number): Point[] {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const len = Math.hypot(dx, dy) || 1e-9;
  const nx = (-dy / len) * halfWidth;
  const ny = (dx / len) * halfWidth;
  return [
    { x: start.x + nx, y: start.y + ny },
    { x: end.x + nx, y: end.y + ny },
    { x: end.x - nx, y: end.y - ny },
    { x: start.x - nx, y: start.y - ny },
  ];
}

function textRectLocal(at: Point, rotationDeg: number, text: string, height: number): Point[] {
  const w = 0.6 * height * text.length;
  const h = height;
  const corners: Point[] = [
    { x: -w / 2, y: -h / 2 },
    { x: w / 2, y: -h / 2 },
    { x: w / 2, y: h / 2 },
    { x: -w / 2, y: h / 2 },
  ];
  return corners.map((p) => add(rotate(p, rotationDeg), at));
}

function footprintSilkShapes(b: Board, c: ComponentInst): SilkShape[] {
  const side = c.side;
  const shapes: SilkShape[] = [];
  if (!componentSilkHidden(c)) {
    for (const item of c.footprint.silk) {
      shapes.push(...footprintSilkItemShape(c, item, side));
    }
  }
  // Auto-generated refdes label: its world-space box comes from the shared
  // board-aware placement helper (labels.ts), so DRC checks the label exactly
  // where the renderers and the Gerber legend draw it.
  if (!componentLabelHidden(c)) shapes.push({ poly: componentLabelRect(b, c), side, ref: c.refdes, text: true });
  return shapes;
}

function footprintSilkItemShape(c: ComponentInst, item: SilkItem, side: 'top' | 'bottom'): SilkShape[] {
  switch (item.kind) {
    case 'line':
    case 'arc': {
      const [s, e] = componentTransformPoints(c, [item.start, item.end]);
      return [{ poly: lineStrokeRect(s, e, item.width / 2), side, ref: c.refdes }];
    }
    case 'circle': {
      const [center] = componentTransformPoints(c, [item.center]);
      return [{ poly: circlePolygon(center, item.radius + item.width / 2), side, ref: c.refdes }];
    }
    case 'text': {
      const localRect = textRectLocal(item.at, item.rotation, item.text, item.height);
      return [{ poly: componentTransformPoints(c, localRect), side, ref: c.refdes, text: true }];
    }
  }
}

function boardSilkTextShape(st: SilkText): SilkShape {
  const poly = textRectLocal(st.at, st.rotation, st.text, st.height);
  return { poly, side: st.layer === 'F.Silk' ? 'top' : 'bottom', ref: st.id, text: true };
}

function boardSilkLineShape(line: SilkLine): SilkShape {
  const poly = lineStrokeRect(line.start, line.end, line.width / 2);
  return { poly, side: line.layer === 'F.Silk' ? 'top' : 'bottom', ref: line.id };
}

function buildSilkShapes(b: Board): SilkShape[] {
  const shapes: SilkShape[] = [];
  for (const c of b.components) shapes.push(...footprintSilkShapes(b, c));
  for (const st of allSilkTexts(b)) shapes.push(boardSilkTextShape(st));
  for (const line of allSilkLines(b)) shapes.push(boardSilkLineShape(line));
  // Group fills: each solid region with its holes (even-odd nesting).
  for (const f of allSilkFills(b)) {
    for (const shape of fillShapes(f.rings)) {
      shapes.push({
        poly: shape.outer,
        holes: shape.holes,
        side: f.layer === 'F.Silk' ? 'top' : 'bottom',
        ref: f.id.split('#')[0]!,
      });
    }
  }
  return shapes;
}

/** True when `poly` lies wholly inside one of `holes` (all vertices in, no edge crossing). */
function insideAHole(poly: Point[], holes: Point[][] | undefined): boolean {
  for (const h of holes ?? []) {
    if (poly.every((p) => pointInPolygon(p, h)) && !edgesCross(poly, h)) return true;
  }
  return false;
}

function edgesCross(a: Point[], b: Point[]): boolean {
  const cross = (p: Point, q: Point, r: Point): number => (q.x - p.x) * (r.y - p.y) - (q.y - p.y) * (r.x - p.x);
  for (let i = 0; i < a.length; i++) {
    const p1 = a[i]!;
    const p2 = a[(i + 1) % a.length]!;
    for (let j = 0; j < b.length; j++) {
      const q1 = b[j]!;
      const q2 = b[(j + 1) % b.length]!;
      const d1 = cross(q1, q2, p1);
      const d2 = cross(q1, q2, p2);
      const d3 = cross(p1, p2, q1);
      const d4 = cross(p1, p2, q2);
      if (d1 * d2 < 0 && d3 * d4 < 0) return true;
    }
  }
  return false;
}

/** `poly` grown outward by `d` mm (round joins); the outer ring of the buffer. */
function growPoly(poly: Point[], d: number): Point[] {
  if (d <= 0) return poly;
  const mp = bufferPolygon(poly, d);
  if (!mp.length) return poly;
  return mp[0]![0]!.map(([x, y]): Point => ({ x, y }));
}

function centroid(poly: Point[]): Point {
  let x = 0;
  let y = 0;
  for (const p of poly) {
    x += p.x;
    y += p.y;
  }
  return { x: x / poly.length, y: y / poly.length };
}

/** Rule name of the non-gating findings {@link clipAdvisories} returns. */
export const SILK_NEAR_PAD_RULE = 'silk-near-pad';

interface TextPadHit {
  shape: SilkShape;
  pad: CopperItem;
}

/** Every (text box, same-side pad) pair that intersects, with pads grown by `grow` mm. */
function textPadHits(b: Board, items: CopperItem[], grow: number): TextPadHit[] {
  const shapes = buildSilkShapes(b).filter((sh) => sh.text);
  const padItems = items
    .filter((i) => i.kind === 'pad' && (i.layer === 'F.Cu' || i.layer === 'B.Cu'))
    .map((i) => (grow > 0 ? { ...i, polygon: growPoly(i.polygon, grow) } : i));
  const hits: TextPadHit[] = [];
  for (const shape of shapes) {
    for (const pad of padItems) {
      const padSide: 'top' | 'bottom' = pad.layer === 'F.Cu' ? 'top' : 'bottom';
      if (padSide !== shape.side) continue;
      if (polyIntersects(shape.poly, pad.polygon) && !insideAHole(pad.polygon, shape.holes)) hits.push({ shape, pad });
    }
  }
  return hits;
}

/** Gating: text whose box touches the pad itself. */
export function check(b: Board, _rules: RuleSet, items: CopperItem[]): DrcViolation[] {
  return textPadHits(b, items, 0).map(({ shape, pad }) => ({
    rule: 'silk-over-pad',
    message: `Silkscreen text (${shape.ref}) overlaps pad ${pad.ref} (net "${pad.net}") on ${pad.layer} and would be clipped`,
    at: centroid(pad.polygon),
    items: [shape.ref, pad.ref],
  }));
}

/**
 * Non-gating: text that stays off the pad but reaches into the `silkToPad`
 * band around it, where the fab output erases silk. The text loses at most
 * that band's width from one edge (a square grow is close enough), so it is
 * worth a look and not worth refusing an export over.
 */
export function clipAdvisories(b: Board, rules: RuleSet, items: CopperItem[]): DrcViolation[] {
  const grow = rules.silkToPad ?? 0;
  if (grow <= 0) return [];
  const key = (h: TextPadHit): string => `${h.shape.ref}\u0000${h.shape.side}\u0000${h.pad.ref}`;
  const onPad = new Set(textPadHits(b, items, 0).map(key));
  return textPadHits(b, items, grow)
    .filter((h) => !onPad.has(key(h)))
    .map(({ shape, pad }) => ({
      rule: SILK_NEAR_PAD_RULE,
      message: `Silkscreen text (${shape.ref}) is within ${grow} mm of pad ${pad.ref} (net "${pad.net}") on ${pad.layer}; its edge is trimmed there`,
      at: centroid(pad.polygon),
      items: [shape.ref, pad.ref],
    }));
}
