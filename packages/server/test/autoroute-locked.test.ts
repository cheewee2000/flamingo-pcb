/**
 * Regression tests for how the autoroute pipeline treats copper that is
 * already there. Each "problem N" block reproduces one failure seen on a
 * generator-built 4-layer board, on a small fixture, with stand-in routers:
 * the Freerouting stand-in records the DSN it is given and returns an SES
 * with no wires; the path-router stand-in records its request and lays a
 * straight track.
 */
import { describe, it, expect } from 'vitest';
import { applyOp, fillAllZones, isFullyRouted, newBoard, padAnchor, ratsnest, runDRC } from '@flamingo/engine';
import type { Board, Footprint, Op, Track } from '@flamingo/engine';
import { Doc } from '../src/document.js';
import { runAutoroute } from '../src/autoroute.js';
import { startServer } from '../src/http.js';
import type { RouteRunner } from '../src/route.js';
import type { PathRouter, PathRouterRequest } from '../src/pathrouter.js';
import { runCompleteNets } from '../src/pathrouter.js';

const EMPTY_SES = '(session route.ses (routes (resolution um 1)))';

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

const line = (x0: number, y0: number, x1: number, y1: number) => ({ type: 'line' as const, start: { x: x0, y: y0 }, end: { x: x1, y: y1 } });
const place = (refdes: string, x: number, y: number): Op => ({ op: 'placeComponent', refdes, lcsc: 'C0', footprint: R, at: { x, y }, rotation: 0, side: 'top', fields: {} });
const rect = (w: number, h: number) => [line(0, 0, w, 0), line(w, 0, w, h), line(w, h, 0, h), line(0, h, 0, 0)];
const ring = (w: number, h: number, m = 0.5) => [{ x: m, y: m }, { x: w - m, y: m }, { x: w - m, y: h - m }, { x: m, y: h - m }];
const zone = (layer: 'F.Cu' | 'B.Cu', w: number, h: number): Op => ({
  op: 'addZone',
  zone: { layer, net: 'GND', polygon: ring(w, h), clearance: 0.3, minWidth: 0.2, thermal: { gap: 0.3, spokeWidth: 0.4 } },
});

/** Freerouting stand-in: remembers every DSN, routes nothing. */
function recordingRunner(): RouteRunner & { dsns: string[] } {
  const dsns: string[] = [];
  return { dsns, run: async (dsn) => (dsns.push(dsn), EMPTY_SES) };
}
/**
 * Freerouting stand-in that lays a straight F.Cu wire for EVERY net the DSN
 * declares (exportDSN declares all of them, so that protected wiring keeps
 * its class rules): the pipeline must import only the nets it was asked for.
 */
function eagerRunner(): RouteRunner & { calls: number } {
  const self = {
    calls: 0,
    run: async (dsn: string) => {
      self.calls++;
      const nets = [...dsn.matchAll(/^ {4}\(net "?([^\s")]+)"? \(pins/gm)].map((m) => m[1]);
      const wires = nets.map((n, i) => `(net ${n} (wire (path F.Cu 250 1000 ${1000 + i * 1000} 2000 ${1000 + i * 1000}) (type route)))`).join('\n');
      return `(session route.ses (routes (resolution um 1) (network_out ${wires})))`;
    },
  };
  return self;
}

/** Path-router stand-in: joins the first two pad groups of each net with one straight F.Cu track. */
function straightJoiner(): PathRouter & { calls: { board: Board; req: PathRouterRequest }[] } {
  const calls: { board: Board; req: PathRouterRequest }[] = [];
  return {
    calls,
    unavailable: () => null,
    run: async (board, req) => {
      calls.push({ board, req });
      const tracks: Omit<Track, 'id'>[] = [];
      for (const name of req.nets) {
        const left = isFullyRouted(board).find((r) => r.net === name);
        if (!left) continue;
        const rats = ratsnest(board).filter((l) => l.net === name);
        const cls = board.netClasses.find((c) => c.name === board.nets.find((n) => n.name === name)!.class)!;
        for (const l of rats) tracks.push({ layer: 'F.Cu', width: req.width ?? cls.trackWidth, net: name, seg: { type: 'line', start: l.from, end: l.to } });
      }
      return { tracks, vias: [], nets: req.nets.map((net) => ({ net, status: 'complete' as const, joins: 1 })) };
    },
  };
}

describe('problem 1: a net joined only through its pour is routed', () => {
  // GND: two pads far apart, joined by the F.Cu pour and nothing else, plus a
  // drawn (locked) return via. SIG is a plain split net.
  function board(): Board {
    return run(
      newBoard('p1', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      { op: 'connectPins', net: 'GND', pins: ['R1.1', 'R2.1'] },
      { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] },
      zone('F.Cu', 30, 20),
      zone('B.Cu', 30, 20),
      { op: 'addVia', via: { at: { x: 15, y: 4 }, drill: 0.4, diameter: 0.8, net: 'GND' } },
    );
  }

  it('GND gets no tracks, and its drawn via survives a whole-board route', async () => {
    const doc = new Doc(board());
    const viaId = doc.board.vias[0].id;
    const fr = eagerRunner();
    const res = await runAutoroute(doc, fr);
    expect(fr.calls).toBeGreaterThan(0);
    expect(doc.board.tracks.filter((t) => t.net === 'GND')).toEqual([]); // whatever the router returned for it
    expect(doc.board.tracks.filter((t) => t.net === 'SIG').length).toBeGreaterThan(0);
    expect(doc.board.vias.map((v) => v.id)).toContain(viaId);
    expect(res.remaining.map((r) => r.net)).toEqual(['SIG']); // GND is routed: its pour joins it
  });

  it('with no locked copper either: GND is reported as joined through its pour', async () => {
    const b = board();
    b.vias = [];
    const doc = new Doc(b);
    const res = await runAutoroute(doc, eagerRunner());
    expect(doc.board.tracks.filter((t) => t.net === 'GND')).toEqual([]);
    expect(res.pourJoined).toEqual(['GND']);
  });

  it('agrees with the DRC unconnected check on the filled board', async () => {
    const doc = new Doc(board());
    const res = await runAutoroute(doc, recordingRunner());
    const drc = runDRC(fillAllZones(doc.board)).filter((v) => v.rule === 'unconnected-net').flatMap((v) => v.items);
    expect(res.remaining.map((r) => r.net).sort()).toEqual(drc.sort());
  });
});

describe('no path router: a net whose pour the new tracks cut', () => {
  // GND is joined by its F.Cu pour alone. The stand-in's SIG wire runs right
  // across the board and cuts that pour in two.
  function board(): Board {
    return run(
      newBoard('cut', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      { op: 'connectPins', net: 'GND', pins: ['R1.1', 'R2.1'] },
      { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] },
      zone('F.Cu', 30, 20),
    );
  }
  const SES =
    '(session route.ses (routes (resolution um 1) (network_out ' +
    '(net SIG (wire (path F.Cu 250 15000 0 15000 20000) (type route))) ' +
    '(net GND (wire (path F.Cu 250 5000 10000 23000 10000) (type route))))))';

  it('goes to Freerouting once it is split', async () => {
    const doc = new Doc(board());
    const fr = { calls: 0, run: async () => (fr.calls++, SES) };
    const res = await runAutoroute(doc, fr, { stitch: false });
    expect(res.pourJoined).toEqual(['GND']); // not asked for at first: its pour joined it
    expect(fr.calls).toBe(2); // SIG first; then GND, which SIG's wire split
    expect(doc.board.tracks.filter((t) => t.net === 'GND')).toHaveLength(1);
    expect(res.remaining.map((r) => r.net)).toEqual(['SIG']); // the stand-in's SIG wire joins nothing
  });

  it('is left split, and reported, with finish: false', async () => {
    const doc = new Doc(board());
    const fr = { calls: 0, run: async () => (fr.calls++, SES) };
    const res = await runAutoroute(doc, fr, { stitch: false, finish: false });
    expect(fr.calls).toBe(1);
    expect(res.remaining.map((r) => r.net).sort()).toEqual(['GND', 'SIG']);
  });
});

describe('problem 2: a drawn rail with one loose pad keeps its copper', () => {
  // PWR (class power, 1.5 mm): a drawn 1.5 mm rail R1.1 -> R2.1 and a loose
  // feedback resistor pad R3.1.
  function board(): Board {
    let b = run(
      newBoard('p2', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      place('R3', 16, 15),
      { op: 'connectPins', net: 'PWR', pins: ['R1.1', 'R2.1', 'R3.1'] },
      { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] },
      { op: 'createNetClass', netClass: { name: 'power', trackWidth: 1.5, clearance: 0.2, viaDrill: 0.4, viaDiameter: 0.8 } },
      { op: 'assignNetClass', net: 'PWR', class: 'power' },
    );
    const a = padAnchor(b, 'R1.1');
    const c = padAnchor(b, 'R2.1');
    b = run(
      b,
      { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(a.x, a.y, a.x, 6) } },
      { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(a.x, 6, c.x, 6) } },
      { op: 'addTrack', track: { layer: 'F.Cu', width: 1.5, net: 'PWR', seg: line(c.x, 6, c.x, c.y) } },
    );
    return b;
  }

  it('the rail is never ripped up; only the missing connection is routed, at class width, by the path router', async () => {
    const doc = new Doc(board());
    const rail = doc.board.tracks.map((t) => ({ id: t.id, width: t.width, seg: t.seg }));
    const fr = recordingRunner();
    const pr = straightJoiner();
    const res = await runAutoroute(doc, fr, { nets: ['PWR'] }, pr);

    expect(fr.dsns).toEqual([]); // Freerouting never saw the net
    expect(pr.calls).toHaveLength(1);
    expect(pr.calls[0].req.nets).toEqual(['PWR']);
    expect(pr.calls[0].req.width).toBeUndefined(); // class width, not an escape width
    for (const t of rail) {
      const now = doc.board.tracks.find((x) => x.id === t.id);
      expect(now).toBeDefined();
      expect(now!.width).toBe(1.5);
      expect(now!.seg).toEqual(t.seg);
      expect(now!.locked).toBe(true);
    }
    const added = doc.board.tracks.filter((t) => !rail.some((r) => r.id === t.id));
    expect(added).toHaveLength(1);
    expect(added[0].width).toBe(1.5);
    expect(added[0].locked).toBeUndefined();
    expect(res.lockedNets).toEqual(['PWR']);
    expect(res.remaining).toEqual([]);
  });

  it('in a whole-board route the rail is protected wiring, not a net to route', async () => {
    const doc = new Doc(board());
    const fr = recordingRunner();
    await runAutoroute(doc, fr, {}, straightJoiner());
    for (const dsn of fr.dsns) {
      expect(dsn).toMatch(/\(wire \(path F\.Cu 1500 .*\(net "?PWR"?\) \(type protect\)/);
    }
    expect(doc.board.tracks.filter((t) => t.net === 'PWR' && t.width === 1.5 && t.locked)).toHaveLength(3);
  });

  it('without a path router Freerouting gets the net, with the rail as protected wiring', async () => {
    for (const join of [undefined, { unavailable: () => 'not built', run: async () => { throw new Error('must not run'); } } satisfies PathRouter]) {
      const doc = new Doc(board());
      const before = doc.board;
      const fr = recordingRunner();
      const res = await runAutoroute(doc, fr, { nets: ['PWR'] }, join);
      expect(fr.dsns).toHaveLength(1); // asked once; no escape-width retry, which would need a rip-up
      expect(fr.dsns[0]).toMatch(/\(wire \(path F\.Cu 1500 .*\(net "?PWR"?\) \(type protect\)/);
      expect(doc.board.tracks).toEqual(before.tracks); // the stand-in routed nothing; the rail is untouched
      expect(res.remaining).toEqual([{ net: 'PWR', unconnected: 1 }]);
      expect(res.notes).toHaveLength(2); // who routed it and why, and what is left
      expect(res.notes.join(' ')).toContain(join ? 'not built' : 'no path router is configured');
    }
  });

  it('without a path router the missing connection Freerouting lays is kept next to the rail', async () => {
    const doc = new Doc(board());
    const rail = doc.board.tracks.map((t) => t.id);
    const a = padAnchor(doc.board, 'R3.1');
    const um = (n: number) => Math.round(n * 1000);
    // Echoes nothing of the rail; joins R3.1 straight down onto it.
    const fr: RouteRunner = {
      run: async () => `(session route.ses (routes (resolution um 1) (network_out (net PWR (wire (path F.Cu 1500 ${um(a.x)} ${um(a.y)} ${um(a.x)} 6000) (type route))))))`,
    };
    const res = await runAutoroute(doc, fr, { nets: ['PWR'] });
    expect(res.remaining).toEqual([]);
    expect(doc.board.tracks.filter((t) => rail.includes(t.id) && t.locked)).toHaveLength(3);
    expect(doc.board.tracks).toHaveLength(4);
    expect(res.lockedNets).toEqual(['PWR']);
  });

  it('without a path router one hand-drawn stub does not stop a whole-board route', async () => {
    const b = run(
      newBoard('stub', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      { op: 'connectPins', net: 'NET1', pins: ['R1.2', 'R2.1'] },
      { op: 'addTrack', track: { layer: 'F.Cu', width: 0.25, net: 'NET1', seg: line(7, 10, 10, 10) } },
    );
    const doc = new Doc(b);
    const stub = doc.board.tracks[0]!;
    const fr: RouteRunner & { calls: number } = {
      calls: 0,
      run: async () => (fr.calls++, '(session route.ses (routes (resolution um 1) (network_out (net NET1 (wire (path F.Cu 250 10000 10000 23000 10000) (type route))))))'),
    };
    const res = await runAutoroute(doc, fr, {});
    expect(fr.calls).toBe(1);
    expect(res.remaining).toEqual([]);
    expect(doc.board.tracks.find((t) => t.id === stub.id)).toEqual(stub);
  });

  it('rerouting the net again replaces only the router-laid join', async () => {
    const doc = new Doc(board());
    const pr = straightJoiner();
    await runAutoroute(doc, recordingRunner(), { nets: ['PWR'] }, pr);
    const first = doc.board.tracks.map((t) => t.id).sort();
    await runAutoroute(doc, recordingRunner(), { nets: ['PWR'] }, pr);
    expect(doc.board.tracks.map((t) => t.id).sort()).toEqual(first); // same copper, same ids
    expect(doc.board.tracks.filter((t) => t.locked)).toHaveLength(3);
  });
});

describe('problem 3: a call touches only the nets it names', () => {
  // A and B are both split and both in a 0.5 mm class, so both would qualify
  // for the escape-width retry. B has a routed (unlocked) stub.
  function board(): Board {
    return run(
      newBoard('p3', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 6),
      place('R2', 24, 6),
      place('R3', 6, 14),
      place('R4', 24, 14),
      { op: 'connectPins', net: 'A', pins: ['R1.1', 'R2.1'] },
      { op: 'connectPins', net: 'B', pins: ['R3.1', 'R4.1'] },
      { op: 'createNetClass', netClass: { name: 'power', trackWidth: 0.5, clearance: 0.2, viaDrill: 0.3, viaDiameter: 0.6 } },
      { op: 'assignNetClass', net: 'A', class: 'power' },
      { op: 'assignNetClass', net: 'B', class: 'power' },
      { op: 'addTracks', tracks: [{ layer: 'F.Cu', width: 0.5, net: 'B', seg: line(5, 14, 12, 14) }], vias: [{ at: { x: 12, y: 14 }, drill: 0.3, diameter: 0.6, net: 'B' }] },
    );
  }

  it('the retry re-routes A only; B keeps its copper and is never handed to the router', async () => {
    const doc = new Doc(board());
    const bCopper = { tracks: doc.board.tracks.filter((t) => t.net === 'B'), vias: doc.board.vias.filter((v) => v.net === 'B') };
    const fr = eagerRunner(); // returns wires for B too, in both passes
    const res = await runAutoroute(doc, fr, { nets: ['A'], finish: false });
    expect(fr.calls).toBe(2); // first pass, then the escape-width retry
    expect(res.retriedThin).toEqual(['A']);
    expect(doc.board.tracks.filter((t) => t.net === 'A').length).toBeGreaterThan(0);
    expect(doc.board.tracks.filter((t) => t.net === 'B')).toEqual(bCopper.tracks);
    expect(doc.board.vias.filter((v) => v.net === 'B')).toEqual(bCopper.vias);
    expect(res.remaining).toEqual([{ net: 'A', unconnected: 1 }]); // B is split too, but it is not this call's business
  });

  it('rerouteOnly.nets behaves the same way', async () => {
    const doc = new Doc(board());
    await runAutoroute(doc, eagerRunner(), { rerouteOnly: { nets: ['A'] } });
    expect(doc.board.tracks.filter((t) => t.net === 'B')).toHaveLength(1);
  });
});

describe('problem 4: stitching vias clear every layer they pass through', () => {
  // 4 layers. An F.Cu wall of SIG splits the top GND pour; the right half is
  // orphaned and wants a via down to the B.Cu pour. Under it, on In1.Cu, runs
  // a comb of SIG tracks with one slot (around y = 4) a via fits through.
  function board(): Board {
    const b = newBoard('p4', 4);
    b.outline = rect(40, 20);
    b.components = [
      {
        refdes: 'J1',
        lcsc: 'C0',
        footprint: { name: 'th', lcsc: 'C0', pads: [{ number: '1', shape: 'circle', at: { x: 0, y: 0 }, rotation: 0, size: { w: 2, h: 2 }, layer: 'through', drill: { diameter: 1, plated: true } }], silk: [], courtyard: [] },
        at: { x: 5, y: 10 },
        rotation: 0,
        side: 'top',
        fields: {},
      },
    ];
    b.nets = [
      { name: 'GND', class: 'default', pins: ['J1.1'] },
      { name: 'SIG', class: 'default', pins: [] },
    ];
    b.tracks = [{ id: 'wall', net: 'SIG', layer: 'F.Cu', width: 0.5, seg: line(20, -1, 20, 21) }];
    for (let y = 2; y <= 18; y += 2) {
      if (y !== 4) b.tracks.push({ id: `in1-${y}`, net: 'SIG', layer: 'In1.Cu', width: 1, seg: line(20, y, 40, y) });
    }
    const z = { clearance: 0.3, minWidth: 0.2, thermal: { gap: 0.3, spokeWidth: 0.4 } };
    b.zones = [
      { id: 'zt', layer: 'F.Cu', net: 'GND', polygon: ring(40, 20, 1), ...z },
      { id: 'zb', layer: 'B.Cu', net: 'GND', polygon: ring(40, 20, 1), ...z },
    ];
    return b;
  }

  it('the via autoroute plants passes DRC clearance on the inner layer', async () => {
    const doc = new Doc(board());
    const res = await runAutoroute(doc, recordingRunner());
    expect(res.stitchedVias).toBe(1);
    const via = doc.board.vias[0];
    expect(via.net).toBe('GND');
    expect(via.at.y).toBeGreaterThan(3);
    expect(via.at.y).toBeLessThan(5);
    const clearance = runDRC(fillAllZones(doc.board)).filter((v) => v.rule === 'clearance');
    expect(clearance).toEqual([]);
  });

});

describe('problem 5: the ratsnest counts pours', () => {
  function board(): Board {
    return run(
      newBoard('p5', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      { op: 'connectPins', net: 'GND', pins: ['R1.1', 'R2.1'] },
      { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] },
      zone('F.Cu', 30, 20),
    );
  }

  it('the ratsnest and GET /api/drc agree on which nets are unconnected', async () => {
    const doc = new Doc(board());
    const srv = await startServer(doc, 0, { routeRunner: recordingRunner() });
    try {
      const rats = ratsnest(doc.board);
      const drc = (await (await fetch(`http://localhost:${srv.port}/api/drc`)).json()) as { violations: { rule: string; items: string[] }[] };
      const unconnected = drc.violations.filter((v) => v.rule === 'unconnected-net').flatMap((v) => v.items);
      expect(rats.map((l) => l.net)).toEqual(['SIG']);
      expect(unconnected).toEqual(['SIG']);
    } finally {
      await srv.close();
    }
  });
});

describe('rerouteOnly with a region', () => {
  // SIG is fully routed R1.2 -> R2.2 in three unlocked pieces; only the middle
  // one passes through the rectangle.
  function board(): Board {
    const b0 = run(newBoard('ro', 2), { op: 'setOutline', outline: rect(30, 20) }, place('R1', 6, 10), place('R2', 24, 10), place('R3', 6, 16), place('R4', 24, 16), { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] }, { op: 'connectPins', net: 'OTHER', pins: ['R3.2', 'R4.2'] });
    const a = padAnchor(b0, 'R1.2');
    const c = padAnchor(b0, 'R2.2');
    const o1 = padAnchor(b0, 'R3.2');
    const o2 = padAnchor(b0, 'R4.2');
    return run(b0, {
      op: 'addTracks',
      tracks: [
        { layer: 'F.Cu', width: 0.25, net: 'SIG', seg: line(a.x, a.y, 12, a.y) },
        { layer: 'F.Cu', width: 0.25, net: 'SIG', seg: line(12, a.y, 18, a.y) },
        { layer: 'F.Cu', width: 0.25, net: 'SIG', seg: line(18, a.y, c.x, c.y) },
        { layer: 'F.Cu', width: 0.25, net: 'OTHER', seg: line(o1.x, o1.y, o2.x, o2.y) },
      ],
      vias: [],
    });
  }

  it('rips up only what is inside, keeps the rest in place, and rejoins with the path router', async () => {
    const doc = new Doc(board());
    const before = doc.board.tracks;
    const fr = recordingRunner();
    const pr = straightJoiner();
    const res = await runAutoroute(doc, fr, { rerouteOnly: { region: { x0: 14, y0: 8, x1: 16, y1: 12 } } }, pr);
    expect(fr.dsns).toEqual([]); // the rest of SIG is fixed, so this is a join, not a Freerouting job
    expect(pr.calls[0].req.nets).toEqual(['SIG']);
    const ids = doc.board.tracks.map((t) => t.id);
    expect(ids).toContain(before[0].id);
    expect(ids).not.toContain(before[1].id);
    expect(ids).toContain(before[2].id);
    expect(ids).toContain(before[3].id); // OTHER does not pass through the rectangle
    expect(res.remaining).toEqual([]);
    expect(res.routedCount).toBe(1);
  });
});

describe('a failed route leaves the board as it was', () => {
  it('nothing is unrouted when Freerouting throws (a timeout, say)', async () => {
    const b = run(newBoard('f', 2), { op: 'setOutline', outline: rect(30, 20) }, place('R1', 6, 10), place('R2', 24, 10), { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] }, { op: 'addTracks', tracks: [{ layer: 'F.Cu', width: 0.25, net: 'SIG', seg: line(7, 10, 12, 10) }], vias: [] });
    const doc = new Doc(b);
    const boom: RouteRunner = { run: async () => Promise.reject(new Error('Freerouting was stopped after 1 s (timeout)')) };
    await expect(runAutoroute(doc, boom)).rejects.toThrow(/timeout/);
    expect(doc.board).toBe(b);
  });

  it('a successful route is one undo step', async () => {
    const b = run(newBoard('f', 2), { op: 'setOutline', outline: rect(30, 20) }, place('R1', 6, 10), place('R2', 24, 10), { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] }, { op: 'addTracks', tracks: [{ layer: 'F.Cu', width: 0.25, net: 'SIG', seg: line(7, 10, 12, 10) }], vias: [] });
    const doc = new Doc(b);
    await runAutoroute(doc, recordingRunner());
    expect(doc.board.tracks).toHaveLength(0);
    expect(doc.undo()).toBe(b);
  });
});

describe('complete_nets', () => {
  function board(): Board {
    return run(newBoard('c', 2), { op: 'setOutline', outline: rect(30, 20) }, place('R1', 6, 10), place('R2', 24, 10), { op: 'connectPins', net: 'GND', pins: ['R1.1', 'R2.1'] }, { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] }, zone('F.Cu', 30, 20));
  }

  it('hands the router a board with its pours filled, and applies the copper as router output', async () => {
    const doc = new Doc(board());
    const pr = straightJoiner();
    const res = await runCompleteNets(doc, pr, { nets: ['SIG', 'GND'], layers: ['F.Cu'], width: 0.3 });
    expect(pr.calls[0].board.zones.every((z) => (z.fill?.length ?? 0) > 0)).toBe(true);
    expect(pr.calls[0].req).toMatchObject({ nets: ['SIG', 'GND'], layers: ['F.Cu'], width: 0.3 });
    expect(res.tracksAdded).toBe(1); // SIG; GND is already joined by its pour
    expect(doc.board.tracks[0]).toMatchObject({ net: 'SIG', width: 0.3 });
    expect(doc.board.tracks[0].locked).toBeUndefined();
    expect(doc.board.zones.every((z) => !z.fill)).toBe(true); // the live board stays unfilled
  });

  it('lock: true locks what it lays; unknown nets are an error', async () => {
    const doc = new Doc(board());
    await runCompleteNets(doc, straightJoiner(), { nets: ['SIG'], lock: true });
    expect(doc.board.tracks[0].locked).toBe(true);
    await expect(runCompleteNets(doc, straightJoiner(), { nets: ['NOPE'] })).rejects.toThrow(/Unknown net/);
  });

  it('POST /api/complete and the complete_nets reply report what could not be joined', async () => {
    const failing: PathRouter = {
      unavailable: () => null,
      run: async (_b, req) => ({
        tracks: [],
        vias: [],
        nets: req.nets.map((net) => ({ net, status: 'incomplete' as const, failures: [{ pin: 'R2.2', reason: 'no-path', detail: 'walled in', nearest: { x: 20, y: 10, layer: 'F.Cu', distance: 1.5 } }] })),
      }),
    };
    const srv = await startServer(new Doc(board()), 0, { routeRunner: recordingRunner(), pathRouter: failing });
    try {
      const res = await fetch(`http://localhost:${srv.port}/api/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nets: ['SIG'] }) });
      const body = await res.json();
      expect(body.ok).toBe(true);
      expect(body.complete).toBe(false);
      expect(body.incomplete[0].failures[0].nearest.distance).toBe(1.5);
      const bad = await fetch(`http://localhost:${srv.port}/api/complete`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ nets: 'SIG' }) });
      expect(bad.status).toBe(400);
    } finally {
      await srv.close();
    }
  });
});

describe('complete_nets goes back over poured nets after laying copper', () => {
  it('asks again for the requested nets that have a pour, and commits one undo step', async () => {
    const b = run(
      newBoard('rounds', 2),
      { op: 'setOutline', outline: rect(30, 20) },
      place('R1', 6, 10),
      place('R2', 24, 10),
      { op: 'connectPins', net: 'GND', pins: ['R1.1', 'R2.1'] },
      { op: 'connectPins', net: 'SIG', pins: ['R1.2', 'R2.2'] },
      zone('F.Cu', 30, 20),
    );
    const doc = new Doc(b);
    const asked: string[][] = [];
    const router: PathRouter = {
      unavailable: () => null,
      run: async (_board, req) => {
        asked.push([...req.nets]);
        const first = asked.length === 1;
        return {
          tracks: first ? [{ layer: 'B.Cu', width: 0.25, net: 'SIG', seg: line(7, 10, 25, 10) }] : [],
          vias: [],
          nets: req.nets.map((net) => ({ net, status: first && net === 'SIG' ? ('complete' as const) : ('already-complete' as const), joins: first && net === 'SIG' ? 1 : 0 })),
        };
      },
    };
    const res = await runCompleteNets(doc, router, { nets: ['SIG', 'GND'] });
    expect(asked).toEqual([['SIG', 'GND'], ['GND']]);
    expect(res.tracksAdded).toBe(1);
    expect(res.nets.find((n) => n.net === 'SIG')?.status).toBe('complete');
    expect(doc.undo()).not.toBeNull();
    expect(doc.board.tracks).toHaveLength(0);
    expect(doc.undo()).toBeNull();
  });
});
