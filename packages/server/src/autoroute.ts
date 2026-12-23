/**
 * Shared autoroute pipeline.
 *
 * Both the MCP `autoroute` tool and the UI's "Lock & Route" button (POST
 * /api/route) drive this one function, so the two entry points cannot drift.
 *
 * What it will and will not touch:
 *  - Only the nets named in the call (all nets when none are named). Every
 *    other net's copper is an obstacle and nothing more, in every stage.
 *  - Never locked copper (Track.locked / Via.locked: anything drawn through
 *    add_track / add_via, or locked later). A net that carries locked copper
 *    gets nothing from Freerouting (the DSN declares every net so protected
 *    wiring keeps its class rules, but only the routed nets' copper is
 *    imported): only its missing connections are routed, at the net class
 *    width, by the native path router. (When the path router is not
 *    available, Freerouting routes those connections instead, with the locked
 *    copper as protected wiring -- it is still never ripped up.)
 *  - Never a net its pour already joins: "is this net routed?" counts filled
 *    pours everywhere, the same answer DRC's unconnected check gives.
 *
 * Stages: rip up the unlocked copper of the target nets -> join locked nets
 * (path router) -> Freerouting for the rest -> escape-width retry of what
 * Freerouting left split -> path router for whatever is still split -> widen
 * -> pour stitching. The pipeline works on its own copy of the board and
 * commits once at the end: a failure anywhere (a Freerouting timeout, say)
 * leaves the document exactly as it was, and a success is one undo step.
 *
 * Concurrency: the routers can run for minutes, so only one run per Doc is
 * allowed at a time, and a board edit that lands while a router is out (every
 * doc.apply swaps in a new board object, so an identity check detects it)
 * aborts the run instead of committing routes made against stale geometry.
 */

import type { Board, Op, OpError, Region } from '@flamingo/engine';
import { applyOp, connectedGroups, planZoneStitching, pointInRegion, padAnchor, RULESETS, withPourFills } from '@flamingo/engine';
import { exportDSN, importSES } from '@flamingo/fab';
import type { Doc } from './document.js';
import type { RouteProgress, RouteRunner } from './route.js';
import type { PathRouter, PathRouterNetResult } from './pathrouter.js';

/**
 * Which freerouting invocation a progress event came from. `runAutoroute` calls
 * the router up to twice: `route` is the initial full-width pass; `retry` is the
 * escape-width re-route of the nets that stayed split after the first pass (the
 * widen/stitch steps in between don't call the router).
 */
export type RouteStage = 'route' | 'retry';

/** Broadcastable route status (one `running` per progress event, one terminal `done`/`failed`). */
export interface RouteStatus {
  state: 'running' | 'done' | 'failed';
  stage?: RouteStage;
  pass?: number;
  unrouted?: number;
  score?: number;
  message?: string;
}

export interface AutorouteOptions {
  /** Route only these nets (existing routes on other nets stay as obstacles). Omit to route the whole board. */
  nets?: string[];
  /**
   * Keep the target nets' existing tracks/vias instead of unrouting them
   * first, locked or not: Freerouting gets them as protected wiring and adds
   * what is missing. With no nets named, that is every net.
   */
  keepExisting?: boolean;
  /** Max autorouter passes (Freerouting default is used when omitted). */
  passes?: number;
  /** Stop Freerouting after this long, ms (default FLAMINGO_ROUTE_TIMEOUT_MS, else 300000). A timeout is an error; nothing is applied. */
  timeoutMs?: number;
  /** Freerouting worker threads (default: the runner's, which is the deterministic setting). */
  threads?: number;
  /**
   * Reroute part of the board with the rest locked for this call. `nets`:
   * rip up and reroute just those nets. `region`: rip up only the (unlocked)
   * copper inside the rectangle and rejoin the nets it belonged to; their
   * copper outside the rectangle stays exactly where it is. Both: only those
   * nets' copper inside the rectangle.
   */
  rerouteOnly?: { nets?: string[]; region?: Region };
  /** Finish nets Freerouting left split with the path router (default true). */
  finish?: boolean;
  /** Stitch orphaned pour islands at the end (default true). */
  stitch?: boolean;
  /** Path-router time limit per stage, ms (default 60000). */
  joinTimeLimitMs?: number;
  /** Live progress from freerouting, tagged with which run (route / retry) produced it. */
  onProgress?: (stage: RouteStage, ev: RouteProgress) => void;
  /** A line for each pipeline stage as it starts. */
  onStage?: (message: string) => void;
}

type RunOpts = NonNullable<Parameters<RouteRunner['run']>[1]> & { timeoutMs?: number; threads?: number };

/** Build the per-run RouteRunner options, forwarding progress tagged with `stage`. */
function runOpts(opts: AutorouteOptions, stage: RouteStage): RunOpts | undefined {
  const out: RunOpts = {};
  if (opts.passes !== undefined) out.passes = opts.passes;
  if (opts.timeoutMs !== undefined) out.timeoutMs = opts.timeoutMs;
  if (opts.threads !== undefined) out.threads = opts.threads;
  if (opts.onProgress) out.onProgress = (ev) => opts.onProgress!(stage, ev);
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface AutorouteResult {
  /** Number of nets this run was asked to route. */
  routedCount: number;
  tracksAdded: number;
  viasAdded: number;
  /** Target nets still split across >1 island after routing, pours counted (empty => fully routed). */
  remaining: { net: string; unconnected: number }[];
  /** Nets re-routed at escape width after failing at full class width. */
  retriedThin: string[];
  /** Tracks fattened back toward class width by the post-route widen pass. */
  widened: number;
  /** Stitching vias added to reconnect orphaned pour islands (step 8). */
  stitchedVias: number;
  /** Orphan islands (≥2mm²) no safe stitching spot could reconnect. */
  unstitchedIslands: { layer: string; net: string; area: number; at: { x: number; y: number } }[];
  /** Nets with locked copper: left in place, only their missing connections routed. */
  lockedNets: string[];
  /** Nets the path router finished (locked nets joined, or Freerouting leftovers). */
  joinedNets: string[];
  /** Nets skipped because their pour already joins every pad. */
  pourJoined: string[];
  /** What the path router could not finish, with its reasons and nearest approach. */
  joinFailures: PathRouterNetResult[];
  /** Anything the caller should know (path router not built, ...). */
  notes: string[];
}

/**
 * Of `names`, the nets still split on `board`, pours counted. Filling the
 * pours takes seconds on a large board, so it is done only when some net is
 * split without them.
 */
export function splitNets(board: Board, names: Iterable<string>): { net: string; unconnected: number }[] {
  const want = new Set(names);
  const nets = board.nets.filter((n) => want.has(n.name) && n.pins.length >= 2);
  const count = (b: Board): { net: string; unconnected: number }[] =>
    nets.map((n) => ({ net: n.name, unconnected: connectedGroups(b, n).length - 1 })).filter((r) => r.unconnected > 0);
  const bare = count(board);
  if (bare.length === 0) return bare;
  const filled = withPourFills(board);
  if (filled === board) return bare;
  const still = new Set(bare.map((r) => r.net));
  return count(filled).filter((r) => still.has(r.net));
}

/**
 * Run the full autoroute pipeline against `doc` using `route` (Freerouting)
 * and `join` (the native path router; without one, Freerouting also completes
 * the nets with locked copper, and its own leftovers are reported). Throws an Error with a human-readable message on
 * any failure, in which case the document is unchanged.
 */
export async function runAutoroute(
  doc: Doc,
  route: RouteRunner,
  opts: AutorouteOptions = {},
  join?: PathRouter,
): Promise<AutorouteResult> {
  if (activeRoutes.has(doc)) {
    throw new Error('an autoroute is already running for this board — wait for it to finish (or watch routeStatus)');
  }
  activeRoutes.add(doc);
  try {
    return await runAutoroutePipeline(doc, route, opts, join);
  } catch (err) {
    // Nothing was committed, so the board is as it was; say so, and keep the
    // error's own type (RouteTimeoutError carries the pass it reached).
    const note = ' (board restored to its state before this autoroute run)';
    if (err instanceof Error) {
      err.message += note;
      throw err;
    }
    throw new Error(String(err) + note);
  } finally {
    activeRoutes.delete(doc);
  }
}

/** Docs with an autoroute pipeline currently in flight (rejects overlapping runs). */
const activeRoutes = new WeakSet<Doc>();

async function runAutoroutePipeline(
  doc: Doc,
  route: RouteRunner,
  opts: AutorouteOptions,
  join: PathRouter | undefined,
): Promise<AutorouteResult> {
  const start = doc.board;
  const notEdited = (): void => {
    if (doc.board !== start) throw new Error('board was edited while routing was running — routes discarded, rerun autoroute');
  };
  let board: Board = start;
  const ops: Op[] = [];
  const apply = (op: Op): string[] => {
    const r = applyOp(board, op);
    if (!r.ok) throw new Error((r as OpError).error);
    board = r.board;
    ops.push(op);
    return r.createdIds;
  };
  const stage = (m: string): void => opts.onStage?.(m);
  const notes: string[] = [];

  const region = opts.rerouteOnly?.region;
  const named = opts.rerouteOnly?.nets?.length ? opts.rerouteOnly.nets : opts.nets?.length ? opts.nets : undefined;
  const unknown = (named ?? []).filter((n) => !board.nets.some((x) => x.name === n));
  if (unknown.length > 0) throw new Error(`Unknown net(s): ${unknown.join(', ')}`);
  const routable = (n: string): boolean => (board.nets.find((x) => x.name === n)?.pins.length ?? 0) >= 2;

  // 1. Targets, and rip-up. Locked copper never goes.
  let targets: string[];
  /** Copper that must stay put in this call: locked items, plus (region mode) everything left on the target nets. */
  let fixedNets: Set<string>;
  if (region) {
    const inNamed = (n: string): boolean => !named || named.includes(n);
    const hit = new Set<string>();
    const before = board;
    for (const n of new Set([...board.tracks, ...board.vias].map((it) => it.net))) {
      if (!inNamed(n)) continue;
      apply({ op: 'unroute', net: n, region });
    }
    const kept = new Set([...board.tracks, ...board.vias].map((it) => it.id));
    for (const it of [...before.tracks, ...before.vias]) if (!kept.has(it.id)) hit.add(it.net);
    // Nets with a pad in the rectangle that are split are part of "this region" too.
    for (const n of board.nets) {
      if (!inNamed(n.name) || n.pins.length < 2 || hit.has(n.name)) continue;
      if (n.pins.some((p) => pointInRegion(padAnchor(board, p), region)) && splitNets(board, [n.name]).length > 0) hit.add(n.name);
    }
    targets = board.nets.map((n) => n.name).filter((n) => hit.has(n) && routable(n));
    fixedNets = new Set(targets.filter((n) => board.tracks.some((t) => t.net === n) || board.vias.some((v) => v.net === n)));
  } else {
    targets = (named ?? board.nets.map((n) => n.name)).filter(routable);
    if (!opts.keepExisting) {
      for (const n of targets) {
        if (board.tracks.some((t) => t.net === n) || board.vias.some((v) => v.net === n)) apply({ op: 'unroute', net: n });
      }
    }
    // What is left on a target net after the rip-up is locked copper -- or,
    // with keepExisting, possibly unlocked copper too, which Freerouting
    // takes as protected wiring and completes.
    fixedNets = new Set(targets.filter((n) => board.tracks.some((t) => t.net === n && t.locked) || board.vias.some((v) => v.net === n && v.locked)));
  }
  const targetSet = new Set(targets);

  let tracksAdded = 0;
  let viasAdded = 0;
  const joinedNets = new Set<string>();
  let joinFailures: PathRouterNetResult[] = [];

  /** Why the path router cannot be used (null when it can): Freerouting then covers for it. */
  const joinWhy = join ? join.unavailable() : 'no path router is configured';
  const canJoin = joinWhy === null;

  /** Path-router pass over `nets`. */
  const joinNets = async (nets: string[], what: string, width?: (n: string) => number | undefined): Promise<void> => {
    if (nets.length === 0 || !join || joinWhy) return;
    stage(`${what}: ${nets.length} net(s)`);
    // One call per distinct width override (usually one call).
    const groups = new Map<number | undefined, string[]>();
    for (const n of nets) {
      const w = width?.(n);
      (groups.get(w) ?? groups.set(w, []).get(w)!).push(n);
    }
    for (const [w, group] of groups) {
      const res = await join.run(withPourFills(board), {
        nets: group,
        ...(w !== undefined ? { width: w } : {}),
        ...(opts.joinTimeLimitMs !== undefined ? { timeLimitMs: opts.joinTimeLimitMs } : {}),
        ...(opts.threads !== undefined ? { threads: opts.threads } : {}),
      });
      notEdited();
      if (res.tracks.length > 0 || res.vias.length > 0) {
        apply({ op: 'addTracks', tracks: res.tracks, vias: res.vias });
        tracksAdded += res.tracks.length;
        viasAdded += res.vias.length;
      }
      for (const n of res.nets) {
        if ((n.joins ?? 0) > 0 || n.status === 'complete') joinedNets.add(n.net);
        joinFailures = joinFailures.filter((f) => f.net !== n.net);
        if (n.status === 'incomplete') joinFailures.push(n);
      }
    }
  };

  /**
   * One Freerouting run over `nets`. With `keep`, the copper those nets
   * already carry goes in as protected wiring to connect to; without it they
   * must be bare. Returns the ids of the copper it added.
   */
  const freeroute = async (nets: string[], keep: boolean, which: RouteStage, from: Board = board): Promise<Set<string>> => {
    const wholeBoard =
      !keep && from.tracks.length === 0 && from.vias.length === 0 && nets.length === from.nets.filter((n) => n.pins.length >= 2).length;
    const dsn = exportDSN(from, wholeBoard ? {} : { nets, ...(keep ? { keep: true } : {}) });
    const ses = await route.run(dsn, runOpts(opts, which));
    notEdited();
    let { tracks, vias } = importSES(ses, board);
    if (!wholeBoard) {
      // The DSN declares every net and carries other nets' copper as
      // `(type protect)` wiring -- freerouting can echo that straight back in
      // the SES, which would import as duplicate copper on nets we never routed.
      const wanted = new Set(nets);
      tracks = tracks.filter((t) => wanted.has(t.net));
      vias = vias.filter((v) => wanted.has(v.net));
    }
    if (keep) {
      // The SES echoes the kept wiring back; drop anything we already have.
      // Exact match at 1 µm (the DSN's unit), so a kept arc (tessellated for
      // the DSN) comes back as line tracks and is not recognised.
      const r3 = (n: number) => Math.round(n * 1000) / 1000;
      const tKey = (t: { net: string; layer: string; width: number; seg: unknown }) => `${t.net}|${t.layer}|${r3(t.width)}|${JSON.stringify(t.seg, (_k, v) => (typeof v === 'number' ? r3(v) : v))}`;
      const vKey = (v: { net: string; at: { x: number; y: number } }) => `${v.net}|${r3(v.at.x)}|${r3(v.at.y)}`;
      const haveT = new Set(board.tracks.map(tKey)), haveV = new Set(board.vias.map(vKey));
      tracks = tracks.filter((t) => !haveT.has(tKey(t)));
      vias = vias.filter((v) => !haveV.has(vKey(v)));
    }
    const created = new Set(apply({ op: 'addTracks', tracks, vias }));
    tracksAdded += tracks.length;
    viasAdded += vias.length;
    return created;
  };

  // 2. Nets with copper that must stay: only the missing connections, at
  // class width, by the path router. Without a path router they go to
  // Freerouting in step 3 instead, their copper as protected wiring.
  const lockedNets = targets.filter((n) => fixedNets.has(n));
  const lockedSplit = splitNets(board, lockedNets).map((r) => r.net);
  if (canJoin) await joinNets(lockedSplit, 'Joining nets with locked copper');

  // 3. Freerouting for the free nets that are actually split (a net its pour
  // already joins needs no tracks). Everything else on the board, locked nets
  // included, goes into the DSN as protected wiring.
  const freeNets = targets.filter((n) => !fixedNets.has(n));
  const freeSplit = new Set(splitNets(board, freeNets).map((r) => r.net));
  const pourJoined = freeNets.filter((n) => !freeSplit.has(n));
  const viaFreerouting = new Set(canJoin ? [] : lockedSplit);
  const toRoute = targets.filter((n) => freeSplit.has(n) || viaFreerouting.has(n));
  let retriedThin: string[] = [];
  if (toRoute.length > 0) {
    stage(`Freerouting: ${toRoute.length} net(s)`);
    const created = await freeroute(toRoute, !!opts.keepExisting || viaFreerouting.size > 0, 'route');
    if (opts.keepExisting && opts.finish === false) {
      // Roll back partial routes of small nets that stayed split, so they do
      // not become dangling protected obstacles on the next run. (With the
      // finish stage on, the path router gets to complete them instead.)
      const pinsOf = new Map(board.nets.map((n) => [n.name, n.pins.length]));
      const split = new Set(splitNets(board, toRoute).map((r) => r.net).filter((n) => (pinsOf.get(n) ?? 0) <= 3));
      const junk = [...board.tracks, ...board.vias].filter((i) => created.has(i.id) && split.has(i.net));
      for (const i of junk) apply({ op: 'removeItem', id: i.id });
      tracksAdded -= junk.filter((i) => 'seg' in i).length;
      viasAdded -= junk.filter((i) => !('seg' in i)).length;
    }

    // 4. Escape-width retry: nets whose class width physically can't pass their
    // fine-pitch pad escapes (0.5mm power tracks vs 0.5mm-pitch FPC pads) fail
    // at full width no matter how many passes Freerouting gets. Re-route just
    // the nets of THIS call that Freerouting left split, with their classes
    // temporarily thinned to an escape width in the exported DSN; the widen
    // pass below fattens the runs back to class width wherever they clear.
    // Nets with copper that must stay are not ripped up for it.
    const thinNets = opts.keepExisting ? [] : splitNets(board, toRoute).map((r) => r.net).filter((n) => !fixedNets.has(n));
    if (thinNets.length > 0) {
      const rules = RULESETS[board.rules];
      const classesToThin = new Set(board.nets.filter((n) => thinNets.includes(n.name)).map((n) => n.class));
      const thinned = board.netClasses.map((nc) => {
        if (!classesToThin.has(nc.name)) return nc;
        const trackWidth = Math.max(rules.minTrackWidth, Math.min(0.25, nc.trackWidth));
        const viaDiameter = Math.max(rules.minViaDiameter, Math.min(0.6, nc.viaDiameter));
        return { ...nc, trackWidth, viaDiameter, viaDrill: Math.max(rules.minDrill, Math.min(nc.viaDrill, viaDiameter / 2)) };
      });
      const changed = thinned.some((nc, i) => nc.trackWidth < board.netClasses[i]!.trackWidth - 1e-6 || nc.viaDiameter < board.netClasses[i]!.viaDiameter - 1e-6);
      if (changed) {
        stage(`Freerouting retry at escape width: ${thinNets.length} net(s)`);
        const gone = board.tracks.filter((t) => thinNets.includes(t.net)).length;
        const goneVias = board.vias.filter((v) => thinNets.includes(v.net)).length;
        for (const n of thinNets) apply({ op: 'unroute', net: n });
        tracksAdded -= gone;
        viasAdded -= goneVias;
        // The just-unrouted board, with the thinned classes, is what gets exported.
        await freeroute(thinNets, false, 'retry', { ...board, netClasses: thinned });
        retriedThin = thinNets;
      }
    }
  }

  // 5. Whatever is still split: the path router joins the gaps, first at class
  // width, then at escape width.
  if (opts.finish !== false && canJoin) {
    // New copper cuts the pours it crosses, which can strand a pad its pour
    // joined a moment ago: go round again while the set of split nets changes.
    let left: string[] = [];
    for (let round = 0; round < 3; round++) {
      const now = splitNets(board, targets).map((r) => r.net);
      if (now.length === 0 || (round > 0 && now.join('\n') === left.join('\n'))) break;
      left = now;
      await joinNets(left, 'Joining what the autorouter left split');
    }
    const still = splitNets(board, left).map((r) => r.net);
    if (still.length > 0) {
      const rules = RULESETS[board.rules];
      const classWidth = (n: string): number => {
        const cls = board.nets.find((x) => x.name === n)?.class;
        return board.netClasses.find((c) => c.name === cls)?.trackWidth ?? 0.25;
      };
      const thin = still.filter((n) => classWidth(n) > 0.25 + 1e-6);
      await joinNets(thin, 'Joining at escape width', () => Math.max(rules.minTrackWidth, 0.25));
    }
  } else if (opts.finish !== false) {
    // No path router. The nets Freerouting has not been given yet can still
    // be split: a net its pour joined before the other nets' tracks cut that
    // pour. Give those to Freerouting, existing copper kept.
    const given = new Set(toRoute);
    const late = splitNets(board, targets).map((r) => r.net).filter((n) => !given.has(n));
    if (late.length > 0) {
      stage(`Freerouting: ${late.length} net(s) the new tracks cut off from their pour`);
      await freeroute(late, true, 'retry');
    }
  }
  if (!canJoin) {
    const left = splitNets(board, targets).map((r) => r.net);
    if (viaFreerouting.size > 0)
      notes.push(`${[...viaFreerouting].join(', ')}: locked copper kept, missing connections routed by Freerouting (${joinWhy})`);
    if (left.length > 0) notes.push(`${left.join(', ')} left split (${joinWhy})`);
  }

  // 6. Widen pass: fatten every under-class-width track of the target nets
  // back toward class width where it clears (locked tracks are left alone).
  let widened = 0;
  if (targets.length > 0) {
    const beforeWiden = board.tracks.length;
    const created = apply({ op: 'widenTracks', nets: targets });
    // Each widened track is replaced by N pieces (net track-count delta N-1), so
    // pieces-added minus count-delta = number of original tracks fattened.
    widened = created.length - (board.tracks.length - beforeWiden);
  }

  // 7. Zone stitching: routing carves the pours into islands, and any island
  // with no same-net pad/via/track contact is dead copper. Reconnect each
  // orphan through the opposite layer's connected pour with a stitching via.
  let stitchedVias = 0;
  let unstitchedIslands: AutorouteResult['unstitchedIslands'] = [];
  if (opts.stitch !== false && board.zones.length > 0) {
    stage('Stitching pour islands');
    const stitchPlan = planZoneStitching(board);
    if (stitchPlan.vias.length > 0) {
      apply({ op: 'addTracks', tracks: [], vias: stitchPlan.vias });
      viasAdded += stitchPlan.vias.length;
    }
    stitchedVias = stitchPlan.vias.length;
    unstitchedIslands = stitchPlan.unfixed;
  }

  const remaining = splitNets(board, targetSet);
  const remainingSet = new Set(remaining.map((r) => r.net));
  joinFailures = joinFailures.filter((f) => remainingSet.has(f.net));

  // Commit: one undo step.
  notEdited();
  if (ops.length > 0) doc.commit(board);

  return {
    routedCount: targets.length,
    tracksAdded,
    viasAdded,
    remaining,
    retriedThin,
    widened,
    stitchedVias,
    unstitchedIslands,
    lockedNets,
    joinedNets: [...joinedNets],
    pourJoined,
    joinFailures,
    notes,
  };
}

/** Map a freerouting progress event to a `running` status (terminal states come from the wrapper). */
function progressToStatus(stage: RouteStage, ev: RouteProgress): RouteStatus {
  const s: RouteStatus = { state: 'running', stage };
  if (ev.kind === 'pass') s.pass = ev.pass;
  if ('unrouted' in ev && ev.unrouted !== undefined) s.unrouted = ev.unrouted;
  if ('score' in ev && ev.score !== undefined) s.score = ev.score;
  return s;
}

/**
 * Run the autoroute pipeline and push RouteStatus updates to `broadcast`: an
 * immediate `running`, one `running` per freerouting progress event, then a
 * single terminal `done` (with the summary) or `failed` (with the error). Used
 * by both the HTTP /api/route path and the MCP autoroute tool so every WS
 * client sees the same live progress regardless of who started the route. The
 * pipeline itself (and its errors) are unchanged -- failures still throw.
 */
export async function runAutorouteBroadcast(
  doc: Doc,
  route: RouteRunner,
  opts: AutorouteOptions,
  broadcast: (status: RouteStatus) => void,
  join?: PathRouter,
): Promise<AutorouteResult> {
  broadcast({ state: 'running', message: 'Starting autoroute…' });
  try {
    const result = await runAutoroute(
      doc,
      route,
      {
        ...opts,
        onProgress: (stage, ev) => broadcast(progressToStatus(stage, ev)),
        onStage: (message) => broadcast({ state: 'running', message }),
      },
      join,
    );
    broadcast({ state: 'done', unrouted: result.remaining.length, message: formatAutorouteSummary(result) });
    return result;
  } catch (err) {
    broadcast({ state: 'failed', message: err instanceof Error ? err.message : String(err) });
    throw err;
  }
}

/** The one-line human summary the MCP autoroute tool reports. */
export function formatAutorouteSummary(result: AutorouteResult): string {
  const remainingStr =
    result.remaining.length === 0
      ? 'All nets fully routed.'
      : `Unrouted remaining: ${result.remaining.map((u) => `${u.net} (${u.unconnected})`).join(', ')}`;
  const extras: string[] = [];
  if (result.lockedNets.length > 0) {
    extras.push(`kept the locked copper of ${result.lockedNets.length} net(s) and routed only their missing connections`);
  }
  if (result.pourJoined.length > 0) {
    extras.push(`${result.pourJoined.join(', ')} already joined through pours`);
  }
  if (result.retriedThin.length > 0) {
    extras.push(`retried ${result.retriedThin.join(', ')} at escape width`);
  }
  if (result.joinedNets.length > 0) {
    extras.push(`path router joined ${result.joinedNets.join(', ')}`);
  }
  if (result.widened > 0) {
    extras.push(`widened ${result.widened} track(s) back toward class width`);
  }
  if (result.stitchedVias > 0) {
    extras.push(`stitched ${result.stitchedVias} orphaned pour island(s) with vias`);
  }
  if (result.unstitchedIslands.length > 0) {
    extras.push(`${result.unstitchedIslands.length} pour island(s) unreachable by stitching (dead copper)`);
  }
  for (const f of result.joinFailures) {
    for (const x of f.failures ?? []) {
      const near = x.nearest ? `, nearest approach ${x.nearest.distance.toFixed(2)} mm at (${x.nearest.x}, ${x.nearest.y}) ${x.nearest.layer}` : '';
      extras.push(`${f.net}${x.pin ? ` ${x.pin}` : ''}: ${x.detail ?? x.reason}${near}`);
    }
  }
  extras.push(...result.notes);
  const extraStr = extras.length > 0 ? ` (${extras.join('; ')})` : '';
  return `Routed ${result.routedCount} net(s): ${result.tracksAdded} tracks, ${result.viasAdded} vias added. ${remainingStr}${extraStr}`;
}
