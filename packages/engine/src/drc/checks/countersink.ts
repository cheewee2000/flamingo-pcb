/**
 * DRC check: countersunk mounting holes. A countersink cuts a cone into one
 * face of the board, so (a) a component on that face whose courtyard reaches
 * into the countersink circle collides with the cut (or the screw head in it),
 * and (b) the cone must be one that can be cut: round hole, wider than the
 * drill, ending inside the board. Copper in the cut is the
 * clearance check's job: buildCopperItems grows the hole item to the
 * countersink on the layers it reaches.
 */
import type { Board } from '../../types.js';
import { componentTransformPoints, countersinkError, polyIntersects } from '../../geometry.js';
import { boardThickness } from '../../layers.js';
import type { DrcViolation } from '../types.js';
import { circlePolygon } from '../util.js';

export function check(b: Board): DrcViolation[] {
  const violations: DrcViolation[] = [];
  for (const h of b.holes) {
    const cs = h.countersink;
    if (!cs) continue;

    // Ops refuse these, so this only fires on a hand-edited or imported file.
    const bad = countersinkError(h, boardThickness(b));
    if (bad) violations.push({ rule: 'countersink', message: `Hole ${h.id}: ${bad}`, at: h.at, items: [h.id] });

    const circle = circlePolygon(h.at, cs.diameter / 2);
    for (const c of b.components) {
      if (c.side !== cs.side) continue;
      if (c.footprint.courtyard.some((p) => p.length > 0 && polyIntersects(componentTransformPoints(c, p), circle))) {
        violations.push({
          rule: 'courtyard-overlap',
          message: `Courtyard of ${c.refdes} (${c.side}) overlaps the ${cs.diameter}mm countersink of hole ${h.id}`,
          at: h.at,
          items: [c.refdes, h.id],
        });
      }
    }
  }
  return violations;
}
