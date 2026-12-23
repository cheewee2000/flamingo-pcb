/**
 * The real flamingo-router binary through the server's own entry points.
 * Skipped when the binary is not built (npm run build -w @flamingo/router).
 */
import { describe, it, expect } from 'vitest';
import { applyOp, fillAllZones, isFullyRouted, newBoard, padAnchor, runDRC, serializeBoard } from '@flamingo/engine';
import type { Board, Footprint, Op } from '@flamingo/engine';
import { Doc } from '../src/document.js';
import { runAutoroute } from '../src/autoroute.js';
import { defaultPathRouter, findRouterBinary, runCompleteNets } from '../src/pathrouter.js';
import type { RouteRunner } from '../src/route.js';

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
const line = (x0: number, y0: number, x1: number, y1: number) => ({ type: 'line' as const, start: { x: x0, y: y0 }, end: { x: x1, y: y1 } });
const place = (refdes: string, x: number, y: number, rotation = 0): Op => ({ op: 'placeComponent', refdes, lcsc: 'C0', footprint: R, at: { x, y }, rotation, side: 'top', fields: {} });
function run(b: Board, ...ops: Op[]): Board {
  for (const op of ops) {
    const r = applyOp(b, op);
    if (!r.ok) throw new Error(`${op.op}: ${r.error}`);
    b = r.board;
  }
  return b;
}

/**
 * 4 layers, 40 x 30. PWR: a drawn 1.5 mm rail with a loose resistor behind a
 * wall of SIG track on F.Cu, so the join needs a via, and an OTHER track on
 * In1.Cu under the obvious via spot. GND: pour on F.Cu. Six signal nets.
 */
function board(): Board {
  let b = run(
    newBoard('it', 4),
    { op: 'setOutline', outline: [line(0, 0, 40, 0), line(40, 0, 40, 30), line(40, 30, 0, 30), line(0, 30, 0, 0)] },
    place('R1', 6, 24),
    place('R2', 34, 24),
    place('R3', 20, 8),
    { op: 'connectPins', net: 'PWR', pins: ['R1.1', 'R2.1', 'R3.1'] },
    { op: 'connectPins', net: 'GND', pins: ['R1.2', 'R2.2', 'R3.2'] },
    { op: 'createNetClass', netClass: { name: 'power', trackWidth: 1.5, clearance: 0.2, viaDrill: 0.4, viaDiameter: 0.8 } },
    { op: 'assignNetClass', net: 'PWR', class: 'power' },
    { op: 'addZone', zone: { layer: 'B.Cu', net: 'GND', polygon: [{ x: 0.5, y: 0.5 }, { x: 39.5, y: 0.5 }, { x: 39.5, y: 29.5 }, { x: 0.5, y: 29.5 }], clearance: 0.3, minWidth: 0.2, thermal: { gap: 0.3, spokeWidth: 0.4 } } },
  );
  for (let i = 0; i < 6; i++) {
    b = run(b, place(`A${i}`, 5 + i * 6, 3, 90), place(`B${i}`, 5 + i * 6, 14, 90), { op: 'connectPins', net: `S${i}`, pins: [`A${i}.2`, `B${i}.1`] });
  }
  const a = padAnchor(b, 'R1.1');
  const c = padAnchor(b, 'R2.1');
  return run(
    b,
    { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(a.x, a.y, a.x, 27) } },
    { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(a.x, 27, c.x, 27) } },
    { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(c.x, 27, c.x, c.y) } },
    // a wall across the board between the rail and R3, on the top layer only
    { op: 'connectPins', net: 'WALL', pins: [] },
    { op: 'addTrack', track: { layer: 'F.Cu', width: 0.5, net: 'WALL', seg: line(1, 19, 39, 19) } },
    { op: 'addTrack', track: { layer: 'In1.Cu', width: 0.5, net: 'WALL', seg: line(19, 21, 19, 17) } },
  );
}

const noFreerouting: RouteRunner = { run: async () => Promise.reject(new Error('Freerouting should not be needed here')) };

describe.skipIf(!findRouterBinary())('flamingo-router (real binary)', () => {
  it('complete_nets joins every net, DRC-clean, and leaves drawn copper alone', async () => {
    const doc = new Doc(board());
    const drawn = doc.board.tracks.map((t) => t.id);
    const res = await runCompleteNets(doc, defaultPathRouter);
    expect(res.incomplete).toEqual([]);
    expect(isFullyRouted(doc.board)).toEqual([]);
    for (const id of drawn) expect(doc.board.tracks.some((t) => t.id === id)).toBe(true);
    // the PWR join crossed the wall, so it changed layer
    expect(doc.board.vias.some((v) => v.net === 'PWR')).toBe(true);
    const bad = runDRC(fillAllZones(doc.board)).filter((v) => ['clearance', 'copper-to-edge', 'hole-to-hole', 'keepout', 'unconnected-net'].includes(v.rule));
    expect(bad).toEqual([]);
    // GND: top-side pads, pour on the bottom layer, so each pad needed a via down into it
    expect(res.nets.find((n) => n.net === 'GND')!.status).not.toBe('incomplete');
  });

  it('gives the same board for 1 thread and for 8', async () => {
    const one = new Doc(board());
    const eight = new Doc(board());
    await runCompleteNets(one, defaultPathRouter, { threads: 1 });
    await runCompleteNets(eight, defaultPathRouter, { threads: 8 });
    expect(serializeBoard(eight.board)).toBe(serializeBoard(one.board));
  });

  it('one layer only: no vias, and what cannot be reached is reported with its nearest approach', async () => {
    const doc = new Doc(board());
    const res = await runCompleteNets(doc, defaultPathRouter, { nets: ['PWR'], layers: ['F.Cu'] });
    expect(doc.board.vias).toHaveLength(0);
    expect(res.incomplete.map((n) => n.net)).toEqual(['PWR']); // the wall has no gap on F.Cu
    const f = res.incomplete[0].failures![0];
    expect(f.reason).toBeTruthy();
    expect(f.nearest!.distance).toBeGreaterThan(0);
  });

  it('autoroute: a net with locked copper is joined by the router at class width, the rail untouched', async () => {
    const doc = new Doc(board());
    const rail = doc.board.tracks.filter((t) => t.net === 'PWR');
    const res = await runAutoroute(doc, noFreerouting, { nets: ['PWR'] }, defaultPathRouter);
    expect(res.remaining).toEqual([]);
    expect(res.lockedNets).toEqual(['PWR']);
    for (const t of rail) expect(doc.board.tracks.find((x) => x.id === t.id)).toEqual(t);
    const added = doc.board.tracks.filter((t) => t.net === 'PWR' && !t.locked);
    expect(added.length).toBeGreaterThan(0);
    // class width wherever it is not necking down to the 1 mm pad
    expect(Math.max(...added.map((t) => t.width))).toBeGreaterThanOrEqual(1);
    expect(runDRC(fillAllZones(doc.board)).filter((v) => v.rule === 'clearance')).toEqual([]);
  });
});
