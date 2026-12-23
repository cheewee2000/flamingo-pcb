# Flamingo — notes for Claude Code

Flamingo is prompt-first PCB CAD you drive over MCP. This file is for a future
Claude Code session working **in** this repo or **using** Flamingo to design a
board. See `README.md` for the human-facing overview and
`docs/superpowers/specs/2026-07-16-flamingo-design.md` for the full design spec.

## Running the server

```bash
npm install && npm run build
node packages/server/dist/cli.js serve board.flamingo   # prints "Flamingo v0.1.0 serving …"
```

- Serves the live UI at `http://localhost:4242`, streams board changes over
  `/ws`, and exposes the MCP endpoint at `/mcp`.
- `.mcp.json` (repo root) wires the `flamingo` MCP server to `/mcp` — its **49
  tools are available only while the server is running**. Start the server
  first, then use the tools.
- Port override: `FLAMINGO_PORT`. Autoroute timeout override:
  `FLAMINGO_ROUTE_TIMEOUT_MS` (default 300000).
- **Desktop app tabs:** the Mac app opens each board in its own native tab,
  each with its own server + MCP endpoint (ports scanned up from 4242, kept
  stable per project across relaunches). On open it writes the board's MCP URL
  into the project folder's `.mcp.json`, so a Claude Code session started in
  that folder connects to that board automatically — separate sessions can
  drive separate boards concurrently.

## Design workflow (tool names)

`prompt → parts → place → connect → route → drc → export`

1. **Choose parts.** `parts_search` then `parts_get`. Always `parts_get` before
   wiring a part — it lists the real pad numbers you'll reference.
   `datasheet_get` downloads the part's datasheet PDF (global cache
   `~/.flamingo/datasheets/`, plus a copy into the board's `datasheets/` dir) —
   read it before stating any specs.
2. **Lay out.** `new_board` (2/4/6 layers) → `set_board_outline` (rect with
   `cornerRadius`, polygon, or raw path) → `set_board_thickness` (mm, when it
   is not 1.6) → `set_board_mask` (`white`, when the mask is not purple: the
   3D view and STEP exports draw it, with black silk) → `place_component` / `move_component`.
3. **Connect.** `connect_pins` (net + `REFDES.PAD` refs) builds nets.
   `create_net_class` + `assign_net_class` set track width / clearance / via
   sizes per net.
4. **Board features.** `add_zone` (copper pour), `add_mounting_hole`,
   `add_silk_text`, `add_keepout`. `remove_item` by id.
   **Countersinks:** `add_mounting_hole` takes `countersink: { diameter,
   angle?, side }` (mm across at the board face, included angle in degrees,
   default 90, `top` or `bottom`) on a round hole, for a flat-head screw. It
   is drawn as a dashed circle in 2D, cut into the board in the 3D view and
   both STEP exports, kept clear of pour copper, and `run_drc` flags copper in
   it (`clearance`: on that face and on every inner layer, since boards carry
   no stackup) and any courtyard on that face over it (`courtyard-overlap`).
   The drill files cannot hold a countersink: `export_fab` drills the hole
   plain and lists the countersinks in its reply and in
   `<board>-countersinks.txt` inside `gerbers.zip` for the board house. To
   change a hole, `remove_item` it (ids are in `get_board_state`) and add it
   again, or edit it in the UI's hole inspector.
   **Silk graphics:** `add_silk_graphic` imports an SVG (file path or inline)
   as one editable *silk group* -- filled shapes become real filled Gerber
   regions (no hatching), strokes become lines. `edit_silk_group` moves /
   resizes (width, height or scale, about the centre) / rotates / mirrors /
   re-layers a group and edits the text inside it; `group_silk` and
   `ungroup_silk` combine or explode silk items. An `add_silk_line` polyline
   is stored as one group. In the UI, drag a group to move it, drag a corner
   to resize, drag the knob to rotate (Shift snaps 15°), Shift-click or box-
   select silk then ⌘G to group (⌘⇧G ungroups) -- in the 2D *and* 3D views.
   Drop an `.svg` onto the board to import it.
5. **Route.** `autoroute` (Freerouting; `passes`, optional `nets`).
   `complete_nets` joins loose pads to their net (native path router).
   `unroute` / `get_ratsnest` to iterate. See "Routing" below for what each
   one will and will not touch.
6. **Check.** `run_drc` returns violations as data (never a tool error).
7. **Export.** `export_fab` writes `gerbers.zip` + `bom.csv` + `cpl.csv`
   (+ `board.render.svg`) for JLCPCB.

`export_schematic` writes `<board>-schematic.svg` and `.png`: a schematic
generated from the netlist, for documentation (see "Schematic" below).

`screenshot` renders a PNG whenever you want to see the board. `get_board_state`
/ `describe_connections` give text summaries. `undo` / `redo` walk the op log.

## Conventions

- **Units & axes:** millimetres, **y-up**. Rotations are degrees CCW.
- **Pin refs:** `REFDES.PAD`, e.g. `U1.14`, `R1.1`. Pad numbers are strings and
  come straight from the LCSC footprint (they can be names like `A6`, `B4A9`,
  not just `1..N`).
- **Net classes:** every net belongs to a class (default `default`:
  0.25mm track, 0.2mm clearance, 0.3/0.6mm via). Assign power/signal classes to
  override. Clearance for a pad/track pair is `max(rule floor, either net's
  class clearance)`.
- **DRC ruleset** is chosen by layer count (`jlcpcb-2l/4l/6l`, in
  `packages/engine/src/drc/rules.ts`); the 2-layer copper-clearance floor is
  0.127mm.
- **Component `value` is the bare value only** (`4.7k`, `100nF`, `SGM3732`) —
  it becomes the BOM Comment, and JLCPCB flags one LCSC part appearing under
  different Comments. Per-instance context ("I2C pull-up on SDA", "warm
  channel") goes in `role`, which never reaches the BOM. Enforced by the
  `bom-comment-conflict` DRC check.
- **CPL rotation:** top side is the board rotation; bottom side is
  `360 - rotation` (the angle seen from the bottom face). If JLC's placement
  preview shows a part turned, fix that one part with `set_cpl_rotation`
  (offset in degrees, CPL only, the board is untouched) rather than rotating
  the footprint.
- **Paste overrides:** `set_pad_paste` with `paste: false` leaves an SMD pad
  bare (test / pogo pads); `paste: true` on a through pad is paste-in-hole.

## Schematic (generated, never drawn)

A board has no schematic file. `export_schematic` (MCP), `GET
/api/export.schematic[?format=png]` and the export modal's Schematic format
(E, then Schematic; SVG or PNG under its options) all draw
one from `board.nets` on the spot (`packages/engine/src/schematic/`):

- Parts with three or more pins, and connectors/switches/test points whatever
  their pin count, are **blocks**: the part's EasyEDA symbol
  (`parseEasyedaSymbol` in `packages/parts`) with a net label, ground symbol
  or supply bar on every connected pin, and a cross on pads with no net.
- Two-pin parts are **wired**: a signal net shared by 2 to 8 of them becomes
  a wire carrying the net name, with parts hanging up to their supply, down
  to ground, or continuing in series. Parts between one supply and ground are
  drawn side by side as a ladder. Each small circuit sits under the block it
  shares most signal nets with (pure supply parts: the nearest block on that
  supply on the PCB).
- Nets that span blocks are joined **by name**. So the schematic is only as
  readable as the net names, `value` and `role` fields: name nets for what
  they carry before exporting.
- Ground and supply nets are recognised by name (`GND`, `AGND`, `VSS`; `3V3`,
  `+12V`, `VCC`, `VBUS`, `VIN_RAW`...) or by a net class named like
  `power`/`supply` (`netKind` in `schematic/build.ts`).
- A part with no LCSC symbol, or whose symbol lacks a connected pad number,
  is drawn as a generic box; the tool reply lists those.

## Stock check (part of DRC)

- `run_drc` and `export_fab` check **live JLCPCB assembly stock** (jlcpcb.com
  parts library — the stock that matters for JLC assembly; not LCSC retail and
  not the stale EasyEDA `stock` field) for every placed part with an LCSC id.
- `stock-out` (stock < quantity the board needs) is a **gating violation** —
  export refuses just like a geometry violation; `waiveDrc: true` waives it.
- `stock-low` (< 100 boards buildable) and `stock-unknown` (part not in the
  JLC library, or lookup failed) are **non-gating advisories** — printed in
  the report, never blocking, so network failures can't brick an export.
- Lookups are cached in memory for 10 min; `FLAMINGO_STOCK_CHECK=off`
  disables the check entirely.

## DRC, zones, and export (important)

- **DRC gates export.** `export_fab` fills all copper zones (`fillAllZones`) and
  runs the full ruleset on that *filled* board; it refuses to write files on any
  violation. Pass `waiveDrc: true` to override (waived violations are reported).
- **`run_drc` also checks the filled board.** Zones are filled on a working
  copy first (the live doc's stored zones and the undo log are untouched), so
  its report matches the export gate exactly -- no zone-outline noise. The
  browser overlay may still show stale markers if the UI last ran DRC before a
  fill; trust the tool report.

## parts_search caveat

Search is **keyword/relevance-ranked, not parametric.** An exact or near-exact
MPN (`0603WAF1002T5E`) or a specific LCSC id works far better than a parametric
query like `"10k 0603"`. Prefer known-good LCSC ids when you have them, and
always confirm stock + pads with `parts_get` before placing.

## Routing: what touches what

- **Locked copper.** Tracks and vias carry an optional `locked` flag. It is
  set on anything added with `add_track` / `add_via` (pass `locked: false` to
  opt out) and on tracks drawn in the UI; router output is unlocked.
  `set_locked` changes it per item id, per net or for the whole board.
  `unroute` keeps locked copper unless `includeLocked: true`.
- **`autoroute` touches only the nets it is given** (all nets when none are
  named): the first pass, the escape-width retry, the widen pass. Other nets'
  copper is an obstacle and nothing else. It never rips up or widens locked
  copper. A net that has locked copper is not routed by Freerouting (the DSN
  declares every net, but copper comes back only for the nets being routed); its missing
  connections are routed at class width by the path router. A net whose pour
  already joins every pad is not routed at all.
- **`keepExisting`** on `autoroute` keeps the target nets' unlocked copper
  too: Freerouting gets it as protected wiring and adds what is missing.
- **`rerouteOnly`** on `autoroute`: `{ nets }` redoes those nets; `{ region:
  { x0, y0, x1, y1 } }` rips up only the unlocked copper inside the rectangle
  and rejoins the nets it belonged to, leaving the rest of their copper where
  it is; both together limit the rectangle to those nets.
- **`complete_nets`** (`POST /api/complete`) never removes anything. For each
  net it joins the disconnected groups, shortest gap first, around all other
  copper, pads, holes, keepouts and the edge, on the `layers` given (default
  all), at `width` (default class width, narrowed at thin pads). It reports,
  for each net it could not finish, the reason and the nearest approach. Same
  board in, same copper out, whatever the thread count. It is a Rust binary
  (`packages/router`, `flamingo-router`: JSON on stdin, JSON on stdout);
  `npm run build` builds it with cargo, or with docker's `rust` image when
  there is no cargo. `FLAMINGO_ROUTER_BIN` points at a binary elsewhere.
- **Pours count as connections** everywhere a net is asked "are you routed?":
  `get_ratsnest`, `get_board_state`, the autoroute pipeline and `run_drc` all
  give the same answer (pours are filled on a working copy; a 100 mm 4-layer
  board takes about 2 s).
- **Stitching vias** are checked against other nets' copper on every layer
  they pass through, via keepouts and drilled holes, not only the two pours.
- **A failed autoroute changes nothing.** The pipeline works on a copy and
  commits once (one undo step); an edit made while it runs aborts it. If Freerouting hits the timeout (`timeoutMs`
  per call, else `FLAMINGO_ROUTE_TIMEOUT_MS`) the call fails with the pass it
  reached and how many connections were left; raise the timeout or lower
  `passes`. Reaching the pass limit with nets still split is not an error:
  they are in the reply as unrouted.
- **Repeatable builds.** Item ids are derived from the item's content, so the
  same ops give the same file. Freerouting (2.6.0) gives the same routes for
  the same DSN; its run time varies with CPU load, its result does not. It
  runs on one thread by default (`threads` per call, `FLAMINGO_ROUTE_THREADS`):
  2.6.0 routes single-threaded whatever it is given, but an older cached
  `~/.flamingo/freerouting.jar` that does use its thread pool will run slower
  than before unless that is raised.
- **Without the path router binary** (a checkout with no cargo, the packaged
  desktop app) `autoroute` still routes everything through Freerouting: a
  net with locked copper goes to it with that copper as protected wiring, and
  so does a net the new tracks cut off from its pour. Only `complete_nets`
  and the finishing of Freerouting's own leftovers need the binary; the reply
  says so when it is missing.

## Freerouting requirements

`autoroute` needs a **Java runtime** on `PATH`/`JAVA_HOME` (`brew install
openjdk` on macOS). `freerouting.jar` is auto-downloaded to
`~/.flamingo/freerouting.jar` on first use. Routing a real board can take a
minute or more — be patient and don't assume a hang.

## Caches

- Part footprints/info: `~/.flamingo/parts/` (EasyEDA API responses).
- `freerouting.jar`: `~/.flamingo/freerouting.jar`.

## Build & test

```bash
npm run build   # tsc per package + vite build for the ui
npm test        # vitest run across all packages
npx tsx packages/server/scripts/e2e-esp32.ts   # real end-to-end pipeline check
```

The E2E script drives only the public MCP tools against a real server with live
parts and real Freerouting, then validates the exported Gerbers with tracespace
and checks the BOM/CPL — it must exit 0.
