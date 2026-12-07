/**
 * Flamingo Engine - DRC Orchestrator
 * Units: mm
 */

import type { Board } from '../types.js';
import { boardThickness, copperLayersOf, padCopperLayers } from '../layers.js';
import { expandTrack, padOutline, allHoles, holeSlotCenterline, capsulePolygon, groupFillRings, countersinkRadiusOn } from '../geometry.js';
import { RULESETS } from './rules.js';
import type { RuleSet } from './rules.js';
import type { CopperItem, DrcViolation } from './types.js';
import { circlePolygon } from './util.js';

import { check as clearanceCheck } from './checks/clearance.js';
import { check as trackWidthCheck } from './checks/trackWidth.js';
import { check as drillCheck } from './checks/drill.js';
import { check as viaAnnularCheck } from './checks/viaAnnular.js';
import { check as viaDiameterCheck } from './checks/viaDiameter.js';
import { check as copperToEdgeCheck } from './checks/copperToEdge.js';
import { check as keepoutCheck } from './checks/keepout.js';
import { check as holeToHoleCheck } from './checks/holeToHole.js';
import { check as countersinkCheck } from './checks/countersink.js';
import { check as courtyardOverlapCheck } from './checks/courtyardOverlap.js';
import { check as silkOverPadCheck, clipAdvisories as silkClipAdvisories } from './checks/silkOverPad.js';
import { check as unconnectedCheck } from './checks/unconnected.js';
import { check as outlineCheck } from './checks/outline.js';
import { check as bomCommentCheck } from './checks/bomComment.js';

export type { RuleSet } from './rules.js';
export { RULESETS } from './rules.js';
export type { DrcViolation, CopperItem } from './types.js';

export { circlePolygon } from './util.js';
export { groupFillRings } from '../geometry.js';

function netOfPin(b: Board, pinRef: string): string {
  const net = b.nets.find((n) => n.pins.includes(pinRef));
  return net ? net.name : '';
}

/**
 * Build the per-layer copper item list once per DRC run: tracks, vias
 * (replicated across every copper layer), pads (replicated across every
 * copper layer they physically occupy), and zones (fill islands if present,
 * else the raw outline polygon). Checks that need copper geometry consume
 * this instead of recomputing pad outlines / track strokes themselves.
 */
export function buildCopperItems(b: Board): CopperItem[] {
  const items: CopperItem[] = [];
  const cu = copperLayersOf(b);

  for (const t of b.tracks) {
    items.push({ kind: 'track', net: t.net, ref: t.id, polygon: expandTrack(t), layer: t.layer });
  }

  for (const v of b.vias) {
    for (const layer of cu) {
      items.push({ kind: 'via', net: v.net, ref: v.id, polygon: circlePolygon(v.at, v.diameter / 2), layer });
    }
  }

  for (const c of b.components) {
    for (const pad of c.footprint.pads) {
      const layers = padCopperLayers(pad, c.side, cu);
      const polygon = padOutline(c, pad);
      const ref = `${c.refdes}.${pad.number}`;
      const net = netOfPin(b, ref);
      for (const layer of layers) {
        items.push({ kind: 'pad', net, ref, polygon, layer });
      }
    }
  }

  for (const h of allHoles(b)) {
    const { start, end } = holeSlotCenterline(h);
    const r = (h.plated ? h.padDiameter : h.drill) / 2;
    const polygon = capsulePolygon(start, end, r);
    for (const layer of cu) {
      // A countersink removes the board out to its own radius on the layers it cuts.
      const cs = countersinkRadiusOn(h, layer, boardThickness(b));
      if (cs > r) {
        items.push({ kind: 'hole', net: '', ref: h.id, polygon: capsulePolygon(start, end, cs), layer, plated: h.plated, countersink: true });
      } else {
        items.push({ kind: 'hole', net: '', ref: h.id, polygon, layer, plated: h.plated });
      }
    }
  }

  for (const z of b.zones) {
    if (z.fill && z.fill.length > 0) {
      // Winding-encoded fill: decode into outer+holes so hole rings (knockouts
      // around other-net copper) are treated as absence-of-copper, not solid.
      for (const group of groupFillRings(z.fill)) {
        items.push({ kind: 'zone', net: z.net, ref: z.id, polygon: group.outer, layer: z.layer, group });
      }
    } else {
      // Unfilled zone: fall back to the raw outline polygon (no holes).
      items.push({ kind: 'zone', net: z.net, ref: z.id, polygon: z.polygon, layer: z.layer });
    }
  }

  return items;
}

export type CheckFn = (b: Board, rules: RuleSet, items: CopperItem[]) => DrcViolation[];

const CHECKS: CheckFn[] = [
  clearanceCheck,
  trackWidthCheck,
  drillCheck,
  viaAnnularCheck,
  viaDiameterCheck,
  copperToEdgeCheck,
  keepoutCheck,
  holeToHoleCheck,
  countersinkCheck,
  courtyardOverlapCheck,
  silkOverPadCheck,
  unconnectedCheck,
  outlineCheck,
  bomCommentCheck,
];

/**
 * Findings worth a look that never gate an export: silk text that reaches the
 * clearance band around a pad without touching the pad.
 */
export function runDrcAdvisories(b: Board): DrcViolation[] {
  return silkClipAdvisories(b, RULESETS[b.rules], buildCopperItems(b));
}

/** Run every DRC check against `b` and concatenate their violations. */
export function runDRC(b: Board): DrcViolation[] {
  const rules = RULESETS[b.rules];
  const items = buildCopperItems(b);
  const violations: DrcViolation[] = [];
  for (const check of CHECKS) {
    violations.push(...check(b, rules, items));
  }
  return violations;
}
