# flamingo-router

A native path router for Flamingo. Given a board and a list of nets, it joins each net's
disconnected copper groups with tracks and vias, around everything else on the board. It is the
fast, repeatable replacement for the lamp repo's `pcb/complete.py`: generators draw the copper
that matters by hand, then ask this to tie in the loose pads.

It is **not** an autorouter. It never moves or removes copper, it routes one join at a time, and
it does not rip up earlier joins to make room. Freerouting stays the general router.

## Build and test

There is no Rust toolchain on the host; build in the `rust:1-trixie` image (the host is Debian 13
too, so the binary runs on it directly):

```bash
mkdir -p ~/.cache/flamingo-cargo
docker run --rm -u $(id -u):$(id -g) \
  -v /home/ben/repos/flamingo-pcb-router:/w -v ~/.cache/flamingo-cargo:/cargo -e CARGO_HOME=/cargo \
  -w /w/packages/router rust:1-trixie cargo build --release     # or: cargo test --release
packages/router/target/release/flamingo-router < request.json > response.json
```

Dependencies: `serde`, `serde_json`, `rayon`.

## Why a CLI and not napi-rs

One JSON document in on stdin, one out on stdout. The server already shells out to Freerouting
the same way; a call takes about a second, so process start-up is noise; a crash or a runaway
search cannot take the server down and can be killed; and the build needs only `cargo`, with no
Node headers or per-platform `.node` artefacts to ship.

## Contract

Diagnostics go to stderr. Exit code 0 whenever the request could be read, including when nets are
left incomplete; exit 2 with a message on stderr when the request is malformed (not JSON, no
`board`, no `nets`, a non-positive `grid`, or no requested layer that the board has).

### Request

```jsonc
{
  "board": { ... },                  // the Flamingo board document, as saved in a .flamingo file
  "nets": ["NET_A", "NET_B"],        // nets to complete (required; duplicates are ignored)
  "layers": ["F.Cu", "B.Cu"],        // layers new tracks may use; default: every copper layer
  "width": 0.25,                     // track width, mm; default: each net's class trackWidth
  "viaDrill": 0.3, "viaDiameter": 0.6, // default: each net's class
  "clearance": 0.2,                  // default: each net's class clearance
  "slack": 0.02,                     // added to every clearance; default 0.02
  "edgeClearance": 0.3,              // copper to board edge; default 0.3
  "grid": 0.1,                       // routing grid; default 0.1
  "timeLimitMs": 60000,              // whole call; default 60000 (0 means no time at all)
  "nodeLimit": 4000000,              // per search; default 4000000
  "threads": 0                       // 0 or absent: rayon's default (one per core)
}
```

The clearance kept to a piece of copper is `max(clearance, that copper's net class clearance) +
slack`. Fill the zones before calling: a zone without `fill` joins nothing. Every board field is
optional and unknown fields (such as `locked` on tracks and vias) are ignored.

### Response

```jsonc
{
  "tracks": [{"layer":"F.Cu","width":0.25,"net":"N","seg":{"type":"line","start":{"x":1,"y":2},"end":{"x":3,"y":4}}}],
  "vias":   [{"at":{"x":1,"y":2},"drill":0.3,"diameter":0.6,"net":"N"}],
  "nets":   [{"net":"N","status":"complete","groupsBefore":3,"groupsAfter":1,"joins":2,"failures":[]}],
  "stats":  {"ms":123,"nodesExpanded":456,"threads":12,"timedOut":false}
}
```

- `status`: `already-complete` (one group to begin with), `complete`, `incomplete`, `unknown-net`.
- `groupsBefore` / `groupsAfter` count groups that contain at least one pad. `joins` counts the
  routes laid; it can exceed the drop in groups, because a route that ties a pad to pad-less
  copper (a drawn bus) is a join too.
- `failures` (incomplete nets): `{"pin","from","reason","detail","nearest"}`. `reason` is
  `no-path`, `node-limit`, `time-limit`, `start-blocked` or `no-target`; `detail` is a sentence
  for a person; `nearest` is `{"x","y","layer","distance"}`, the reached point closest to a
  landing point and how far it still was (for `time-limit`, the pad itself and the gap).
- Tracks and vias come grouped by net in request order, each net's in the order laid.
  Coordinates are rounded to the micrometre.
- `stats.ms` is wall time and is the only field that differs between two runs of the same
  request (`stats.threads` follows the request).

## What counts as joined

Exactly the engine's rule (`packages/engine/src/connectivity.ts`, `netIslands`): the nodes are
pad centres, track end points and via centres; two nodes join when they are within 0.01 mm on a
shared layer (two pads never join directly); a track joins its two ends; and a zone of the net
that has a fill joins every node whose point is inside the fill (even-odd over its rings) on the
zone's layer.

So every route ends either exactly on a node point of another group, or inside the net's own
filled pour, at least `width/2 + 0.1` mm in from the fill's edge on that layer, or with a via whose
centre is at least `viaDiameter/2 + 0.1` mm inside a fill on any layer. Before a route is kept
the group count is recomputed with it; a route that would not join by this rule is thrown away
and reported.

## What it does

For each net, repeatedly: take the group with pads that has the shortest gap to any other copper
of the net (the largest group is never the one that moves), and search from all of its node
points to every legal landing point of every other group. Pad-less copper is a legal landing
(that is how pads reach a drawn bus) but is never routed from.

- **Width.** A join is no wider than the copper it leaves: the track width is the smaller of the
  requested width and the widest thing in the stray group (a pad's short side, a track's width, a
  via). A join wider than a landing item (0.8 rule) may not end on it unless the group has nothing
  wider. A landing on a pad narrower than the join necks down to the pad for the last piece.
- **Obstacles.** Other nets' pads, tracks and vias, net-less pads, mounting and footprint holes
  (round or slotted, on every layer), copper keepouts on their layers, and the board edge. The
  net's own copper is free to cross. Other nets' pours are not obstacles: the engine refills
  pours round new copper.
- **Vias.** A via must clear other nets' copper on every copper layer of the board, not only the
  layers being routed; keep 0.5 mm drill wall to drill wall from every other hole; stay out of
  via keepouts and of copper keepouts on any layer; and stay off the net's own surface pads (no
  via-in-pad).
- **Search.** A* on the grid over (layer, cell, incoming direction): 8 directions, 0.4 of a step
  per turn, 8 steps per via, octile heuristic to the landing cells. It first looks in a box 6 mm
  round the source and nearest target; if that fails it tries the box at half the grid pitch (a
  0.69 mm channel can fall between 0.1 mm grid lines), then the whole board, then the whole board
  at half pitch. Only then is the join reported as failed. A failed group is tried again after
  any later join on its net, since that adds new copper to land on.
- **Getting on and off the grid.** Pads are rarely on the grid. From a node point a track runs
  either straight to a neighbouring free cell, or out along one of the copper's own axes (up to
  3 mm) and then onto the grid. These short pieces are checked with exact geometry: they keep the
  full clearance, or, where the pad itself is already closer than that to its neighbours (0.4 mm
  pitch), they come no closer than the pad does. That is what lets a fine-pitch pin be left
  square without the "start cell is exempt" shortcut of complete.py.
- **Clearance is real, not grid-deep.** Obstacles are rasterised with the margin widened to
  `sqrt(m^2 + grid^2/2)` when that exceeds `m + slack`, which is what a disc needs so that a
  diagonal step past a corner between two legal cells cannot dip below `m`.

## Determinism and parallelism

The same request gives the same tracks, vias and report on any thread count, as long as the time
limit does not cut in.

- Work proceeds in rounds. Each net has at most one pending join. The pending joins are sorted by
  (gap, position of the net in the request), and a batch is taken greedily from the front such
  that the search boxes in it are pairwise further apart than any copper or drill of two joins
  could interact (two track or via radii, the largest clearance, the slack, hole-to-hole, two
  grid steps). A whole-board search runs alone.
- A batch runs under rayon against one immutable snapshot of the board. A search is a pure
  function of (snapshot, join): no clock, no shared state, no randomness, integer costs, and a
  priority queue whose entries `(f, !g, state)` are totally ordered, so ties never depend on
  insertion or scheduling.
- Results are committed in the batch's fixed order; committed copper becomes an obstacle for
  other nets and landing copper for its own in the next round.
- No hash-map iteration reaches the output; everything is `Vec` or `BTreeMap`.
- The time limit is the one thing that is not deterministic: when it runs out no new search is
  started, what is done is returned, unfinished nets get a `time-limit` failure and
  `stats.timedOut` is set. Searches already running finish (each is bounded by `nodeLimit`).

`FLAMINGO_ROUTER_TRACE=1` prints one line per search on stderr (net, pin, ladder level, gap, box,
nodes, outcome, time).

## Layout

- `src/model.rs`: the board document and the request and response, as serde types.
- `src/geom.rs`: exact geometry (segment distances, arcs, the swollen polyline or polygon shape).
- `src/world.rs`: the board as obstacle items, drills, keepouts and zone fills; per-net
  connectivity.
- `src/search.rs`: rasterising a search box, entry and exit stubs, A*.
- `src/route.rs`: planning joins, batching, committing, reporting.
- `tests/router.rs`: behaviour tests, measured with their own geometry.
