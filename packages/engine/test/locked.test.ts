import { describe, it, expect } from 'vitest';
import { applyOp, newBoard, serializeBoard } from '../src/index.js';
import type { Board, Footprint, Op } from '../src/index.js';

const R: Footprint = {
  name: 'R',
  lcsc: 'C0',
  pads: [
    { number: '1', shape: 'rect', at: { x: -1, y: 0 }, rotation: 0, size: { w: 1, h: 1 }, layer: 'top' },
    { number: '2', shape: 'rect', at: { x: 1, y: 0 }, rotation: 0, size: { w: 1, h: 1 }, layer: 'top' },
  ],
  silk: [],
  courtyard: [],
};

function run(b: Board, ...ops: Op[]): Board {
  for (const op of ops) {
    const r = applyOp(b, op);
    if (!r.ok) throw new Error(`${op.op}: ${r.error}`);
    b = r.board;
  }
  return b;
}

const SETUP: Op[] = [
  { op: 'placeComponent', refdes: 'R1', lcsc: 'C0', footprint: R, at: { x: 5, y: 5 }, rotation: 0, side: 'top', fields: {} },
  { op: 'placeComponent', refdes: 'R2', lcsc: 'C0', footprint: R, at: { x: 15, y: 5 }, rotation: 0, side: 'top', fields: {} },
  { op: 'connectPins', net: 'A', pins: ['R1.1', 'R2.1'] },
  { op: 'connectPins', net: 'B', pins: ['R1.2', 'R2.2'] },
];
const line = (x0: number, y0: number, x1: number, y1: number) => ({ type: 'line' as const, start: { x: x0, y: y0 }, end: { x: x1, y: y1 } });
const DRAWN: Op[] = [
  { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'A', seg: line(4, 5, 14, 5) } },
  { op: 'addVia', via: { at: { x: 9, y: 5 }, drill: 0.4, diameter: 0.8, net: 'A' } },
];
const ROUTED: Op = {
  op: 'addTracks',
  tracks: [{ layer: 'F.Cu', width: 0.25, net: 'B', seg: line(6, 5, 6, 8) }, { layer: 'F.Cu', width: 0.25, net: 'A', seg: line(4, 5, 4, 2) }],
  vias: [{ at: { x: 6, y: 8 }, drill: 0.3, diameter: 0.6, net: 'B' }],
};

describe('locked copper', () => {
  it('addTrack / addVia lock by default; addTracks (router output) does not', () => {
    const b = run(newBoard('t', 2), ...SETUP, ...DRAWN, ROUTED);
    expect(b.tracks.map((t) => t.locked)).toEqual([true, undefined, undefined]);
    expect(b.vias.map((v) => v.locked)).toEqual([true, undefined]);
  });

  it('locked:false on addTrack / addVia opts out, locked:true on addTracks opts in', () => {
    const b = run(
      newBoard('t', 2),
      ...SETUP,
      { op: 'addTrack', track: { layer: 'F.Cu', width: 0.3, net: 'A', seg: line(0, 0, 1, 0), locked: false } },
      { op: 'addVia', via: { at: { x: 1, y: 1 }, drill: 0.3, diameter: 0.6, net: 'A', locked: false } },
      { op: 'addTracks', tracks: [{ layer: 'F.Cu', width: 0.3, net: 'A', seg: line(0, 1, 1, 1), locked: true }], vias: [] },
    );
    expect(b.tracks.map((t) => t.locked)).toEqual([undefined, true]);
    expect('locked' in b.tracks[0]).toBe(false); // absent, not false: old readers see the old shape
    expect(b.vias[0].locked).toBeUndefined();
  });

  it('unroute keeps locked copper unless includeLocked', () => {
    const b = run(newBoard('t', 2), ...SETUP, ...DRAWN, ROUTED);
    const all = run(b, { op: 'unroute' });
    expect(all.tracks).toHaveLength(1);
    expect(all.tracks[0].width).toBe(1.5);
    expect(all.vias).toHaveLength(1);
    const netA = run(b, { op: 'unroute', net: 'A' });
    expect(netA.tracks.filter((t) => t.net === 'A')).toHaveLength(1); // the drawn one
    expect(netA.tracks.filter((t) => t.net === 'B')).toHaveLength(1); // other net untouched
    const forced = run(b, { op: 'unroute', includeLocked: true });
    expect(forced.tracks).toHaveLength(0);
    expect(forced.vias).toHaveLength(0);
  });

  it('setLocked by id, by net and for the whole board', () => {
    const b = run(newBoard('t', 2), ...SETUP, ...DRAWN, ROUTED);
    const byNet = run(b, { op: 'setLocked', locked: true, nets: ['B'] });
    expect(byNet.tracks.every((t) => t.net !== 'B' || t.locked)).toBe(true);
    expect(byNet.vias.every((v) => v.locked)).toBe(true);
    expect(byNet.tracks.find((t) => t.net === 'A' && t.width === 0.25)!.locked).toBeUndefined();
    const byId = run(b, { op: 'setLocked', locked: false, ids: [b.tracks[0].id] });
    expect(byId.tracks[0].locked).toBeUndefined();
    expect(byId.vias[0].locked).toBe(true);
    const none = run(b, { op: 'setLocked', locked: false });
    expect([...none.tracks, ...none.vias].some((it) => it.locked)).toBe(false);
    expect(applyOp(b, { op: 'setLocked', locked: true, nets: ['NOPE'] }).ok).toBe(false);
    expect(applyOp(b, { op: 'setLocked', locked: true, ids: ['nope'] }).ok).toBe(false);
  });

  it('widenTracks leaves a locked track at the width it was drawn', () => {
    let b = run(newBoard('t', 2), ...SETUP, { op: 'createNetClass', netClass: { name: 'power', trackWidth: 1, clearance: 0.2, viaDrill: 0.3, viaDiameter: 0.6 } }, { op: 'assignNetClass', net: 'A', class: 'power' });
    b = run(
      b,
      { op: 'addTrack', track: { layer: 'F.Cu', width: 0.3, net: 'A', seg: line(4, 5, 14, 5) } },
      { op: 'addTracks', tracks: [{ layer: 'F.Cu', width: 0.3, net: 'A', seg: line(4, 12, 14, 12) }], vias: [] },
      { op: 'widenTracks' },
    );
    expect(b.tracks.find((t) => t.locked)!.width).toBe(0.3);
    expect(b.tracks.filter((t) => !t.locked).some((t) => t.width === 1)).toBe(true);
  });

  it('a board without the flag still parses and unroutes as before', () => {
    const b = run(newBoard('t', 2), ...SETUP, ROUTED);
    expect(JSON.stringify(b)).not.toContain('locked');
    expect(run(b, { op: 'unroute' }).tracks).toHaveLength(0);
  });

  it('unroute with a region removes only what passes through the rectangle', () => {
    const b = run(newBoard('t', 2), ...SETUP, ROUTED, { op: 'addTracks', tracks: [{ layer: 'B.Cu', width: 0.25, net: 'B', seg: line(0, 20, 30, 20) }, { layer: 'B.Cu', width: 0.25, net: 'B', seg: line(0, 0, 30, 30) }], vias: [] });
    const r = run(b, { op: 'unroute', region: { x0: 10, y0: 9, x1: 12, y1: 12 } });
    // only the diagonal crosses (11,11); the x=6 stubs, the y=20 run and the via at (6,8) stay
    expect(r.tracks).toHaveLength(3);
    expect(r.vias).toHaveLength(1);
    const v = run(b, { op: 'unroute', net: 'B', region: { x0: 5, y0: 7, x1: 7, y1: 9 } });
    expect(v.vias).toHaveLength(0);
    expect(v.tracks.filter((t) => t.net === 'A')).toHaveLength(1);
  });
});

describe('item ids', () => {
  it('the same ops give the same board, byte for byte', () => {
    const ops = [...SETUP, ...DRAWN, ROUTED, { op: 'addHole', hole: { at: { x: 1, y: 1 }, drill: 1, padDiameter: 1, plated: false } } as Op, { op: 'widenTracks' } as Op];
    const a = serializeBoard(run(newBoard('t', 2), ...ops));
    const b = serializeBoard(run(newBoard('t', 2), ...ops));
    expect(a).toBe(b);
  });

  it('identical items still get distinct ids', () => {
    const t: Op = { op: 'addTrack', track: { layer: 'F.Cu', width: 0.3, net: 'A', seg: line(0, 0, 1, 0) } };
    const b = run(newBoard('t', 2), ...SETUP, t, t, { op: 'addTracks', tracks: [t.track, t.track], vias: [] });
    expect(new Set(b.tracks.map((x) => x.id)).size).toBe(4);
  });
});
