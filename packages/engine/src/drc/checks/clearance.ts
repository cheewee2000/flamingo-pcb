/**
 * DRC check: net-to-net copper clearance.
 *
 * Pairwise different-net copper items on the same layer; distance is the
 * polygon-to-polygon minimum boundary distance (polyPolyDistance). Required
 * clearance is max(ruleset floor, either item's net-class clearance). A
 * cheap bbox prefilter (expanded by the required clearance) skips the exact
 * polygon math for pairs that can't possibly violate.
 */
import type { Board, Point } from '../../types.js';
import { BoxGrid, bboxOf, pointInPolygon, polyPolyDistance, polyGroupDistance, segToSegDistance } from '../../geometry.js';
import type { Box, PolyGroup } from '../../geometry.js';
import { DRC_EPSILON } from '../rules.js';
import type { RuleSet } from '../rules.js';
import type { CopperItem, DrcViolation } from '../types.js';
import type { CheckProgress } from '../drc.js';

/**
 * Distance between two copper items, honoring zone holes. When an item carries
 * a decoded `group` (outer+holes), the other item's outline is measured against
 * the solid (outer minus holes) so a track sitting inside a knockout reports
 * its true distance to the hole boundary instead of a false 0.
 */
function itemDistance(a: CopperItem, c: CopperItem): number {
  if (a.group) return polyGroupDistance(c.polygon, a.group);
  if (c.group) return polyGroupDistance(a.polygon, c.group);
  return polyPolyDistance(a.polygon, c.polygon);
}

function netClearance(b: Board, net: string): number {
  if (!net) return 0;
  const n = b.nets.find((x) => x.name === net);
  if (!n) return 0;
  const cls = b.netClasses.find((c) => c.name === n.class);
  return cls ? cls.clearance : 0;
}

function closestPointOnSegment(p: Point, a: Point, b: Point): Point {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-18) return a;
  const t = Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return { x: a.x + t * dx, y: a.y + t * dy };
}

/** Approximate representative point for a violation: midpoint of the closest vertex/edge pair found. */
function closestApproach(a: Point[], b: Point[]): Point {
  let best = Infinity;
  let at = a[0];
  for (const pa of a) {
    for (let j = 0; j < b.length; j++) {
      const cp = closestPointOnSegment(pa, b[j], b[(j + 1) % b.length]);
      const d = Math.hypot(pa.x - cp.x, pa.y - cp.y);
      if (d < best) {
        best = d;
        at = { x: (pa.x + cp.x) / 2, y: (pa.y + cp.y) / 2 };
      }
    }
  }
  for (const pb of b) {
    for (let i = 0; i < a.length; i++) {
      const cp = closestPointOnSegment(pb, a[i], a[(i + 1) % a.length]);
      const d = Math.hypot(pb.x - cp.x, pb.y - cp.y);
      if (d < best) {
        best = d;
        at = { x: (pb.x + cp.x) / 2, y: (pb.y + cp.y) / 2 };
      }
    }
  }
  return at;
}

/** Vertices `itemDistance` has to walk for an item: a zone's every ring. */
function vertexCount(it: CopperItem): number {
  if (!it.group) return it.polygon.length;
  return it.group.outer.length + it.group.holes.reduce((n, h) => n + h.length, 0);
}

export function check(b: Board, rules: RuleSet, items: CopperItem[], progress?: CheckProgress): DrcViolation[] {
  const violations: DrcViolation[] = [];
  const boxes = items.map((it) => bboxOf(it.polygon));
  // Candidate pairs come from a grid over item boxes grown by the largest
  // clearance any pair can require; everything else is provably clear.
  const reach = Math.max(rules.minClearance, ...b.netClasses.map((c) => c.clearance));
  const grid = new BoxGrid(2);
  boxes.forEach((box, i) => grid.insert(i, box));
  const zoneIdx = new Map<number, ZoneIndex>();
  const zoneOf = (i: number): ZoneIndex => {
    let z = zoneIdx.get(i);
    if (!z) zoneIdx.set(i, (z = indexGroup(items[i].group!)));
    return z;
  };

  // First the cheap filters, to find the pairs that need the exact distance.
  const pairs: Array<{ i: number; j: number; required: number }> = [];
  for (let i = 0; i < withBbox.length; i++) {
    for (let j = i + 1; j < withBbox.length; j++) {
      const a = withBbox[i];
      const c = withBbox[j];
      if (a.it.layer !== c.it.layer) continue;
      // Same net is one conductor. Net '' (NC pads, holes) is never "the same
      // net" as another item -- only the same pad (identical ref) is.
      if (a.it.net ? a.it.net === c.it.net : a.it.ref === c.it.ref) continue;
      if (a.it.kind === 'hole' && c.it.kind === 'hole') continue; // hole-to-hole's job

      // Net-class clearance is net-to-net spacing; a bare NPTH drill isn't a
      // net, so copper-to-NPTH is held to the fab floor only.
      const npth = (a.it.kind === 'hole' && !a.it.plated) || (c.it.kind === 'hole' && !c.it.plated);
      const required = npth
        ? rules.minClearance
        : Math.max(rules.minClearance, netClearance(b, a.it.net), netClearance(b, c.it.net));

      if (
        a.bbox.minX - required > c.bbox.maxX ||
        c.bbox.minX - required > a.bbox.maxX ||
        a.bbox.minY - required > c.bbox.maxY ||
        c.bbox.minY - required > a.bbox.maxY
      ) {
        continue; // bbox prefilter: can't possibly be closer than `required`
      }
      pairs.push({ i, j, required });
    }
  }

  // Progress counts work, not pairs: a pair touching a zone costs about the
  // product of the two outlines' vertices, and those pairs take nearly all
  // the time.
  const vertices = progress ? items.map(vertexCount) : [];
  const costOf = (p: { i: number; j: number }): number => 1 + vertices[p.i]! * vertices[p.j]!;
  const total = progress ? pairs.reduce((n, p) => n + costOf(p), 0) : 0;
  let spent = 0;
  let reported = 0;

  for (const { i, j, required } of pairs) {
    const a = withBbox[i];
    const c = withBbox[j];
    if (progress) {
      spent += costOf({ i, j });
      if (spent - reported > total / 1000) {
        reported = spent;
        progress(spent / total);
      }
    }
    const d = itemDistance(a.it, c.it);
    if (d < required - DRC_EPSILON) {
      violations.push({
        rule: 'clearance',
        message:
          `${a.it.kind} ${a.it.ref} (net "${a.it.net}") and ${c.it.kind} ${c.it.ref} ` +
          `(net "${c.it.net}") on ${a.it.layer}: clearance ${d.toFixed(2)}mm is below required ${required.toFixed(2)}mm`,
        at: closestApproach(a.it.polygon, c.it.polygon),
        items: [a.it.ref, c.it.ref],
      });
    }
  }

  return violations;
}
