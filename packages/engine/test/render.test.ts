import { describe, it, expect } from 'vitest';
import { renderSVG, splitLabelLayers, labelFontMm, fillAllZones } from '../src/index.js';
import { newBoard } from '../src/index.js';
import type { Board, Footprint, ComponentInst, Pad } from '../src/index.js';

function makeFootprint(overrides: Partial<Footprint> = {}): Footprint {
  return {
    name: 'test-fp',
    lcsc: 'C0',
    pads: [
      { number: '1', shape: 'rect', at: { x: -1, y: 0 }, rotation: 0, size: { w: 1, h: 1 }, layer: 'top' },
      { number: '2', shape: 'rect', at: { x: 1, y: 0 }, rotation: 0, size: { w: 1, h: 1 }, layer: 'top' },
    ],
    silk: [{ kind: 'line', start: { x: -1.5, y: 1 }, end: { x: 1.5, y: 1 }, width: 0.15 }],
    courtyard: [],
    ...overrides,
  };
}

function makeComponent(overrides: Partial<ComponentInst> = {}): ComponentInst {
  return {
    refdes: 'R1',
    lcsc: 'C0',
    footprint: makeFootprint(),
    at: { x: 10, y: 12 },
    rotation: 0,
    side: 'top',
    fields: {},
    ...overrides,
  };
}

/** A tiny 2-layer board: 20x20 outline, 1 component w/ 2 rect pads, 1 track, 1 via. */
function tinyBoard(): Board {
  const b = newBoard('tiny', 2);
  b.outline = [
    { type: 'line', start: { x: 0, y: 0 }, end: { x: 20, y: 0 } },
    { type: 'line', start: { x: 20, y: 0 }, end: { x: 20, y: 20 } },
    { type: 'line', start: { x: 20, y: 20 }, end: { x: 0, y: 20 } },
    { type: 'line', start: { x: 0, y: 20 }, end: { x: 0, y: 0 } },
  ];
  b.components = [makeComponent()];
  b.nets = [{ name: 'NET1', class: 'default', pins: ['R1.1', 'R1.2'] }];
  b.tracks = [
    { id: 'T1', layer: 'F.Cu', width: 0.25, net: 'NET1', seg: { type: 'line', start: { x: 9, y: 12 }, end: { x: 5, y: 12 } } },
  ];
  b.vias = [{ id: 'V1', at: { x: 5, y: 12 }, drill: 0.3, diameter: 0.6, net: 'NET1' }];
  return b;
}

/** A fuller fixture touching every renderer feature, for the full-SVG snapshot. */
function fixtureBoard(): Board {
  const b = tinyBoard();
  b.zones = [
    {
      id: 'Z1',
      layer: 'B.Cu',
      net: 'GND',
      polygon: [
        { x: 2, y: 2 },
        { x: 18, y: 2 },
        { x: 18, y: 18 },
        { x: 2, y: 18 },
      ],
      clearance: 0.2,
      minWidth: 0.2,
      thermal: { gap: 0.5, spokeWidth: 0.25 },
    },
  ];
  b.keepouts = [
    {
      id: 'K1',
      layers: 'all',
      polygon: [
        { x: 0, y: 0 },
        { x: 3, y: 0 },
        { x: 3, y: 3 },
        { x: 0, y: 3 },
      ],
      keepout: { copper: true, via: true },
    },
  ];
  b.holes = [{ id: 'H1', at: { x: 1, y: 19 }, drill: 0.8, padDiameter: 1.6, plated: true }];
  b.silk = [{ id: 'S1', layer: 'F.Silk', at: { x: 10, y: 5 }, text: 'FLAMINGO', height: 1, rotation: 0 }];
  return b;
}

describe('renderSVG - tiny board elements', () => {
  const svg = renderSVG(tinyBoard());

  it('is a well-formed <svg> string', () => {
    expect(svg.startsWith('<svg')).toBe(true);
    expect(svg.trim().endsWith('</svg>')).toBe(true);
  });

  it('contains F.Cu color for the top-side rect pads and track', () => {
    expect(svg).toContain('#C83434');
  });

  it('contains the through-pad-color-free rect pad polygons (SMD, no drill)', () => {
    // rect pads on 'top' layer are SMD, not through -- no #222 drill circle expected for them alone
    // (but a via IS present, so #222 should appear from the via drill)
    expect(svg).toContain('#222');
  });

  it('contains the via ring color', () => {
    expect(svg).toContain('#B8B85A');
  });

  it('contains the Edge outline color', () => {
    expect(svg).toContain('#D0D2CD');
  });

  it('contains F.Silk color for the footprint silk line and refdes label', () => {
    expect(svg).toContain('#F2EDA1');
    expect(svg).toContain('>R1<');
  });

  it('renders the track as a path with the correct stroke-width', () => {
    expect(svg).toContain('stroke-width="0.2500"');
  });

  it('renders 2 pad polygons for the component', () => {
    const matches = svg.match(/<polygon points="[^"]*" fill="#C83434"\/>/g) ?? [];
    expect(matches.length).toBe(2);
  });

  it('respects opts.layers filtering (excluding F.Cu removes pad/track color)', () => {
    const filtered = renderSVG(tinyBoard(), { layers: ['B.Cu', 'Edge'] });
    expect(filtered).not.toContain('#C83434');
    expect(filtered).toContain('#D0D2CD');
  });

  it('sets width from widthPx (default 1200)', () => {
    expect(svg).toContain('width="1200.0000"');
    const custom = renderSVG(tinyBoard(), { widthPx: 600 });
    expect(custom).toContain('width="600.0000"');
  });
});

describe('renderSVG - region crop', () => {
  it('sets viewBox from opts.region with a 2mm margin', () => {
    const svg = renderSVG(tinyBoard(), { region: { minX: 0, minY: 0, maxX: 10, maxY: 10 } });
    expect(svg).toContain('viewBox="-2.0000 -2.0000 14.0000 14.0000"');
  });

  it('falls back to board bbox with a 2mm margin when no region given', () => {
    const svg = renderSVG(tinyBoard());
    // outline is 0,0 to 20,20 -> bbox with 2mm margin -> viewBox -2 -2 24 24
    expect(svg).toContain('viewBox="-2.0000 -2.0000 24.0000 24.0000"');
  });
});

describe('renderSVG - ratsnest', () => {
  it('omits ratsnest lines when none passed', () => {
    const svg = renderSVG(tinyBoard());
    expect(svg).not.toContain('#ffffff66');
  });

  it('renders dashed ratsnest lines when passed', () => {
    const svg = renderSVG(tinyBoard(), {
      ratsnest: [{ net: 'NET1', from: { x: 0, y: 0 }, to: { x: 5, y: 5 } }],
    });
    expect(svg).toContain('#ffffff66');
    expect(svg).toContain('stroke-dasharray');
  });

  it('suppresses ratsnest lines when showRatsnest is false, even if passed', () => {
    const svg = renderSVG(tinyBoard(), {
      ratsnest: [{ net: 'NET1', from: { x: 0, y: 0 }, to: { x: 5, y: 5 } }],
      showRatsnest: false,
    });
    expect(svg).not.toContain('#ffffff66');
  });
});

describe('renderSVG - highlight overlay', () => {
  it('adds a cyan overlay for tracks/vias/pads on the highlighted net', () => {
    const svg = renderSVG(tinyBoard(), { highlightNet: 'NET1' });
    expect(svg).toContain('#00FFFF');
    // track width 0.25 + 0.1 = 0.35
    expect(svg).toContain('stroke-width="0.3500"');
  });

  it('omits the overlay when no net matches', () => {
    const svg = renderSVG(tinyBoard(), { highlightNet: 'NOPE' });
    expect(svg).not.toContain('#00FFFF');
  });
});

describe('renderSVG - DRC markers', () => {
  it('renders unfilled red circles at each marker point', () => {
    const svg = renderSVG(tinyBoard(), { drcMarkers: [{ x: 5, y: 5 }] });
    expect(svg).toContain('#FF0000');
    expect(svg).toContain('r="0.5000"');
    expect(svg).toContain('stroke-width="0.15"');
  });

  it('omits DRC markers when none given', () => {
    const svg = renderSVG(tinyBoard());
    expect(svg).not.toContain('#FF0000');
  });
});

describe('splitLabelLayers', () => {
  it('undefined selection => all physical layers + both label overlays', () => {
    expect(splitLabelLayers(undefined)).toEqual({
      layers: undefined,
      showPadLabels: true,
      showNetLabels: true,
    });
  });

  it('a real-layer-only list turns both label overlays off', () => {
    expect(splitLabelLayers(['F.Cu', 'B.Cu'])).toEqual({
      layers: ['F.Cu', 'B.Cu'],
      showPadLabels: false,
      showNetLabels: false,
    });
  });

  it('extracts the label pseudo-layers out of a mixed list', () => {
    expect(splitLabelLayers(['F.Cu', 'labels:pads', 'labels:nets'])).toEqual({
      layers: ['F.Cu'],
      showPadLabels: true,
      showNetLabels: true,
    });
  });

  it('a label-only list yields no physical layers', () => {
    expect(splitLabelLayers(['labels:nets'])).toEqual({
      layers: [],
      showPadLabels: false,
      showNetLabels: true,
    });
  });
});

describe('labelFontMm', () => {
  it('scales with the pad, clamped to the min for tiny pads and the max for large pads', () => {
    const tiny: Pad = { number: '1', shape: 'rect', at: { x: 0, y: 0 }, rotation: 0, size: { w: 0.2, h: 0.2 }, layer: 'top' };
    const big: Pad = { number: '1', shape: 'rect', at: { x: 0, y: 0 }, rotation: 0, size: { w: 10, h: 10 }, layer: 'top' };
    const mid: Pad = { number: '1', shape: 'rect', at: { x: 0, y: 0 }, rotation: 0, size: { w: 1, h: 1 }, layer: 'top' };
    expect(labelFontMm(tiny)).toBeCloseTo(0.35); // clamped up to the min
    expect(labelFontMm(big)).toBeCloseTo(1.2); // clamped down to the max
    expect(labelFontMm(mid)).toBeCloseTo(0.6); // 1 * 0.6
  });
});

describe('renderSVG - label overlays', () => {
  it('off by default: no pad-number / net-name overlay colors', () => {
    const svg = renderSVG(tinyBoard());
    expect(svg).not.toContain('#22D3EE');
    expect(svg).not.toContain('#FACC15');
  });

  it('showPadLabels renders each pad number in the pad-label color', () => {
    const svg = renderSVG(tinyBoard(), { showPadLabels: true });
    expect(svg).toContain('#22D3EE');
    expect(svg).toContain('>1<');
    expect(svg).toContain('>2<');
  });

  it('showNetLabels renders the net name each pad belongs to in the net-label color', () => {
    const svg = renderSVG(tinyBoard(), { showNetLabels: true });
    expect(svg).toContain('#FACC15');
    expect(svg).toContain('>NET1<');
  });

  it('showNetLabels emits no net text for a pad on no net', () => {
    const b = tinyBoard();
    b.nets = []; // R1.1/R1.2 now belong to nothing
    const svg = renderSVG(b, { showNetLabels: true });
    expect(svg).not.toContain('>NET1<');
    expect(svg).not.toContain('#FACC15');
  });
});

describe('renderSVG - arc rendering (tracks)', () => {
  /**
   * Arc centered at (5,5), radius 3: start=(8,5) is at angle 0 rad;
   * end=(5,8) is at angle pi/2 rad (90deg), both relative to center.
   * (render.ts arcPathD computes a0/a1 via atan2 on the *world* start/end
   * relative to center -- these are the world points directly, no component
   * transform involved for a board-level track.)
   */
  function arcTrackBoard(cw: boolean): Board {
    const b = newBoard('arc-track', 2);
    b.tracks = [
      {
        id: 'TA',
        layer: 'F.Cu',
        width: 0.2,
        net: 'NET1',
        seg: { type: 'arc', start: { x: 8, y: 5 }, end: { x: 5, y: 8 }, center: { x: 5, y: 5 }, cw },
      },
    ];
    return b;
  }

  it('cw:false -> sweep = a1-a0 = pi/2 (90deg) < pi => largeArc=0, sweepFlag=0', () => {
    // sweep = ((a1 - a0) mod 2pi) = pi/2 - 0 = pi/2 (90deg) < pi -> largeArc = 0
    // sweepFlag = cw ? 1 : 0 = 0
    const svg = renderSVG(arcTrackBoard(false));
    expect(svg).toContain('A 3.0000 3.0000 0 0 0');
  });

  it('cw:true -> sweep = a0-a1 = 3pi/2 (270deg) > pi => largeArc=1, sweepFlag=1', () => {
    // sweep = ((a0 - a1) mod 2pi) = (0 - pi/2 + 2pi) mod 2pi = 3pi/2 (270deg) > pi -> largeArc = 1
    // sweepFlag = cw ? 1 : 0 = 1
    const svg = renderSVG(arcTrackBoard(true));
    expect(svg).toContain('A 3.0000 3.0000 0 1 1');
  });
});

describe('renderSVG - arc rendering (footprint silk, mirror)', () => {
  /**
   * Silk arc defined in footprint-local space: start=(1,0), end=(0,1),
   * center=(0,0), cw=false. Component placed at (10,10), rotation 0.
   *
   * Top side (mirror=false): world points are unchanged by the mirror step,
   * just translated by (10,10) -> start=(11,10), end=(10,11), center=(10,10).
   * effectiveCw = mirror ? !cw : cw = false.
   * a0 = atan2(0,1) = 0; a1 = atan2(1,0) = pi/2.
   * sweep (effectiveCw=false) = (a1-a0) mod 2pi = pi/2 < pi -> largeArc=0.
   * sweepFlag = effectiveCw ? 1 : 0 = 0.
   *
   * Bottom side (mirror=true): local points get x -> -x before translate:
   * start (1,0) -> (-1,0) -> world (9,10); end (0,1) -> (0,1) -> world (10,11);
   * center (0,0) -> (0,0) -> world (10,10).
   * effectiveCw = mirror ? !cw : cw = !false = true.
   * a0 = atan2(10-10, 9-10) = atan2(0,-1) = pi; a1 = atan2(11-10,10-10) = pi/2.
   * sweep (effectiveCw=true) = (a0-a1) mod 2pi = pi/2 < pi -> largeArc=0.
   * sweepFlag = effectiveCw ? 1 : 0 = 1.
   *
   * So largeArc is 0 on both sides (same magnitude sweep), but sweepFlag
   * flips 0 -> 1, confirming effectiveCw = mirror ? !cw : cw.
   */
  function silkArcBoard(side: 'top' | 'bottom'): Board {
    const b = newBoard('silk-arc', 2);
    b.components = [
      makeComponent({
        side,
        at: { x: 10, y: 10 },
        rotation: 0,
        footprint: makeFootprint({
          silk: [{ kind: 'arc', start: { x: 1, y: 0 }, end: { x: 0, y: 1 }, center: { x: 0, y: 0 }, cw: false, width: 0.1 }],
        }),
      }),
    ];
    return b;
  }

  it('top-side component renders the silk arc with sweepFlag=0', () => {
    const svg = renderSVG(silkArcBoard('top'));
    expect(svg).toContain('A 1.0000 1.0000 0 0 0');
  });

  it('bottom-side component renders the same silk arc with the sweepFlag inverted (1)', () => {
    const svg = renderSVG(silkArcBoard('bottom'));
    expect(svg).toContain('A 1.0000 1.0000 0 0 1');
  });
});

describe('renderSVG - slotted mounting hole', () => {
  it('draws a plated slot as annulus + drill stadium polygons, not circles', () => {
    const b = newBoard('slot', 2);
    b.holes = [{ id: 'H1', at: { x: 5, y: 5 }, drill: 1, padDiameter: 2, plated: true, slotLength: 6 }];
    const svg = renderSVG(b);
    // Annulus stadium (through-pad color) and drill stadium (hole color) as polygons.
    expect(svg).toMatch(/<polygon points="[^"]*" fill="#B8B85A"\/>/);
    expect(svg).toMatch(/<polygon points="[^"]*" fill="#222"\/>/);
    // No round hole circle for this slot (a round plated hole would emit circles).
    expect(svg).not.toContain('<circle');
  });

  it('draws an unplated slot as a stroked stadium outline', () => {
    const b = newBoard('slot', 2);
    b.holes = [{ id: 'H1', at: { x: 5, y: 5 }, drill: 1, padDiameter: 1, plated: false, slotLength: 6 }];
    const svg = renderSVG(b);
    expect(svg).toMatch(/<polygon points="[^"]*" fill="none" stroke="#D0D2CD" stroke-width="0.1"\/>/);
  });
});

describe('renderSVG - countersunk hole', () => {
  const board = (): Board => {
    const b = newBoard('csk', 2);
    b.holes = [{ id: 'H1', at: { x: 5, y: 5 }, drill: 2.2, padDiameter: 2.2, plated: false, countersink: { diameter: 4.4, side: 'bottom' } }];
    return b;
  };

  it('draws the countersink as a dashed circle in its face colour, round the plain hole', () => {
    const svg = renderSVG(board());
    expect(svg).toMatch(/<circle class="countersink"[^>]* r="2\.2000" fill="none" stroke="#4D7FC4"[^>]* stroke-dasharray=/);
    expect(svg).toMatch(/<circle[^>]* r="1\.1000" fill="none" stroke="#D0D2CD"/);
  });

  it('hides the countersink with the copper layer of its face', () => {
    expect(renderSVG(board(), { layers: ['F.Cu'] })).not.toContain('class="countersink"');
    expect(renderSVG(board(), { layers: ['B.Cu'] })).toContain('class="countersink"');
  });
});

describe('renderSVG - board-level silk lines', () => {
  it('draws an F.Silk line as a stroked <line> in the silk layer color', () => {
    const b = newBoard('silk', 2);
    b.silkLines = [{ id: 'SL1', layer: 'F.Silk', start: { x: 0, y: 0 }, end: { x: 10, y: 0 }, width: 0.15 }];
    const svg = renderSVG(b);
    expect(svg).toMatch(/<line [^>]*stroke="#F2EDA1" stroke-width="0.1500" stroke-linecap="round"\/>/);
  });

  it('honors layer filtering (excluding F.Silk removes the line)', () => {
    const b = newBoard('silk', 2);
    b.silkLines = [{ id: 'SL1', layer: 'F.Silk', start: { x: 0, y: 0 }, end: { x: 10, y: 0 }, width: 0.15 }];
    const filtered = renderSVG(b, { layers: ['B.Cu', 'Edge'] });
    expect(filtered).not.toContain('#F2EDA1');
  });
});

describe('renderSVG - pour blend group', () => {
  /** 20x20 board with a filled F.Cu GND pour, one GND track and one SIG track. */
  function pourBoard(): Board {
    const b = newBoard('pour', 2);
    b.outline = [
      { type: 'line', start: { x: 0, y: 0 }, end: { x: 20, y: 0 } },
      { type: 'line', start: { x: 20, y: 0 }, end: { x: 20, y: 20 } },
      { type: 'line', start: { x: 20, y: 20 }, end: { x: 0, y: 20 } },
      { type: 'line', start: { x: 0, y: 20 }, end: { x: 0, y: 0 } },
    ];
    b.nets = [
      { name: 'GND', class: 'default', pins: [] },
      { name: 'SIG', class: 'default', pins: [] },
    ];
    b.zones = [
      {
        id: 'z1',
        layer: 'F.Cu',
        net: 'GND',
        polygon: [
          { x: 2, y: 2 },
          { x: 18, y: 2 },
          { x: 18, y: 18 },
          { x: 2, y: 18 },
        ],
        clearance: 0.3,
        minWidth: 0.25,
        thermal: { gap: 0.3, spokeWidth: 0.4 },
      },
    ];
    b.tracks = [
      { id: 'TG', layer: 'F.Cu', width: 0.777, net: 'GND', seg: { type: 'line', start: { x: 3, y: 10 }, end: { x: 17, y: 10 } } },
      { id: 'TS', layer: 'F.Cu', width: 0.888, net: 'SIG', seg: { type: 'line', start: { x: 3, y: 6 }, end: { x: 17, y: 6 } } },
    ];
    return fillAllZones(b);
  }

  it('draws the pour and its same-net tracks inside one opacity group; foreign tracks outside', () => {
    const svg = renderSVG(pourBoard());
    const gStart = svg.indexOf('<g opacity="0.55">');
    expect(gStart).toBeGreaterThan(-1);
    const gEnd = svg.indexOf('</g>', gStart);
    expect(gEnd).toBeGreaterThan(gStart);
    const gndTrack = svg.indexOf('stroke-width="0.7770"');
    const sigTrack = svg.indexOf('stroke-width="0.8880"');
    // GND track composites WITH the pour (same group -> same tint, no
    // double-darkening); the SIG track stays a full-strength element outside.
    expect(gndTrack).toBeGreaterThan(gStart);
    expect(gndTrack).toBeLessThan(gEnd);
    expect(sigTrack).toBeGreaterThan(gEnd);
  });

  it('unfilled zones keep the faint standalone polygon and no blend group', () => {
    const b = pourBoard();
    const unfilled: Board = { ...b, zones: b.zones.map((z) => ({ ...z, fill: undefined })) };
    const svg = renderSVG(unfilled);
    expect(svg).toContain('fill-opacity="0.25"');
    expect(svg).not.toContain('<g opacity="0.55">');
  });
});

describe('renderSVG - full fixture snapshot', () => {
  it('matches the recorded SVG for the fixture board', () => {
    const svg = renderSVG(fixtureBoard());
    expect(svg).toMatchInlineSnapshot(`"<svg xmlns="http://www.w3.org/2000/svg" width="1200.0000" height="1200.0000" viewBox="-2.0000 -2.0000 24.0000 24.0000"><rect x="-2.0000" y="-2.0000" width="24.0000" height="24.0000" fill="#1a1a1a"/><defs><pattern id="keepout-hatch" patternUnits="userSpaceOnUse" width="1" height="1" patternTransform="rotate(45)"><line x1="0" y1="0" x2="0" y2="1" stroke="#FF6600" stroke-width="0.2"/></pattern></defs><polygon points="2.0000,18.0000 18.0000,18.0000 18.0000,2.0000 2.0000,2.0000" fill="#4D7FC4" fill-opacity="0.25" stroke="none"/><path d="M 9.0000 8.0000 L 5.0000 8.0000" stroke="#C83434" stroke-width="0.2500" fill="none" stroke-linecap="round" stroke-linejoin="round"/><polygon points="8.5000,8.5000 9.5000,8.5000 9.5000,7.5000 8.5000,7.5000" fill="#C83434"/><polygon points="10.5000,8.5000 11.5000,8.5000 11.5000,7.5000 10.5000,7.5000" fill="#C83434"/><circle cx="5.0000" cy="8.0000" r="0.3000" fill="#B8B85A"/><circle cx="5.0000" cy="8.0000" r="0.1500" fill="#222"/><circle cx="1.0000" cy="1.0000" r="0.8000" fill="#B8B85A"/><circle cx="1.0000" cy="1.0000" r="0.4000" fill="#222"/><mask id="silkclip-F" maskUnits="userSpaceOnUse" x="-10000" y="-10000" width="20000" height="20000"><rect x="-10000" y="-10000" width="20000" height="20000" fill="white"/><path d="M0.0500 1.0000L0.0900 1.2700L0.2000 1.5100L0.3800 1.7200L0.6100 1.8600L0.8600 1.9400L1.1400 1.9400L1.3900 1.8600L1.6200 1.7200L1.8000 1.5100L1.9100 1.2700L1.9500 1.0000L1.9100 0.7300L1.8000 0.4900L1.6200 0.2800L1.3900 0.1400L1.1400 0.0600L0.8600 0.0600L0.6100 0.1400L0.3800 0.2800L0.2000 0.4900L0.0900 0.7300ZM8.3500 8.5000L8.3600 8.5600L8.3900 8.6100L8.4400 8.6400L8.5000 8.6500L9.5000 8.6500L9.5600 8.6400L9.6100 8.6100L9.6400 8.5600L9.6500 8.5000L9.6500 7.5000L9.6400 7.4400L9.6100 7.3900L9.5600 7.3600L9.5000 7.3500L8.5000 7.3500L8.4400 7.3600L8.3900 7.3900L8.3600 7.4400L8.3500 7.5000ZM10.3500 8.5000L10.3600 8.5600L10.3900 8.6100L10.4400 8.6400L10.5000 8.6500L11.5000 8.6500L11.5600 8.6400L11.6100 8.6100L11.6400 8.5600L11.6500 8.5000L11.6500 7.5000L11.6400 7.4400L11.6100 7.3900L11.5600 7.3600L11.5000 7.3500L10.5000 7.3500L10.4400 7.3600L10.3900 7.3900L10.3600 7.4400L10.3500 7.5000Z" fill="black" fill-rule="evenodd"/></mask><g mask="url(#silkclip-F)"><line x1="8.5000" y1="7.0000" x2="11.5000" y2="7.0000" stroke="#F2EDA1" stroke-width="0.1500" stroke-linecap="round"/><text x="10.0000" y="9.3000" font-family="monospace" font-size="1.0000" text-anchor="middle" dominant-baseline="central" fill="#F2EDA1">R1</text><text x="10.0000" y="15.0000" font-family="monospace" font-size="1.0000" text-anchor="middle" fill="#F2EDA1">FLAMINGO</text></g><polygon points="0.0000,20.0000 20.0000,20.0000 20.0000,0.0000 0.0000,0.0000" fill="none" stroke="#D0D2CD" stroke-width="0.1"/><polygon points="0.0000,20.0000 3.0000,20.0000 3.0000,17.0000 0.0000,17.0000" fill="url(#keepout-hatch)" fill-opacity="0.6" stroke="#FF6600" stroke-width="0.1"/></svg>"`);
  });
});
