import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { newBoard } from '../src/index.js';
import type {
  Board,
  ComponentInst,
  Footprint,
  Keepout,
  Pad,
  PathSeg,
  Point,
  SilkItem,
  Zone,
} from '../src/index.js';
import { runDRC, runDrcAdvisories, RULESETS, parseBoard, fillAllZones, padOutline, silkClearanceRegions, groupFillRings, pointInPolygon } from '../src/index.js';

// ---------------------------------------------------------------------------
// Fixture helpers
// ---------------------------------------------------------------------------

function smdPad(number: string, side: 'top' | 'bottom', at: Point, size = { w: 1, h: 1 }): Pad {
  return { number, shape: 'rect', at, rotation: 0, size, layer: side };
}

function throughPad(number: string, at: Point, drillDiameter = 0.3, padDiameter = 0.8): Pad {
  return {
    number,
    shape: 'circle',
    at,
    rotation: 0,
    size: { w: padDiameter, h: padDiameter },
    drill: { diameter: drillDiameter, plated: true },
    layer: 'through',
  };
}

function makeFootprint(pads: Pad[], overrides: Partial<Footprint> = {}): Footprint {
  return { name: 'fp', lcsc: 'C0', pads, silk: [], courtyard: [], ...overrides };
}

function makeComponent(
  refdes: string,
  at: Point,
  pads: Pad[],
  overrides: Partial<ComponentInst> & { footprintOverrides?: Partial<Footprint> } = {},
): ComponentInst {
  const { footprintOverrides, ...rest } = overrides;
  return {
    refdes,
    lcsc: 'C1',
    footprint: makeFootprint(pads, footprintOverrides),
    at,
    rotation: 0,
    side: 'top',
    fields: {},
    ...rest,
  };
}

function rectOutline(w: number, h: number): PathSeg[] {
  return [
    { type: 'line', start: { x: 0, y: 0 }, end: { x: w, y: 0 } },
    { type: 'line', start: { x: w, y: 0 }, end: { x: w, y: h } },
    { type: 'line', start: { x: w, y: h }, end: { x: 0, y: h } },
    { type: 'line', start: { x: 0, y: h }, end: { x: 0, y: 0 } },
  ];
}

function rectPoly(minX: number, minY: number, w: number, h: number): Point[] {
  return [
    { x: minX, y: minY },
    { x: minX + w, y: minY },
    { x: minX + w, y: minY + h },
    { x: minX, y: minY + h },
  ];
}

function base(): Board {
  return newBoard('t', 2); // rules: 'jlcpcb-2l'
}

function violationsOf(b: Board, rule: string) {
  return runDRC(b).filter((v) => v.rule === rule);
}

// ---------------------------------------------------------------------------
// RULESETS
// ---------------------------------------------------------------------------

describe('RULESETS', () => {
  it('jlcpcb-2l values match the spec', () => {
    expect(RULESETS['jlcpcb-2l']).toEqual({
      id: 'jlcpcb-2l',
      minTrackWidth: 0.127,
      minClearance: 0.127,
      minDrill: 0.3,
      minViaDiameter: 0.5,
      minAnnular: 0.13,
      copperToEdge: 0.3,
      holeToHole: 0.5,
      minSilkWidth: 0.15,
      silkToPad: 0.15,
    });
  });

  it('jlcpcb-4l and jlcpcb-6l values match the spec (tighter track/clearance/drill/via)', () => {
    for (const id of ['jlcpcb-4l', 'jlcpcb-6l'] as const) {
      expect(RULESETS[id]).toEqual({
        id,
        minTrackWidth: 0.09,
        minClearance: 0.09,
        minDrill: 0.2,
        minViaDiameter: 0.45,
        minAnnular: 0.13,
        copperToEdge: 0.3,
        holeToHole: 0.5,
        minSilkWidth: 0.15,
        silkToPad: 0.15,
      });
    }
  });
});

// ---------------------------------------------------------------------------
// Per-check violating fixtures
// ---------------------------------------------------------------------------

describe('runDRC', () => {
  it('clearance: different-net pads 0.05mm apart (< required 0.2mm net-class clearance) violate', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.components.push(makeComponent('R2', { x: 1.05, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.nets.push({ name: 'N1', class: 'default', pins: ['R1.1'] });
    b.nets.push({ name: 'N2', class: 'default', pins: ['R2.1'] });

    const violations = violationsOf(b, 'clearance');
    expect(violations.length).toBeGreaterThan(0);
    expect(violations[0].items).toEqual(expect.arrayContaining(['R1.1', 'R2.1']));
    expect(violations[0].message).toMatch(/clearance/);
  });

  it('track-width: track narrower than ruleset minimum violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.05, // < 0.127 minimum
      net: 'N1',
      seg: { type: 'line', start: { x: 0, y: 0 }, end: { x: 5, y: 0 } },
    });

    const violations = violationsOf(b, 'track-width');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['T1']);
  });

  it('drill: via drill below ruleset minimum violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.1, diameter: 0.5, net: 'N1' });

    const violations = violationsOf(b, 'drill');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['V1']);
  });

  it('drill: through-hole pad drill below ruleset minimum violates', () => {
    const b = base();
    b.components.push(makeComponent('J1', { x: 0, y: 0 }, [throughPad('1', { x: 0, y: 0 }, 0.1)]));

    const violations = violationsOf(b, 'drill');
    expect(violations.some((v) => v.items.includes('J1.1'))).toBe(true);
  });

  it('drill: mounting hole drill below ruleset minimum violates', () => {
    const b = base();
    b.holes.push({ id: 'H1', at: { x: 5, y: 5 }, drill: 0.1, padDiameter: 2, plated: true });

    const violations = violationsOf(b, 'drill');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['H1']);
  });

  it('via-annular: annular ring below ruleset minimum violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // annular = (0.5 - 0.3)/2 = 0.1 < 0.13 minimum; drill/diameter each individually pass their own floors.
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.5, net: 'N1' });

    const violations = violationsOf(b, 'via-annular');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['V1']);
  });

  it('via-diameter: via diameter below ruleset minimum violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.1, diameter: 0.4, net: 'N1' });

    const violations = violationsOf(b, 'via-diameter');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['V1']);
  });

  it('copper-to-edge: track 0.1mm from board edge (< 0.3mm minimum) violates', () => {
    const b = base();
    b.outline = rectOutline(10, 10);
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // Track from x=0.2 to x=2 at y=5, width 0.2 (half-width 0.1): the rounded
    // start cap's leftmost point sits at x = 0.2 - 0.1 = 0.1, i.e. 0.1mm from
    // the outline's left edge (x=0).
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.2,
      net: 'N1',
      seg: { type: 'line', start: { x: 0.2, y: 5 }, end: { x: 2, y: 5 } },
    });

    const violations = violationsOf(b, 'copper-to-edge');
    expect(violations.some((v) => v.items.includes('T1'))).toBe(true);
  });

  it('keepout: via center inside a via-keepout polygon violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    const keepout: Keepout = {
      id: 'K1',
      layers: 'all',
      polygon: rectPoly(0, 0, 2, 2),
      keepout: { copper: false, via: true },
    };
    b.keepouts.push(keepout);
    b.vias.push({ id: 'V1', at: { x: 1, y: 1 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    const violations = violationsOf(b, 'keepout');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(expect.arrayContaining(['V1', 'K1']));
  });

  it('keepout: copper item intersecting a copper-keepout polygon violates', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.keepouts.push({
      id: 'K1',
      layers: ['F.Cu'],
      polygon: rectPoly(0, 0, 4, 4),
      keepout: { copper: true, via: false },
    });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.3,
      net: 'N1',
      seg: { type: 'line', start: { x: 1, y: 2 }, end: { x: 3, y: 2 } },
    });

    const violations = violationsOf(b, 'keepout');
    expect(violations.some((v) => v.items.includes('T1'))).toBe(true);
  });

  it('keepout: copper item intersecting a pour-only keepout does NOT violate', () => {
    const geom = (): Keepout['polygon'] => rectPoly(0, 0, 4, 4);
    // Same geometry, two modes: pour-only flags nothing; copper flags the track.
    const build = (mode: Keepout['keepout']) => {
      const b = base();
      b.nets.push({ name: 'N1', class: 'default', pins: [] });
      b.keepouts.push({ id: 'K1', layers: ['F.Cu'], polygon: geom(), keepout: mode });
      b.tracks.push({
        id: 'T1',
        layer: 'F.Cu',
        width: 0.3,
        net: 'N1',
        seg: { type: 'line', start: { x: 1, y: 2 }, end: { x: 3, y: 2 } },
      });
      return violationsOf(b, 'keepout');
    };
    expect(build({ copper: false, via: false, pour: true }).some((v) => v.items.includes('T1'))).toBe(false);
    expect(build({ copper: true, via: false }).some((v) => v.items.includes('T1'))).toBe(true);
  });

  it('hole-to-hole: two same-net vias closer than ruleset minimum spacing violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.6, net: 'N1' });
    b.vias.push({ id: 'V2', at: { x: 0, y: 0.4 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    const violations = violationsOf(b, 'hole-to-hole');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(expect.arrayContaining(['V1', 'V2']));
  });

  it('courtyard-overlap: same-side components with overlapping courtyards violate', () => {
    const b = base();
    const courtyard = [[{ x: -1, y: -1 }, { x: 1, y: -1 }, { x: 1, y: 1 }, { x: -1, y: 1 }]];
    b.components.push(
      makeComponent('R1', { x: 0, y: 0 }, [], { footprintOverrides: { courtyard } }),
    );
    b.components.push(
      makeComponent('R2', { x: 1, y: 0 }, [], { footprintOverrides: { courtyard } }),
    );

    const violations = violationsOf(b, 'courtyard-overlap');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(expect.arrayContaining(['R1', 'R2']));
  });

  it('courtyard-overlap: components with empty courtyard are skipped (no violation even when pads coincide)', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.components.push(makeComponent('R2', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));

    expect(violationsOf(b, 'courtyard-overlap')).toHaveLength(0);
  });

  it('silk-over-pad: strokes and artwork over a pad are clipped at output, not reported', () => {
    const square = (h: number): Point[] => [
      { x: -h, y: -h },
      { x: h, y: -h },
      { x: h, y: h },
      { x: -h, y: h },
    ];
    const silk: SilkItem[] = [{ kind: 'line', start: { x: -1, y: 0 }, end: { x: 1, y: 0 }, width: 0.2 }];
    const b = base();
    b.components.push(
      makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })], { footprintOverrides: { silk } }),
    );
    b.silkLines.push({ id: 'SL1', layer: 'F.Silk', start: { x: -2, y: 0 }, end: { x: 2, y: 0 }, width: 0.15 });
    b.silkGroups = [
      { id: 'G1', name: 'logo', layer: 'F.Silk', at: { x: 0, y: 0 }, rotation: 0, scale: 1, fills: [[square(3)]], lines: [], texts: [] },
    ];
    expect(violationsOf(b, 'silk-over-pad').filter((v) => v.items.includes('SL1') || v.items.includes('G1'))).toHaveLength(0);
  });

  it('silkClearanceRegions: one region per exposed pad on that side plus every hole, grown by the clearance', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.holes.push({ id: 'H1', at: { x: 10, y: 0 }, drill: 1, padDiameter: 1, plated: false });
    const front = silkClearanceRegions(b, 'F.Silk', 0.15);
    expect(front).toHaveLength(2); // the top pad + the hole
    expect(silkClearanceRegions(b, 'B.Silk', 0.15)).toHaveLength(1); // hole only
    const padMaxY = Math.max(...padOutline(b.components[0]!, b.components[0]!.footprint.pads[0]!).map((p) => p.y));
    expect(Math.max(...front[0]!.map((p) => p.y))).toBeCloseTo(padMaxY + 0.15, 2);
  });

  it('silk-over-pad: TEXT over a pad is a violation; text only inside its clearance is a non-gating advisory', () => {
    const on = base();
    on.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    on.silk.push({ id: 'T1', layer: 'F.Silk', at: { x: 0, y: 0 }, text: 'X', height: 0.8, rotation: 0 });
    const hit = violationsOf(on, 'silk-over-pad');
    expect(hit.length).toBeGreaterThan(0);
    expect(hit[0].items).toEqual(expect.arrayContaining(['T1', 'R1.1']));

    // Text box edge 0.1mm from the pad: inside the 0.15mm clearance.
    const near = base();
    near.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    const padEdge = Math.max(...padOutline(near.components[0]!, near.components[0]!.footprint.pads[0]!).map((p) => p.y));
    near.silk.push({ id: 'T2', layer: 'F.Silk', at: { x: 0, y: padEdge + 0.1 + 0.4 }, text: 'X', height: 0.8, rotation: 0 });
    expect(violationsOf(near, 'silk-over-pad')).toHaveLength(0);
    const advisories = runDrcAdvisories(near);
    expect(advisories.map((v) => v.rule)).toEqual(['silk-near-pad']);
    expect(advisories[0]!.items).toEqual(['T2', 'R1.1']);
    // Text on the pad is the violation alone, not also an advisory.
    expect(runDrcAdvisories(on)).toHaveLength(0);
  });

  it('silk-over-pad: a silk line clear of every pad does NOT violate', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    // Line well away from the pad at the origin.
    b.silkLines.push({ id: 'SL1', layer: 'F.Silk', start: { x: 5, y: 5 }, end: { x: 8, y: 5 }, width: 0.15 });

    expect(violationsOf(b, 'silk-over-pad')).toHaveLength(0);
  });

  it('silk-over-pad: a silk line on the opposite side of the pad does NOT violate', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    // Same crossing geometry but on B.Silk -> different side than the top pad.
    b.silkLines.push({ id: 'SL1', layer: 'B.Silk', start: { x: -2, y: 0 }, end: { x: 2, y: 0 }, width: 0.15 });

    expect(violationsOf(b, 'silk-over-pad')).toHaveLength(0);
  });

  it('silk-over-pad: the refdes label (placed below the body) does NOT hit its own pads', () => {
    const b = base();
    // Lone part: label sits below the pad box with a gap -> clear.
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));

    expect(violationsOf(b, 'silk-over-pad')).toHaveLength(0);
  });

  it('silk-over-pad: the refdes label AVOIDS a neighbor pad below (moves aside, no violation)', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    // A neighbor pad sits where the default below-label would go; the
    // board-aware placement moves the label to a clear candidate instead.
    b.components.push(makeComponent('R2', { x: 0, y: -3 }, [smdPad('1', 'top', { x: 0, y: 1.7 })]));

    expect(violationsOf(b, 'silk-over-pad')).toHaveLength(0);
  });

  it('silk-over-pad: with ALL label candidates blocked, the below-fallback violates honestly', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    // One large pad blanketing R1 and every candidate label spot (all sides,
    // all gaps): no placement escapes it, so the least-bad fallback sits on
    // copper and DRC flags it honestly.
    b.components.push(
      makeComponent('U8', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 }, { w: 12, h: 12 })]),
    );

    const violations = violationsOf(b, 'silk-over-pad');
    expect(violations.length).toBeGreaterThan(0);
    expect(violations.some((v) => v.items.includes('R1') && v.items.includes('U8.1'))).toBe(true);
  });

  it('unconnected-net: net with two unbridged pads violates', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.components.push(makeComponent('R2', { x: 5, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.nets.push({ name: 'N1', class: 'default', pins: ['R1.1', 'R2.1'] });

    const violations = violationsOf(b, 'unconnected-net');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['N1']);
  });

  it('missing-outline: board with no outline violates', () => {
    const b = base();
    const violations = violationsOf(b, 'missing-outline');
    expect(violations).toHaveLength(1);
    expect(violations[0].at).toEqual({ x: 0, y: 0 });
  });

  it('missing-outline: an unclosed outline (gap > tolerance) violates', () => {
    const b = base();
    b.outline = [
      { type: 'line', start: { x: 0, y: 0 }, end: { x: 10, y: 0 } },
      { type: 'line', start: { x: 20, y: 0 }, end: { x: 20, y: 10 } }, // gap: doesn't start where prev ended
    ];
    const violations = violationsOf(b, 'missing-outline');
    expect(violations).toHaveLength(1);
  });

  it('outside-outline: a pad entirely outside the board outline violates', () => {
    const b = base();
    b.outline = rectOutline(10, 10);
    b.components.push(makeComponent('R1', { x: 15, y: 5 }, [smdPad('1', 'top', { x: 0, y: 0 })]));

    const violations = violationsOf(b, 'outside-outline');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['R1.1']);
  });

  // -------------------------------------------------------------------------
  // Clean board
  // -------------------------------------------------------------------------

  it('a clean, fully-routed, in-bounds board has zero violations', () => {
    const b = base();
    b.outline = rectOutline(30, 20);
    b.components.push(makeComponent('R1', { x: 5, y: 10 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.components.push(makeComponent('R2', { x: 15, y: 10 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.nets.push({ name: 'N1', class: 'default', pins: ['R1.1', 'R2.1'] });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.3,
      net: 'N1',
      seg: { type: 'line', start: { x: 5, y: 10 }, end: { x: 15, y: 10 } },
    });

    expect(runDRC(b)).toEqual([]);
  });

  it('runDRC uses the ruleset matching Board.rules (4-layer board with a track passing 2-layer minimum but failing nothing extra)', () => {
    const b = newBoard('t4', 4); // rules: 'jlcpcb-4l', minTrackWidth 0.09
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.1, // >= 0.09 (4L) but < 0.127 (2L) — proves the 4L ruleset, not 2L, is in effect
      net: 'N1',
      seg: { type: 'line', start: { x: 0, y: 0 }, end: { x: 5, y: 0 } },
    });

    expect(violationsOf(b, 'track-width')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// DRC_EPSILON: geometry sitting exactly at a rule minimum must not violate
// (float/tessellation noise tolerance); geometry meaningfully below the
// minimum (minimum - 0.02, well outside the 0.01mm epsilon) still must.
// ---------------------------------------------------------------------------

describe('runDRC — DRC_EPSILON boundary behavior', () => {
  it('clearance: pads exactly at the required 0.2mm clearance do NOT violate', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    // gap = 1.2 - (0.5 + 0.5) = 0.2, exactly the default net-class clearance.
    b.components.push(makeComponent('R2', { x: 1.2, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.nets.push({ name: 'N1', class: 'default', pins: ['R1.1'] });
    b.nets.push({ name: 'N2', class: 'default', pins: ['R2.1'] });

    expect(violationsOf(b, 'clearance')).toHaveLength(0);
  });

  it('clearance: pads at 0.18mm (0.2mm minimum - 0.02) DO violate', () => {
    const b = base();
    b.components.push(makeComponent('R1', { x: 0, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.components.push(makeComponent('R2', { x: 1.18, y: 0 }, [smdPad('1', 'top', { x: 0, y: 0 })]));
    b.nets.push({ name: 'N1', class: 'default', pins: ['R1.1'] });
    b.nets.push({ name: 'N2', class: 'default', pins: ['R2.1'] });

    expect(violationsOf(b, 'clearance').length).toBeGreaterThan(0);
  });

  it('track-width: track exactly at the 0.127mm minimum does NOT violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.127,
      net: 'N1',
      seg: { type: 'line', start: { x: 0, y: 0 }, end: { x: 5, y: 0 } },
    });

    expect(violationsOf(b, 'track-width')).toHaveLength(0);
  });

  it('track-width: track at 0.107mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.tracks.push({
      id: 'T1',
      layer: 'F.Cu',
      width: 0.107,
      net: 'N1',
      seg: { type: 'line', start: { x: 0, y: 0 }, end: { x: 5, y: 0 } },
    });

    expect(violationsOf(b, 'track-width')).toHaveLength(1);
  });

  it('drill: via drill exactly at the 0.3mm minimum does NOT violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'drill')).toHaveLength(0);
  });

  it('drill: via drill at 0.28mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.28, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'drill')).toHaveLength(1);
  });

  it('via-annular: ring exactly at the 0.13mm minimum does NOT violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // annular = (0.56 - 0.3) / 2 = 0.13
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.56, net: 'N1' });

    expect(violationsOf(b, 'via-annular')).toHaveLength(0);
  });

  it('via-annular: ring at 0.11mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // annular = (0.52 - 0.3) / 2 = 0.11
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.52, net: 'N1' });

    expect(violationsOf(b, 'via-annular')).toHaveLength(1);
  });

  it('via-diameter: via exactly at the 0.5mm minimum does NOT violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.1, diameter: 0.5, net: 'N1' });

    expect(violationsOf(b, 'via-diameter')).toHaveLength(0);
  });

  it('via-diameter: via at 0.48mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.1, diameter: 0.48, net: 'N1' });

    expect(violationsOf(b, 'via-diameter')).toHaveLength(1);
  });

  it('hole-to-hole: gap exactly at the 0.5mm minimum does NOT violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // gap = dist - (0.3+0.3)/2 = 0.8 - 0.3 = 0.5
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.6, net: 'N1' });
    b.vias.push({ id: 'V2', at: { x: 0, y: 0.8 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'hole-to-hole')).toHaveLength(0);
  });

  it('hole-to-hole: gap at 0.48mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', at: { x: 0, y: 0 }, drill: 0.3, diameter: 0.6, net: 'N1' });
    b.vias.push({ id: 'V2', at: { x: 0, y: 0.78 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'hole-to-hole')).toHaveLength(1);
  });

  it('hole-to-hole: a slot is a capsule — a via near its edge violates even when far from its center', () => {
    const b = base();
    // Slot centerline runs (-4,0)..(4,0) (drill 2, slotLength 10 along +x).
    b.holes.push({ id: 'S1', at: { x: 0, y: 0 }, drill: 2, padDiameter: 2, plated: false, slotLength: 10 });
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // Via at (3,1.5): 3.35mm from the slot center but only 1.5mm from the
    // centerline. Capsule gap = 1.5 - (2+0.3)/2 = 0.35 < 0.5 -> violates.
    // A center-distance check (3.35 - 1.15 = 2.2) would miss this.
    b.vias.push({ id: 'V1', at: { x: 3, y: 1.5 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    const violations = violationsOf(b, 'hole-to-hole');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(expect.arrayContaining(['S1', 'V1']));
  });

  it('hole-to-hole: a via clear of the slot capsule does NOT violate', () => {
    const b = base();
    b.holes.push({ id: 'S1', at: { x: 0, y: 0 }, drill: 2, padDiameter: 2, plated: false, slotLength: 10 });
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // Via at (3,2.0): centerline gap = 2.0 - 1.15 = 0.85 > 0.5 -> clear.
    b.vias.push({ id: 'V1', at: { x: 3, y: 2.0 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'hole-to-hole')).toHaveLength(0);
  });

  it('hole-to-hole: slot rotation orients the capsule long axis', () => {
    const b = base();
    // Same slot rotated 90deg: centerline now runs (0,-4)..(0,4) along +y.
    b.holes.push({
      id: 'S1',
      at: { x: 0, y: 0 },
      drill: 2,
      padDiameter: 2,
      plated: false,
      slotLength: 10,
      rotation: 90,
    });
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // Via at (1.5,3): mirror of the violating case, now 1.5mm from the rotated
    // centerline -> gap 0.35 -> violates.
    b.vias.push({ id: 'V1', at: { x: 1.5, y: 3 }, drill: 0.3, diameter: 0.6, net: 'N1' });

    expect(violationsOf(b, 'hole-to-hole')).toHaveLength(1);
  });

  it('copper-to-edge: zone exactly at the 0.3mm minimum does NOT violate', () => {
    const b = base();
    b.outline = rectOutline(10, 10);
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    // Zone's left edge sits at x=0.3, exactly 0.3mm from the outline's x=0 edge.
    b.zones.push({
      id: 'Z1',
      layer: 'F.Cu',
      net: 'N1',
      polygon: rectPoly(0.3, 3, 1, 1),
      clearance: 0.2,
      minWidth: 0.2,
      thermal: { gap: 0.3, spokeWidth: 0.3 },
    });

    expect(violationsOf(b, 'copper-to-edge')).toHaveLength(0);
  });

  it('copper-to-edge: zone at 0.28mm (minimum - 0.02) DOES violate', () => {
    const b = base();
    b.outline = rectOutline(10, 10);
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.zones.push({
      id: 'Z1',
      layer: 'F.Cu',
      net: 'N1',
      polygon: rectPoly(0.28, 3, 1, 1),
      clearance: 0.2,
      minWidth: 0.2,
      thermal: { gap: 0.3, spokeWidth: 0.3 },
    });

    expect(violationsOf(b, 'copper-to-edge')).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------
// Zone fill: winding-encoded hole rings are copper knockouts, not solid copper.
// Regression guard for the false "clearance 0.00mm" violations that arose from
// treating every fill ring as an independent solid polygon.
// ---------------------------------------------------------------------------

describe('runDRC — zone fill hole rings are copper knockouts', () => {
  // CCW rectPoly is a solid outer; its reverse is a CW hole (winding contract,
  // see zonefill.ts). A GND pour over a 10x10 outer with a 2x2 knockout hole.
  function pourWithKnockout(hole: Point[]): Zone {
    return {
      id: 'z1',
      layer: 'F.Cu',
      net: 'GND',
      polygon: rectPoly(0, 0, 10, 10),
      clearance: 0.2,
      minWidth: 0.2,
      thermal: { gap: 0.3, spokeWidth: 0.3 },
      fill: [rectPoly(0, 0, 10, 10), hole],
    };
  }

  function withNets(b: Board): Board {
    b.nets.push({ name: 'GND', class: 'default', pins: [] });
    b.nets.push({ name: 'SIG', class: 'default', pins: [] });
    return b;
  }

  it('a different-net track inside a fill hole at proper clearance is NOT a clearance violation', () => {
    const b = withNets(base());
    // Track centered in the 2x2 hole [4,6]x[4,6]; nearest hole edge ~0.375mm > 0.2.
    b.tracks.push({
      id: 't1',
      layer: 'F.Cu',
      width: 0.25,
      net: 'SIG',
      seg: { type: 'line', start: { x: 4.5, y: 5 }, end: { x: 5.5, y: 5 } },
    });
    // Hole CW = reversed CCW rectPoly.
    b.zones.push(pourWithKnockout(rectPoly(4, 4, 2, 2).slice().reverse()));

    const zoneVsTrack = runDRC(b).filter(
      (v) => v.rule === 'clearance' && v.items.includes('z1') && v.items.includes('t1'),
    );
    expect(zoneVsTrack).toHaveLength(0);
  });

  it('a different-net track overlapping SOLID fill IS a clearance violation', () => {
    const b = withNets(base());
    // Track in the solid region (no knockout there) => genuinely overlaps copper.
    b.tracks.push({
      id: 't1',
      layer: 'F.Cu',
      width: 0.25,
      net: 'SIG',
      seg: { type: 'line', start: { x: 1, y: 1 }, end: { x: 2, y: 1 } },
    });
    b.zones.push(pourWithKnockout(rectPoly(4, 4, 2, 2).slice().reverse()));

    const zoneVsTrack = runDRC(b).filter(
      (v) => v.rule === 'clearance' && v.items.includes('z1') && v.items.includes('t1'),
    );
    expect(zoneVsTrack.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// Integration: the committed blinker-routed fixture, filled + DRC'd, must not
// emit the bogus zone-vs-track clearance violations the hole-ring bug
// produced, nor the copper-to-edge / pad-clearance false positives from
// exact-at-minimum geometry landing a few µm under threshold on float and
// tessellation noise (DRC_EPSILON).
//
// This fixture predates the epsilon fix: its GND pour polygons were filled
// to exactly the 0.30mm copper-to-edge minimum via the differently-
// tessellated inset band, and its J1 (USB-C) pads sit at exactly the
// 0.20mm net-class clearance minimum — both a few µm under threshold before
// the fix, both within DRC_EPSILON after it. Its silk-over-pad violations
// are unrelated to this fix (real R4/R5 silk-over-pad overlaps that were
// only fixed later on the live board, not in this frozen fixture) and are
// expected to remain.
// ---------------------------------------------------------------------------

describe('runDRC — blinker-routed fixture (filled zones)', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const board = fillAllZones(
    parseBoard(readFileSync(join(here, 'fixtures', 'blinker-routed.flamingo'), 'utf8')),
  );
  const violations = runDRC(board);

  it('reports ZERO clearance violations between a zone and a different-net item', () => {
    const zoneClearance = violations.filter((v) => {
      if (v.rule !== 'clearance') return false;
      return board.zones.some((z) => v.items.includes(z.id));
    });
    expect(zoneClearance).toHaveLength(0);
  });

  it('reports ZERO copper-to-edge violations (GND pours filled to exactly the 0.30mm minimum now pass)', () => {
    expect(violations.filter((v) => v.rule === 'copper-to-edge')).toHaveLength(0);
  });

  it('reports ZERO clearance violations at all (J1 USB-C pads sitting at exactly the 0.20mm minimum now pass)', () => {
    expect(violations.filter((v) => v.rule === 'clearance')).toHaveLength(0);
  });

  it('is DRC-clean: its only remaining findings were silk strokes over pads, now clipped at output', () => {
    // The epsilon fix resolves the zone-fill and pad-clearance boundary noise;
    // the footprint outlines that crossed pads are clipped by silkToPad.
    expect(violations).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// bom-comment-conflict
// ---------------------------------------------------------------------------

describe('runDRC — bom-comment-conflict', () => {
  function comp(refdes: string, x: number, lcsc: string, value?: string): ComponentInst {
    return makeComponent(refdes, { x, y: 5 }, [smdPad('1', 'top', { x: 0, y: 0 })], {
      lcsc,
      fields: value !== undefined ? { value } : {},
    });
  }

  it('flags one LCSC id appearing under different comments, once per id', () => {
    const b = base();
    b.components.push(
      comp('R1', 5, 'C23162', '4.7k SDA'),
      comp('R2', 15, 'C23162', '4.7k SCL'),
      comp('R3', 25, 'C23162', '4.7k SDA'),
    );
    const v = violationsOf(b, 'bom-comment-conflict');
    expect(v).toHaveLength(1);
    expect(v[0].items.sort()).toEqual(['R1', 'R2', 'R3']);
    expect(v[0].message).toContain('4.7k SDA');
    expect(v[0].message).toContain('4.7k SCL');
  });

  it('passes when every instance of a part shares one comment', () => {
    const b = base();
    b.components.push(comp('R1', 5, 'C23162', '4.7k'), comp('R2', 15, 'C23162', '4.7k'));
    expect(violationsOf(b, 'bom-comment-conflict')).toHaveLength(0);
  });

  it('different LCSC ids may have different comments', () => {
    const b = base();
    b.components.push(comp('R1', 5, 'C23162', '4.7k'), comp('R2', 15, 'C25803', '100k'));
    expect(violationsOf(b, 'bom-comment-conflict')).toHaveLength(0);
  });

  it('mirrors the BOM fallback: value beats description beats lcsc', () => {
    const b = base();
    // No value on either — comments fall back identically, no conflict.
    b.components.push(comp('R1', 5, 'C23162'), comp('R2', 15, 'C23162'));
    expect(violationsOf(b, 'bom-comment-conflict')).toHaveLength(0);
    // One gains a value: now the comments differ.
    b.components[b.components.length - 1].fields.value = '4.7k';
    expect(violationsOf(b, 'bom-comment-conflict')).toHaveLength(1);
  });

  it('skips components without a real LCSC id (testpoints etc.)', () => {
    const b = base();
    b.components.push(comp('TP1', 5, 'TESTPOINT', 'TP A'), comp('TP2', 15, 'TESTPOINT', 'TP B'));
    expect(violationsOf(b, 'bom-comment-conflict')).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// Countersunk mounting holes
// ---------------------------------------------------------------------------

describe('runDRC — countersunk hole', () => {
  // 2.2mm NPTH at (10,10), 4.4mm x 90 deg countersink on the bottom: the cone
  // clears r=2.2 on the bottom face and is 1.1mm deep in the 1.6mm board.
  function sunk(layers: 2 | 4 = 2): Board {
    const b = newBoard('t', layers);
    b.holes.push({
      id: 'H1',
      at: { x: 10, y: 10 },
      drill: 2.2,
      padDiameter: 2.2,
      plated: false,
      countersink: { diameter: 4.4, side: 'bottom' },
    });
    return b;
  }
  /**
   * A 1x1 pad centred 1.9mm from the hole: 0.3mm clear of the drill, inside
   * the countersink. (A footprint's 'top' pad lands on its component's side.)
   */
  function padBeside(side: 'top' | 'bottom'): ComponentInst {
    return makeComponent(`P${side}`, { x: 11.9, y: 10 }, [smdPad('1', 'top', { x: 0, y: 0 })], { side });
  }

  it('flags a pad inside the countersink on the countersunk side', () => {
    const b = sunk();
    b.components.push(padBeside('bottom'));
    const violations = violationsOf(b, 'clearance');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(expect.arrayContaining(['H1', 'Pbottom.1']));
    expect(violations[0].message).toContain('countersink of hole H1');
    expect(violations[0].message).toContain('B.Cu');
  });

  it('does NOT flag the same pad on the other side', () => {
    const b = sunk();
    b.components.push(padBeside('top'));
    expect(runDRC(b).filter((v) => v.items.includes('H1'))).toHaveLength(0);
  });

  it('flags a pad just outside the countersink but inside the hole-to-copper clearance', () => {
    const b = sunk();
    // Pad edge at 2.2 + 0.1 from the hole centre: 0.1mm < the 0.127mm floor.
    b.components.push(makeComponent('P1', { x: 12.8, y: 10 }, [smdPad('1', 'top', { x: 0, y: 0 })], { side: 'bottom' }));
    expect(violationsOf(b, 'clearance')).toHaveLength(1);
    b.components[0].at = { x: 12.9, y: 10 }; // 0.2mm: clear
    expect(violationsOf(b, 'clearance')).toHaveLength(0);
  });

  it('flags a track in the countersink on the countersunk face and on inner layers, not on the far face', () => {
    const flagged = (layer: 'F.Cu' | 'In1.Cu' | 'In2.Cu' | 'B.Cu'): boolean => {
      const b = sunk(4);
      b.nets.push({ name: 'N1', class: 'default', pins: [] });
      b.tracks.push({ id: 'T1', net: 'N1', layer, width: 0.2, seg: { type: 'line', start: { x: 11.8, y: 5 }, end: { x: 11.8, y: 15 } } });
      return violationsOf(b, 'clearance').length > 0;
    };
    expect(flagged('B.Cu')).toBe(true);
    expect(flagged('In2.Cu')).toBe(true);
    expect(flagged('In1.Cu')).toBe(true); // no stackup: every inner layer is treated as cut
    expect(flagged('F.Cu')).toBe(false);
  });

  it('flags a via in the countersink', () => {
    const b = sunk();
    b.nets.push({ name: 'N1', class: 'default', pins: [] });
    b.vias.push({ id: 'V1', net: 'N1', at: { x: 12.1, y: 10 }, drill: 0.3, diameter: 0.6 });
    expect(violationsOf(b, 'clearance').some((v) => v.items.includes('V1') && v.items.includes('H1'))).toBe(true);
  });

  it('flags a courtyard overlapping the countersink on that side only', () => {
    const part = (side: 'top' | 'bottom'): ComponentInst =>
      // Pad well clear at x=14; courtyard reaches back to x=11.5, inside r=2.2.
      makeComponent('U1', { x: 14, y: 10 }, [smdPad('1', 'top', { x: 0, y: 0 })], {
        side,
        footprintOverrides: { courtyard: [rectPoly(-2.5, -1, 5, 2)] },
      });
    const bottom = sunk();
    bottom.components.push(part('bottom'));
    const violations = violationsOf(bottom, 'courtyard-overlap');
    expect(violations).toHaveLength(1);
    expect(violations[0].items).toEqual(['U1', 'H1']);

    const top = sunk();
    top.components.push(part('top'));
    expect(violationsOf(top, 'courtyard-overlap')).toHaveLength(0);
  });

  it('flags a countersink deeper than the board', () => {
    const b = sunk();
    b.holes[0].countersink = { diameter: 6, side: 'bottom' }; // 1.9mm deep
    const violations = violationsOf(b, 'countersink');
    expect(violations).toHaveLength(1);
    expect(violations[0].message).toContain('1.90mm deep');
    expect(violationsOf(sunk(), 'countersink')).toHaveLength(0);
  });

  it('keeps pour copper out of the countersink on the layers it cuts', () => {
    const b = sunk();
    b.outline = rectOutline(20, 20);
    b.nets.push({ name: 'GND', class: 'default', pins: [] });
    for (const layer of ['F.Cu', 'B.Cu'] as const) {
      b.zones.push({ id: layer, layer, net: 'GND', polygon: rectPoly(0, 0, 20, 20), clearance: 0.2, minWidth: 0.2, thermal: { gap: 0.3, spokeWidth: 0.3 } });
    }
    const filled = fillAllZones(b);
    const copperAt = (layer: string, p: Point): boolean =>
      groupFillRings(filled.zones.find((z) => z.layer === layer)!.fill!).some(
        (g) => pointInPolygon(p, g.outer) && !g.holes.some((h) => pointInPolygon(p, h)),
      );
    const inCone = { x: 11.9, y: 10 }; // 1.9mm out: clear of the drill, inside the countersink
    expect(copperAt('B.Cu', inCone)).toBe(false);
    expect(copperAt('F.Cu', inCone)).toBe(true);
    expect(copperAt('B.Cu', { x: 13, y: 10 })).toBe(true);
    expect(runDRC(filled).filter((v) => v.rule === 'clearance')).toHaveLength(0);
  });
});
