import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type {
  Board,
  ComponentInst,
  Countersink,
  DrcViolation,
  Footprint,
  Keepout,
  LayerId,
  MountingHole,
  NetClass,
  Op,
  OpError,
  OpResult,
  PathSeg,
  Point,
  SchematicSymbol,
  SilkText,
  SilkLine,
  SilkGroup,
  Track,
  Via,
  Zone,
} from '@flamingo/engine';
import {
  MASKS,
  boardBBox,
  fillAllZones,
  isFullyRouted,
  isSlot,
  LABEL_NETS_LAYER,
  LABEL_PADS_LAYER,
  newBoard,
  padWorld,
  parseBoard,
  ratsnest,
  rubberBandReshape,
  runDRC,
  runDrcAdvisories,
  tracksAtPad,
  svgToSilk,
  localizeSilkContents,
  silkGroupCenter,
  silkGroupSize,
  rescaleSilkGroupAboutCenter,
  setSilkGroupMirror,
  setSilkGroupRotation,
  centerSilkGroupAt,
} from '@flamingo/engine';
import { countersinkNote, exportFab } from '@flamingo/fab';
import { getDatasheet } from '@flamingo/parts';
import type { JlcStock, PartInfo, SearchOpts } from '@flamingo/parts';
import type { Doc } from './document.js';
import type { RouteRunner } from './route.js';
import type { PathRouter } from './pathrouter.js';
import { formatCompleteNetsSummary, runCompleteNets } from './pathrouter.js';
import { formatAutorouteSummary, runAutorouteBroadcast } from './autoroute.js';
import { pngDimensions, renderPNGDetailed } from './screenshot.js';
import { checkStock, stockCheckEnabled } from './stock.js';
import { exportStep } from './step.js';
import { boardSchematic, schematicFileBase, schematicPng, schematicSummary } from './schematic.js';
import { importEpro } from './import/epro.js';

/**
 * Parts API injected into the MCP context so tests can supply a mock (no
 * network access from the test suite) while production wires up the real
 * `fetchPart`/`searchParts` from `@flamingo/parts`.
 */
export interface PartsApi {
  fetchPart(lcsc: string): Promise<{ footprint: Footprint; info: PartInfo }>;
  searchParts(query: string, opts?: SearchOpts): Promise<PartInfo[]>;
  /** JLCPCB assembly-library stock for one LCSC id (see @flamingo/parts fetchJlcStock). */
  fetchStock(lcsc: string): Promise<JlcStock>;
  /**
   * Schematic symbol of a part, null when it has none (see @flamingo/parts
   * fetchSymbol). Optional: without it export_schematic draws generic boxes.
   */
  fetchSymbol?(lcsc: string): Promise<SchematicSymbol | null>;
}

/** Symbol loader for the schematic export, from the injected parts API. */
export function symbolLoader(ctx: McpContext): (lcsc: string) => Promise<SchematicSymbol | null> {
  return async (lcsc) => (await ctx.partsApi.fetchSymbol?.(lcsc)) ?? null;
}

export interface McpContext {
  doc: Doc;
  projectDir: string;
  partsApi: PartsApi;
  /**
   * Freerouting runner, injected so tests can mock the autorouter (no java /
   * jar in the unit suite). Production wires up the real runner from route.ts.
   */
  route: RouteRunner;
  /** Native path router (complete_nets, and autoroute's locked-net joins), injected like `route`. */
  join: PathRouter;
}

// ---------------------------------------------------------------------------
// Small formatting / result helpers
// ---------------------------------------------------------------------------

/** Round to a sane display precision (mm values), trimming FP noise. */
function fmt(n: number): string {
  return String(Math.round(n * 1000) / 1000);
}

function textResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] };
}

function errorResult(error: string): CallToolResult {
  return { content: [{ type: 'text', text: `ERROR: ${error}` }], isError: true };
}

/** Apply an Op via ctx.doc and turn the OpResult/OpError into a CallToolResult. */
function applyAndReport(
  ctx: McpContext,
  op: Op,
  onOk: (result: OpResult) => string,
): CallToolResult {
  const result = ctx.doc.apply(op);
  if (!result.ok) return errorResult((result as OpError).error);
  return textResult(onOk(result));
}

function formatComponent(c: ComponentInst): string {
  const pkg = c.fields.package ?? c.footprint.name ?? '?';
  const value = c.fields.value ? ` ${c.fields.value}` : '';
  return `${c.refdes} (${c.lcsc}, ${pkg}${value}) at (${fmt(c.at.x)}, ${fmt(c.at.y)}) rot ${fmt(c.rotation)} ${c.side}`;
}

// ---------------------------------------------------------------------------
// get_board_state / describe_connections summaries
// ---------------------------------------------------------------------------

function summarizeBoardState(board: Board, lastSaveError?: string): string {
  const lines: string[] = [];
  if (lastSaveError) lines.push(`WARNING: last save to disk failed: ${lastSaveError}`);
  lines.push(`Board "${board.name}" — ${board.copperLayers}-layer (${board.rules})`);

  if (board.outline.length > 0) {
    const bbox = boardBBox(board);
    lines.push(
      `Outline: ${fmt(bbox.maxX - bbox.minX)} x ${fmt(bbox.maxY - bbox.minY)} mm ` +
        `(bbox ${fmt(bbox.minX)},${fmt(bbox.minY)} to ${fmt(bbox.maxX)},${fmt(bbox.maxY)})`,
    );
  } else {
    lines.push('Outline: none');
  }

  lines.push(`Components (${board.components.length}):`);
  if (board.components.length === 0) {
    lines.push('  (none)');
  } else {
    for (const c of board.components) lines.push(`  ${formatComponent(c)}`);
  }

  const unrouted = new Map(isFullyRouted(board).map((u) => [u.net, u.unconnected]));
  lines.push(`Nets (${board.nets.length}):`);
  if (board.nets.length === 0) {
    lines.push('  (none)');
  } else {
    for (const net of board.nets) {
      const status = unrouted.has(net.name)
        ? `unrouted (${unrouted.get(net.name)} island${unrouted.get(net.name) === 1 ? '' : 's'} unconnected)`
        : 'routed';
      lines.push(`  ${net.name} [${net.class}]: ${net.pins.length} pin(s) — ${status}`);
    }
  }

  lines.push(
    `Tracks: ${board.tracks.length}, Vias: ${board.vias.length}, Zones: ${board.zones.length}, ` +
      `Keepouts: ${board.keepouts.length}, Mounting holes: ${board.holes.length}, Silk texts: ${board.silk.length}, ` +
      `Silk lines: ${board.silkLines.length}, Silk groups: ${(board.silkGroups ?? []).length}`,
  );
  for (const h of board.holes) {
    lines.push(
      `  hole ${h.id} at (${fmt(h.at.x)}, ${fmt(h.at.y)}): ${isSlot(h) ? `${fmt(h.slotLength!)}x${fmt(h.drill)}mm slot` : `${fmt(h.drill)}mm drill`}` +
        `, ${h.plated ? 'plated' : 'unplated'}${h.countersink ? `, ${describeCountersink(h.countersink)}` : ''}`,
    );
  }
  for (const g of board.silkGroups ?? []) lines.push(`  ${describeSilkGroup(g)}`);

  return lines.join('\n');
}

function describeCountersink(c: Countersink): string {
  return `countersunk ${fmt(c.diameter)}mm x ${fmt(c.angle ?? 90)} deg on the ${c.side} face`;
}

function describeSilkGroup(g: SilkGroup): string {
  const c = silkGroupCenter(g);
  const size = silkGroupSize(g);
  const parts = [
    g.fills.length ? `${g.fills.length} fill${g.fills.length === 1 ? '' : 's'}` : '',
    g.lines.length ? `${g.lines.length} line${g.lines.length === 1 ? '' : 's'}` : '',
    g.texts.length ? `texts ${g.texts.map((t) => JSON.stringify(t.text)).join(', ')}` : '',
  ].filter(Boolean);
  return (
    `silk group ${g.id} "${g.name}" ${g.layer}: centre (${fmt(c.x)}, ${fmt(c.y)}), ` +
    `${fmt(size.width)} x ${fmt(size.height)} mm, rot ${fmt(g.rotation)}, scale ${fmt(g.scale)}` +
    `${g.mirror ? ', mirrored' : ''} — ${parts.join('; ')}`
  );
}

function describeConnections(board: Board): string {
  if (board.nets.length === 0) return 'No nets defined.';
  const unrouted = new Map(isFullyRouted(board).map((u) => [u.net, u.unconnected]));
  return board.nets
    .map((net) => {
      const pins = net.pins.length > 0 ? net.pins.join(', ') : '(no pins)';
      const status = unrouted.has(net.name)
        ? `unrouted (${unrouted.get(net.name)} island${unrouted.get(net.name) === 1 ? '' : 's'} unconnected)`
        : 'routed';
      return `${net.name}: ${pins} — ${status}`;
    })
    .join('\n');
}

function formatDrcReport(violations: DrcViolation[]): string {
  if (violations.length === 0) return 'DRC clean: 0 violations.';
  const lines: string[] = [`DRC found ${violations.length} violation(s):`];
  for (const v of violations) {
    const itemsStr = v.items.length > 0 ? v.items.join(', ') : '(none)';
    lines.push(`[${v.rule}] ${v.message} — at (${fmt(v.at.x)}, ${fmt(v.at.y)}); items: ${itemsStr}`);
  }
  return lines.join('\n');
}

/**
 * Geometry DRC plus the JLCPCB stock check. Stock-out findings join the
 * gating violation list. Non-gating advisories come back separately: silk
 * text trimmed by a pad's clearance, then low/unknown stock.
 * FLAMINGO_STOCK_CHECK=off skips the stock half.
 */
export async function runDrcWithStock(
  ctx: McpContext,
  board: Board,
): Promise<{ violations: DrcViolation[]; advisories: DrcViolation[] }> {
  const violations = runDRC(board);
  const advisories = runDrcAdvisories(board);
  if (!stockCheckEnabled()) return { violations, advisories };
  const stock = await checkStock(board, (lcsc) => ctx.partsApi.fetchStock(lcsc));
  return { violations: [...violations, ...stock.violations], advisories: [...advisories, ...stock.advisories] };
}

function formatStockAdvisories(advisories: DrcViolation[]): string {
  if (advisories.length === 0) return '';
  return (
    `\n\nAdvisories (informational, never block export):\n` +
    advisories.map((v) => `[${v.rule}] ${v.message} — items: ${v.items.join(', ')}`).join('\n')
  );
}

/**
 * Resolve the output directory for export_fab: an explicit `outDir` (absolute
 * as-is, else joined onto projectDir); otherwise `<dirname(current board
 * file)>/fab`, falling back to `<projectDir>/fab` for a board that has never
 * been saved (no filePath yet). Shared between the export_fab MCP tool and
 * the POST /api/export HTTP route so both pick the same default.
 */
export function resolveFabOutDir(ctx: McpContext, outDir?: string): string {
  if (outDir) return isAbsolute(outDir) ? outDir : join(ctx.projectDir, outDir);
  const base = ctx.doc.filePath ? dirname(ctx.doc.filePath) : ctx.projectDir;
  return join(base, 'fab');
}

/**
 * Directories a board may be opened from (and /api/projects lists from).
 * Shared by the open_board MCP tool and the /api/open + /api/projects HTTP
 * routes so all three enforce the same containment boundary.
 */
export function boardSearchRoots(ctx: McpContext): string[] {
  return [...new Set([resolve(ctx.projectDir), resolve(process.cwd())])];
}

// ---------------------------------------------------------------------------
// Rounded-rect outline construction
// ---------------------------------------------------------------------------

/**
 * Build a CCW rounded-rect outline with bottom-left corner at (0,0). With
 * `cornerRadius` 0 this is 4 line segs; otherwise 4 lines + 4 quarter-circle
 * arcs (cw:false — see geometry.ts tessellateArc: sweeping start->end angle
 * increasing is the CCW/`cw:false` convention).
 */
function buildRectOutline(width: number, height: number, cornerRadius = 0): PathSeg[] {
  const r = Math.max(0, Math.min(cornerRadius, width / 2, height / 2));
  if (r <= 0) {
    return [
      { type: 'line', start: { x: 0, y: 0 }, end: { x: width, y: 0 } },
      { type: 'line', start: { x: width, y: 0 }, end: { x: width, y: height } },
      { type: 'line', start: { x: width, y: height }, end: { x: 0, y: height } },
      { type: 'line', start: { x: 0, y: height }, end: { x: 0, y: 0 } },
    ];
  }
  return [
    { type: 'line', start: { x: r, y: 0 }, end: { x: width - r, y: 0 } },
    {
      type: 'arc',
      start: { x: width - r, y: 0 },
      end: { x: width, y: r },
      center: { x: width - r, y: r },
      cw: false,
    },
    { type: 'line', start: { x: width, y: r }, end: { x: width, y: height - r } },
    {
      type: 'arc',
      start: { x: width, y: height - r },
      end: { x: width - r, y: height },
      center: { x: width - r, y: height - r },
      cw: false,
    },
    { type: 'line', start: { x: width - r, y: height }, end: { x: r, y: height } },
    {
      type: 'arc',
      start: { x: r, y: height },
      end: { x: 0, y: height - r },
      center: { x: r, y: height - r },
      cw: false,
    },
    { type: 'line', start: { x: 0, y: height - r }, end: { x: 0, y: r } },
    {
      type: 'arc',
      start: { x: 0, y: r },
      end: { x: r, y: 0 },
      center: { x: r, y: r },
      cw: false,
    },
  ];
}

function buildPolygonOutline(points: Point[]): PathSeg[] {
  const segs: PathSeg[] = [];
  for (let i = 0; i < points.length; i++) {
    const start = points[i]!;
    const end = points[(i + 1) % points.length]!;
    segs.push({ type: 'line', start, end });
  }
  return segs;
}

// ---------------------------------------------------------------------------
// Zod schemas
// ---------------------------------------------------------------------------

const LAYER_IDS = [
  'F.Cu',
  'In1.Cu',
  'In2.Cu',
  'In3.Cu',
  'In4.Cu',
  'B.Cu',
  'F.Silk',
  'B.Silk',
  'F.Mask',
  'B.Mask',
  'F.Paste',
  'B.Paste',
  'Edge',
] as const;
const layerIdSchema = z.enum(LAYER_IDS);

// Layers accepted by the screenshot tool: real LayerIds plus the two label
// pseudo-layers (pad numbers / net names). See engine `splitLabelLayers`.
const screenshotLayerSchema = z.union([
  layerIdSchema,
  z.enum([LABEL_PADS_LAYER, LABEL_NETS_LAYER]),
]);

const pointSchema = z.object({ x: z.number().describe('X in mm'), y: z.number().describe('Y in mm') });

const pathSegSchema = z.union([
  z.object({
    type: z.literal('line'),
    start: pointSchema,
    end: pointSchema,
  }),
  z.object({
    type: z.literal('arc'),
    start: pointSchema,
    end: pointSchema,
    center: pointSchema,
    cw: z.boolean().describe('true = clockwise sweep from start to end, false = counter-clockwise'),
  }),
]);

const sideSchema = z.enum(['top', 'bottom']);

const regionSchema = z.object({
  minX: z.number().describe('Region min X in mm'),
  minY: z.number().describe('Region min Y in mm'),
  maxX: z.number().describe('Region max X in mm'),
  maxY: z.number().describe('Region max Y in mm'),
});

// ---------------------------------------------------------------------------
// Server construction
// ---------------------------------------------------------------------------

/**
 * Build a fresh McpServer wired to `ctx`. Called once per HTTP request in
 * stateless mode (see http.ts) -- cheap since it just registers closures over
 * `ctx`, no board state lives on the McpServer itself.
 */
export function createMcpServer(ctx: McpContext): McpServer {
  const server = new McpServer({ name: 'flamingo', version: createRequire(import.meta.url)('../package.json').version });

  server.registerTool(
    'new_board',
    {
      description: 'Create a new, empty PCB board, replacing whatever board is currently loaded.',
      inputSchema: {
        name: z.string().describe('Board name'),
        copperLayers: z
          .union([z.literal(2), z.literal(4), z.literal(6)])
          .describe('Number of copper layers: 2, 4, or 6'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Overwrite the destination .flamingo file if it already exists (default false)'),
      },
    },
    async ({ name, copperLayers, overwrite }) => {
      const board = newBoard(name, copperLayers);
      const safeName = name.replace(/[^a-zA-Z0-9_-]+/g, '_') || 'board';
      const filePath = join(ctx.projectDir, `${safeName}.flamingo`);
      if (!overwrite && existsSync(filePath)) {
        return errorResult(`"${filePath}" already exists — pass overwrite: true to replace it.`);
      }
      ctx.doc.resetBoard(board, filePath, true);
      try {
        await ctx.doc.save();
      } catch (err) {
        return errorResult(`board created but failed to save: ${err instanceof Error ? err.message : String(err)}`);
      }
      return textResult(`Created new board "${name}" (${copperLayers}-layer) — saved to ${filePath}`);
    },
  );

  server.registerTool(
    'import_board',
    {
      description:
        'Import an EasyEDA Pro project (.epro) as a new Flamingo board: outline, components with their original footprints, nets, tracks, vias, pours, and mounting holes. Writes a .flamingo file inside the project and opens it. 2-layer boards only so far.',
      inputSchema: {
        source: z.string().describe('Path to the .epro file (absolute, or relative to the project directory)'),
        path: z
          .string()
          .describe('Destination .flamingo path inside the project directory for the imported board'),
        pcb: z.string().optional().describe('PCB document name inside the project, when it has more than one'),
        overwrite: z
          .boolean()
          .optional()
          .describe('Overwrite the destination .flamingo file if it already exists (default false)'),
      },
    },
    async ({ source, path, pcb, overwrite }) => {
      const src = resolve(isAbsolute(source) ? source : join(ctx.projectDir, source));
      const abs = resolve(isAbsolute(path) ? path : join(ctx.projectDir, path));
      if (extname(abs) !== '.flamingo' || !boardSearchRoots(ctx).some((r) => abs.startsWith(r + sep))) {
        return errorResult(`path must be a .flamingo file inside the project (got "${abs}")`);
      }
      if (!overwrite && existsSync(abs)) {
        return errorResult(`"${abs}" already exists — pass overwrite: true to replace it.`);
      }
      let board: Board;
      let warnings: string[];
      try {
        ({ board, warnings } = importEpro(src, { pcbName: pcb }));
      } catch (err) {
        return errorResult(`import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      await mkdir(dirname(abs), { recursive: true });
      ctx.doc.resetBoard(board, abs, true);
      try {
        await ctx.doc.save();
      } catch (err) {
        return errorResult(`imported but failed to save: ${err instanceof Error ? err.message : String(err)}`);
      }
      const summary =
        `Imported "${board.name}" from ${src} -> ${abs}: ${board.components.length} component(s), ` +
        `${board.nets.length} net(s), ${board.tracks.length} track(s), ${board.vias.length} via(s), ` +
        `${board.zones.length} zone(s), ${board.holes.length} hole(s).`;
      const warnText = warnings.length ? `\nWarnings:\n${warnings.map((w) => `- ${w}`).join('\n')}` : '';
      return textResult(summary + warnText + '\nRun run_drc to check it against the Flamingo ruleset.');
    },
  );

  server.registerTool(
    'open_board',
    {
      description: 'Open a board file, replacing whatever board is currently loaded.',
      inputSchema: {
        path: z.string().describe('Path to a .flamingo board file, absolute or relative to the project directory'),
      },
    },
    async ({ path }) => {
      const abs = resolve(isAbsolute(path) ? path : join(ctx.projectDir, path));
      // Same containment rule as POST /api/open: a .flamingo file inside the
      // project — never an arbitrary file elsewhere on disk.
      if (extname(abs) !== '.flamingo' || !boardSearchRoots(ctx).some((r) => abs.startsWith(r + sep))) {
        return errorResult(`path must be a .flamingo file inside the project (got "${abs}")`);
      }
      let data: string;
      try {
        data = await readFile(abs, 'utf8');
      } catch (err) {
        return errorResult(`could not read "${abs}": ${err instanceof Error ? err.message : String(err)}`);
      }
      let board: Board;
      try {
        board = parseBoard(data);
      } catch (err) {
        return errorResult(`invalid board file "${abs}": ${err instanceof Error ? err.message : String(err)}`);
      }
      // open_board is a pure read of an already-on-disk file -- must not
      // mark the doc dirty or schedule a debounced rewrite of the file it
      // just read (see Doc.resetBoard's `persist` param).
      ctx.doc.resetBoard(board, abs, false);
      return textResult(`Opened "${abs}" — board "${board.name}", ${board.copperLayers}-layer, ${board.components.length} component(s)`);
    },
  );

  server.registerTool(
    'save_board',
    {
      description:
        'Save the current board to disk immediately. Pass path to save it under a new name ("save as") — the board keeps working from the new file; the old file is left as last written.',
      inputSchema: {
        path: z
          .string()
          .optional()
          .describe('New .flamingo path to save as, absolute or relative to the project directory. Omit to save in place.'),
      },
    },
    async ({ path }) => {
      try {
        if (path !== undefined) {
          const abs = resolve(isAbsolute(path) ? path : join(ctx.projectDir, path));
          // Same containment rule as open_board/import_board: a .flamingo
          // file inside the project — never an arbitrary path elsewhere.
          if (extname(abs) !== '.flamingo' || !boardSearchRoots(ctx).some((r) => abs.startsWith(r + sep))) {
            return errorResult(`path must be a .flamingo file inside the project (got "${abs}")`);
          }
          await mkdir(dirname(abs), { recursive: true });
          await ctx.doc.saveAs(abs);
          return textResult(`Saved as "${abs}" — future saves target this file.`);
        }
        await ctx.doc.save();
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
      return textResult('Saved.');
    },
  );

  server.registerTool(
    'get_board_state',
    {
      description:
        'Get a compact human-readable summary of the current board: name, layers, outline, components, nets with routed status, and item counts.',
      inputSchema: {},
    },
    () => textResult(summarizeBoardState(ctx.doc.board, ctx.doc.lastSaveError)),
  );

  server.registerTool(
    'describe_connections',
    { description: 'Get a plain-English, per-net description of what is connected to what.', inputSchema: {} },
    () => textResult(describeConnections(ctx.doc.board)),
  );

  server.registerTool(
    'parts_search',
    {
      description:
        'Search LCSC/EasyEDA parts by keyword. NOTE: search is keyword/relevance-ranked, not parametric — an exact or near-exact MPN (e.g. "0603WAF1002T5E") or descriptive terms work much better than a parametric query like "10k 0603".',
      inputSchema: {
        query: z.string().describe('Search keywords — prefer an MPN or descriptive terms'),
        limit: z.number().int().positive().max(100).optional().describe('Max results to return (default 25)'),
      },
    },
    async ({ query, limit }) => {
      let results: PartInfo[];
      try {
        results = await ctx.partsApi.searchParts(query, limit !== undefined ? { limit } : undefined);
      } catch (err) {
        return errorResult(`parts_search failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (results.length === 0) return textResult('No results.');
      const lines = results.map((p) => {
        const stock = p.stock !== undefined ? `stock ${p.stock}` : 'stock unknown';
        return `${p.lcsc} | ${p.description || p.mpn} ${p.package ? p.package : ''} | ${p.basic ? 'Basic' : 'Extended'} | ${stock} | ${p.mfr} ${p.mpn}`.replace(/\s+/g, ' ');
      });
      return textResult(lines.join('\n'));
    },
  );

  server.registerTool(
    'parts_get',
    {
      description:
        'Fetch full part info and footprint pad list for an LCSC part (so you know pin numbers before wiring it up).',
      inputSchema: { lcsc: z.string().describe('LCSC part number, e.g. "C25804"') },
    },
    async ({ lcsc }) => {
      let footprint: Footprint;
      let info: PartInfo;
      try {
        ({ footprint, info } = await ctx.partsApi.fetchPart(lcsc));
      } catch (err) {
        return errorResult(`parts_get failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const lines: string[] = [];
      lines.push(
        `${info.lcsc} | ${info.mpn} | ${info.mfr} | ${info.package} | ${info.basic ? 'Basic' : 'Extended'}${info.description ? ` | ${info.description}` : ''}`,
      );
      if (info.datasheet) lines.push(`Datasheet: ${info.datasheet} (fetch the PDF with datasheet_get)`);
      lines.push(`Footprint: ${footprint.name} (${footprint.pads.length} pad(s))`);
      for (const pad of footprint.pads) {
        const drill = pad.drill ? `, drill ${fmt(pad.drill.diameter)}mm${pad.drill.plated ? '' : ' (unplated)'}` : '';
        lines.push(
          `  pad ${pad.number}: ${pad.shape} at (${fmt(pad.at.x)}, ${fmt(pad.at.y)}) size ${fmt(pad.size.w)}x${fmt(pad.size.h)}mm, ${pad.layer}${drill}`,
        );
      }
      return textResult(lines.join('\n'));
    },
  );

  server.registerTool(
    'datasheet_get',
    {
      description:
        "Fetch the datasheet PDF for an LCSC part. Resolves the part's datasheet link (usually an LCSC product page) to the actual PDF, validates it, and caches it under ~/.flamingo/datasheets/. When a board file is open, also copies it to <board dir>/datasheets/<MPN>-<LCSC>.pdf.",
      inputSchema: {
        lcsc: z.string().describe('LCSC part number, e.g. "C21190"'),
        refresh: z.boolean().optional().describe('Re-fetch even if a cached PDF exists (default false)'),
      },
    },
    async ({ lcsc, refresh }) => {
      const boardDir = ctx.doc.filePath ? dirname(ctx.doc.filePath) : undefined;
      const result = await getDatasheet(lcsc, {
        ...(refresh !== undefined ? { refresh } : {}),
        ...(boardDir ? { boardDir } : {}),
      });
      if (!result.ok) return errorResult(result.error);
      const kb = (result.bytes / 1024).toFixed(1);
      const lines = [
        `Datasheet for ${result.lcsc}${result.mpn ? ` (${result.mpn})` : ''} — ${kb} KB${result.fromCache ? ' (from cache)' : ''}`,
        `Saved to: ${result.path}`,
      ];
      if (result.projectPath) {
        lines.push(`Cache copy: ${result.cachePath}`);
      }
      lines.push(`Source: ${result.sourceUrl}`);
      return textResult(lines.join('\n'));
    },
  );

  server.registerTool(
    'place_component',
    {
      description:
        'Fetch a part\'s footprint by LCSC number and place it on the board under a reference designator. Position is auto-assigned if x/y are omitted.',
      inputSchema: {
        lcsc: z.string().describe('LCSC part number to fetch the footprint for, e.g. "C25804"'),
        refdes: z.string().describe('Reference designator, e.g. "R1", "U3" — must be unique on the board'),
        x: z.number().optional().describe('X position in mm. Omit to auto-place.'),
        y: z.number().optional().describe('Y position in mm. Omit to auto-place.'),
        rotation: z.number().optional().describe('Rotation in degrees CCW (default 0)'),
        side: sideSchema.optional().describe('Board side (default "top")'),
        value: z
          .string()
          .optional()
          .describe(
            'Value field override — the bare value only, e.g. "10k", "100nF". Becomes the BOM Comment: JLCPCB flags one LCSC part appearing under different Comments, so never bake nets or functions into it ("4.7k SDA", "SGM3732 W" are wrong — that context belongs in role). DRC enforces this (bom-comment-conflict).',
          ),
        role: z
          .string()
          .optional()
          .describe('Plain-English note on what this part is for on this board, e.g. "Decouples the 3V3 rail at U2" or "I2C pull-up on SDA". Shown in the UI selection panel; never exported to the BOM — per-instance context goes here, not in value.'),
      },
    },
    async ({ lcsc, refdes, x, y, rotation, side, value, role }) => {
      let footprint: Footprint;
      let info: PartInfo;
      try {
        ({ footprint, info } = await ctx.partsApi.fetchPart(lcsc));
      } catch (err) {
        return errorResult(`could not fetch part "${lcsc}": ${err instanceof Error ? err.message : String(err)}`);
      }
      const n = ctx.doc.board.components.length;
      const at: Point = { x: x ?? 5 + 5 * n, y: y ?? 5 };
      const op: Op = {
        op: 'placeComponent',
        refdes,
        lcsc,
        footprint,
        at,
        rotation: rotation ?? 0,
        side: side ?? 'top',
        fields: {
          // Bare value only (per CLAUDE.md: becomes the BOM Comment) -- the
          // MPN is a reasonable stand-in when nothing was given; the long
          // free-text `description` field must never land here (see the
          // `description` field just below it, which does carry that text).
          value: value ?? info.mpn ?? undefined,
          description: info.description,
          role,
          mfr: info.mfr,
          package: info.package,
          basic: info.basic,
        },
      };
      return applyAndReport(ctx, op, (result) => {
        const comp = result.board.components.find((c) => c.refdes === refdes)!;
        return `Placed ${formatComponent(comp)}`;
      });
    },
  );

  server.registerTool(
    'move_component',
    {
      description: 'Move, rotate, and/or flip an existing component.',
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component to move'),
        x: z.number().optional().describe('New X position in mm (omit to keep current X)'),
        y: z.number().optional().describe('New Y position in mm (omit to keep current Y)'),
        rotation: z.number().optional().describe('New rotation in degrees CCW (omit to keep current)'),
        side: sideSchema.optional().describe('New board side (omit to keep current)'),
      },
    },
    ({ refdes, x, y, rotation, side }) => {
      let at: Point | undefined;
      const board = ctx.doc.board;
      const comp = board.components.find((c) => c.refdes === refdes);
      if (x !== undefined || y !== undefined) {
        if (!comp) return errorResult(`Unknown refdes "${refdes}"`);
        at = { x: x ?? comp.at.x, y: y ?? comp.at.y };
      }
      const moveOp: Op = { op: 'moveComponent', refdes, at, rotation, side };

      // Gather connected line-track endpoints on the PRE-move board so
      // moving/rotating/flipping a component rubber-bands its traces along
      // (parity with the UI drag), instead of silently detaching them --
      // Track.seg is absolute world points and knows nothing about the pad
      // it used to be anchored to.
      const hits = comp
        ? comp.footprint.pads.flatMap((pad) =>
            tracksAtPad(board, refdes, pad.number).map((h) => ({ ...h, padNumber: pad.number })),
          )
        : [];
      if (comp && hits.length > 0) {
        // Post-move pad anchors: clone the board, apply the move, then read
        // each pad's new world position off the shadow copy.
        const after = structuredClone(board);
        const ac = after.components.find((c) => c.refdes === refdes)!;
        if (at !== undefined) ac.at = at;
        if (rotation !== undefined) ac.rotation = rotation;
        if (side !== undefined) ac.side = side;
        const newAnchor = (padNumber: string): Point => {
          const pad = ac.footprint.pads.find((p) => p.number === padNumber)!;
          return padWorld(ac, pad).at;
        };
        const moves = hits.map((h) => ({ trackId: h.trackId, end: h.end, newAt: newAnchor(h.padNumber) }));
        const { removeIds, add } = rubberBandReshape(board, moves);
        if (removeIds.length > 0 || add.length > 0) {
          const txOp: Op = { op: 'transaction', ops: [moveOp, { op: 'reshapeTracks', remove: removeIds, add }] };
          return applyAndReport(ctx, txOp, (result) => {
            const c = result.board.components.find((c2) => c2.refdes === refdes)!;
            return `Moved ${formatComponent(c)}`;
          });
        }
      }
      return applyAndReport(ctx, moveOp, (result) => {
        const c = result.board.components.find((c2) => c2.refdes === refdes)!;
        return `Moved ${formatComponent(c)}`;
      });
    },
  );

  server.registerTool(
    'remove_component',
    {
      description: 'Remove a component from the board (also drops its pins from any nets).',
      inputSchema: { refdes: z.string().describe('Reference designator of the component to remove') },
    },
    ({ refdes }) => {
      const op: Op = { op: 'removeComponent', refdes };
      return applyAndReport(ctx, op, () => `Removed ${refdes}`);
    },
  );

  server.registerTool(
    'set_component_label',
    {
      description:
        "Override where a component's auto-placed refdes silk label sits: pin its centre at x/y (world mm; it then rides along with the part), hide it (JLCPCB assembly reads the CPL, not the legend), or pass auto: true to return to automatic placement. Use it to clear silk-over-pad DRC hits the automatic solver cannot resolve in dense areas.",
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component'),
        x: z.number().optional().describe('Label centre X in mm (pass with y to pin the label)'),
        y: z.number().optional().describe('Label centre Y in mm (pass with x to pin the label)'),
        hidden: z.boolean().optional().describe('true to drop the label from silk, DRC and export; false to show it again'),
        auto: z.boolean().optional().describe('true to remove any override (position and hidden) and restore automatic placement'),
      },
    },
    ({ refdes, x, y, hidden, auto }) => {
      const comp = ctx.doc.board.components.find((c) => c.refdes === refdes);
      if (!comp) return errorResult(`Unknown refdes "${refdes}"`);
      if (auto) {
        const op: Op = { op: 'setComponentLabel', refdes };
        return applyAndReport(ctx, op, () => `${refdes} label: automatic placement`);
      }
      if ((x === undefined) !== (y === undefined)) return errorResult('Pass both x and y to pin the label');
      if (x === undefined && hidden === undefined) return errorResult('Nothing to do: pass x/y, hidden, or auto: true');
      const label: { offset?: Point; hidden?: boolean } = { ...comp.label };
      if (x !== undefined && y !== undefined) label.offset = { x: x - comp.at.x, y: y - comp.at.y };
      if (hidden !== undefined) label.hidden = hidden;
      if (label.hidden !== true) delete label.hidden;
      const op: Op = { op: 'setComponentLabel', refdes, label };
      const what = label.hidden ? 'hidden' : label.offset ? `pinned at (${x ?? comp.at.x + label.offset.x}, ${y ?? comp.at.y + label.offset.y})` : 'automatic placement';
      return applyAndReport(ctx, op, () => `${refdes} label: ${what}`);
    },
  );

  server.registerTool(
    'set_component_silk',
    {
      description:
        "Hide or show a component's footprint silk items (the outline lines/arcs that come with the LCSC footprint). Use hidden: true for parts packed so tightly that their outline lands on a neighbour's pad (silk-over-pad DRC); the refdes label is unaffected (see set_component_label).",
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component'),
        hidden: z.boolean().describe('true to drop the footprint silk from render, DRC and export; false to restore it'),
      },
    },
    ({ refdes, hidden }) => {
      if (!ctx.doc.board.components.some((c) => c.refdes === refdes)) return errorResult(`Unknown refdes "${refdes}"`);
      const op: Op = { op: 'setComponentSilk', refdes, hidden };
      return applyAndReport(ctx, op, () => `${refdes} footprint silk: ${hidden ? 'hidden' : 'shown'}`);
    },
  );

  server.registerTool(
    'set_component_model',
    {
      description:
        "Give a component its own 3D model, for a part EasyEDA has no model for (it draws as a flat block in the 3D view and the STEP HD export). file is an OBJ beside the board file (path relative to it): millimetres, +Z up, colours as inline 'newmtl NAME / Kd r g b / endmtl' blocks with 'usemtl NAME' before the faces. The model's box is centred on origin (footprint mm, default the part's origin) with its bottom z above the board face; rotation turns it first. Omit file to go back to the LCSC part's model.",
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component'),
        file: z.string().optional().describe('OBJ path relative to the board file, e.g. models/u201.obj; omit to remove the model'),
        origin: z.object({ x: z.number(), y: z.number() }).optional().describe('Where the centre of the model box sits, footprint mm (default 0, 0)'),
        z: z.number().optional().describe('Height of the model bottom above the board face, mm (default 0)'),
        rotation: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('Degrees about x, y, z applied to the model before it is placed'),
      },
    },
    ({ refdes, file, origin, z: zMm, rotation }) => {
      if (!ctx.doc.board.components.some((c) => c.refdes === refdes)) return errorResult(`Unknown refdes "${refdes}"`);
      const op: Op = { op: 'setComponentModel', refdes, ...(file !== undefined && { model: { file, ...(origin && { originMm: origin }), ...(zMm !== undefined && { zMm }), ...(rotation && { rotationDeg: rotation }) } }) };
      return applyAndReport(ctx, op, () => (file === undefined ? `${refdes} model: the LCSC part's` : `${refdes} model: ${file}`));
    },
  );

  server.registerTool(
    'set_cpl_rotation',
    {
      description:
        "Add a rotation offset (degrees CCW) to one part's row in the CPL placement file, for parts whose JLCPCB library image is turned relative to the footprint (pin 1 lands on the wrong corner in JLC's placement preview). Changes the CPL only: the part, its pads and its copper do not move. offset 0 clears it.",
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component'),
        offset: z.number().describe('Degrees CCW added to the CPL rotation after the side rule, e.g. 90, 180, 270; 0 clears'),
      },
    },
    ({ refdes, offset }) => {
      const op: Op = { op: 'setCplRotationOffset', refdes, offset };
      return applyAndReport(ctx, op, () => {
        const v = ctx.doc.board.components.find((c) => c.refdes === refdes)?.cplRotationOffset;
        return `${refdes} CPL rotation offset: ${v === undefined ? 'none' : `${v} deg`}`;
      });
    },
  );

  server.registerTool(
    'set_pad_paste',
    {
      description:
        'Override stencil paste on one pad of a placed part. paste: false on an SMD pad leaves it bare (test / pogo pads that must stay flat); paste: true on a through-hole pad adds paste-in-hole (legs reflowed on the SMT line). Omit paste to restore the default (SMD pads get paste, through pads do not). The solder-mask opening is unaffected.',
      inputSchema: {
        refdes: z.string().describe('Reference designator of the component'),
        pad: z.string().describe('Pad number as listed by parts_get, e.g. "1" or "A6"; every pad with that number is changed'),
        paste: z.boolean().optional().describe('true = paste, false = no paste, omitted = default for the pad type'),
      },
    },
    ({ refdes, pad, paste }) => {
      const op: Op = { op: 'setPadPaste', refdes, pad, paste };
      return applyAndReport(ctx, op, () => `${refdes}.${pad} paste: ${paste === undefined ? 'default' : paste ? 'on' : 'off'}`);
    },
  );

  server.registerTool(
    'connect_pins',
    {
      description: 'Connect one or more pins to a net (creating the net if it does not already exist).',
      inputSchema: {
        net: z.string().describe('Net name, e.g. "GND", "VCC" — created if it does not exist'),
        pins: z.array(z.string()).min(1).describe('Pin refs in "REFDES.PADNUMBER" form, e.g. ["R1.1", "C1.2"]'),
      },
    },
    ({ net, pins }) => {
      const op: Op = { op: 'connectPins', net, pins };
      return applyAndReport(ctx, op, () => `Connected ${pins.join(', ')} to net "${net}"`);
    },
  );

  server.registerTool(
    'disconnect_pins',
    {
      description: 'Remove one or more pins from whatever net they belong to.',
      inputSchema: {
        pins: z.array(z.string()).min(1).describe('Pin refs in "REFDES.PADNUMBER" form to disconnect'),
      },
    },
    ({ pins }) => {
      const op: Op = { op: 'disconnectPins', pins };
      return applyAndReport(ctx, op, () => `Disconnected ${pins.join(', ')}`);
    },
  );

  server.registerTool(
    'create_net_class',
    {
      description: 'Define a net class with track/via routing rules.',
      inputSchema: {
        name: z.string().describe('Net class name'),
        trackWidth: z.number().positive().describe('Default track width in mm'),
        clearance: z.number().positive().describe('Minimum copper clearance in mm'),
        viaDrill: z.number().positive().describe('Via drill diameter in mm'),
        viaDiameter: z.number().positive().describe('Via pad diameter in mm'),
      },
    },
    ({ name, trackWidth, clearance, viaDrill, viaDiameter }) => {
      const netClass: NetClass = { name, trackWidth, clearance, viaDrill, viaDiameter };
      const op: Op = { op: 'createNetClass', netClass };
      return applyAndReport(ctx, op, () => `Created net class "${name}"`);
    },
  );

  server.registerTool(
    'assign_net_class',
    {
      description: 'Assign an existing net to an existing net class.',
      inputSchema: {
        net: z.string().describe('Net name'),
        class: z.string().describe('Net class name (must already exist — see create_net_class)'),
      },
    },
    ({ net, class: className }) => {
      const op: Op = { op: 'assignNetClass', net, class: className };
      return applyAndReport(ctx, op, () => `Assigned net "${net}" to class "${className}"`);
    },
  );

  server.registerTool(
    'set_board_outline',
    {
      description:
        'Set the board outline. For "rect", give width/height (and optional cornerRadius for rounded corners). For "polygon", give a list of vertices (closed automatically). For "path", give a raw list of line/arc PathSegs.',
      inputSchema: {
        shape: z.enum(['rect', 'polygon', 'path']).describe('Outline shape kind'),
        width: z.number().positive().optional().describe('Rect width in mm (required for shape="rect")'),
        height: z.number().positive().optional().describe('Rect height in mm (required for shape="rect")'),
        cornerRadius: z
          .number()
          .nonnegative()
          .optional()
          .describe('Rect corner radius in mm; 0 or omitted = square corners'),
        points: z.array(pointSchema).min(3).optional().describe('Polygon vertices in mm (required for shape="polygon")'),
        segs: z.array(pathSegSchema).min(1).optional().describe('Raw PathSeg list (required for shape="path")'),
      },
    },
    ({ shape, width, height, cornerRadius, points, segs }) => {
      let outline: PathSeg[];
      if (shape === 'rect') {
        if (width === undefined || height === undefined) {
          return errorResult('shape="rect" requires both width and height');
        }
        outline = buildRectOutline(width, height, cornerRadius ?? 0);
      } else if (shape === 'polygon') {
        if (!points) return errorResult('shape="polygon" requires points');
        outline = buildPolygonOutline(points);
      } else {
        if (!segs) return errorResult('shape="path" requires segs');
        outline = segs as PathSeg[];
      }
      const op: Op = { op: 'setOutline', outline };
      return applyAndReport(ctx, op, () => `Set board outline (${outline.length} segment(s))`);
    },
  );

  server.registerTool(
    'set_board_thickness',
    {
      description:
        'Set the finished board thickness in mm (1.6 on a new board). It is a fab order setting: Gerbers do not carry it, so order the same thickness. The 3D view and the STEP exports draw the board this thick, with top-side parts on its top face.',
      inputSchema: { thickness: z.number().positive().max(10).describe('Board thickness in mm, e.g. 0.8, 1.6, 2.0') },
    },
    ({ thickness }) => applyAndReport(ctx, { op: 'setBoardMeta', thickness }, () => `Board thickness ${thickness} mm`),
  );

  server.registerTool(
    'set_board_mask',
    {
      description:
        'Set the solder mask colour (purple on a new board). It is a fab order setting: Gerbers do not carry it, so order the same colour. The 3D view and the STEP exports draw the board in it, with the silk ink a fab prints on that mask (black on white).',
      inputSchema: { mask: z.enum(Object.keys(MASKS) as [keyof typeof MASKS, ...(keyof typeof MASKS)[]]).describe('Solder mask colour') },
    },
    ({ mask }) => applyAndReport(ctx, { op: 'setBoardMeta', mask }, () => `Solder mask ${mask}`),
  );

  server.registerTool(
    'add_keepout',
    {
      description: 'Add a keepout area blocking copper and/or vias.',
      inputSchema: {
        layers: z.union([z.literal('all'), z.array(layerIdSchema)]).describe('Layers this keepout applies to, or "all"'),
        polygon: z.array(pointSchema).min(3).describe('Polygon vertices in mm'),
        copper: z.boolean().optional().describe('Block copper pours/tracks in this area (default true)'),
        via: z.boolean().optional().describe('Block vias in this area (default true)'),
        pour: z.boolean().optional().describe('Block copper POUR/fill here without flagging tracks/pads or blocking the router (for RF antenna keepouts)'),
      },
    },
    ({ layers, polygon, copper, via, pour }) => {
      const keepout: Omit<Keepout, 'id'> = {
        layers,
        polygon,
        keepout: { copper: copper ?? true, via: via ?? true, pour: pour ?? false },
      };
      const op: Op = { op: 'addKeepout', keepout };
      return applyAndReport(ctx, op, (result) => `Added keepout ${result.createdIds[0]}`);
    },
  );

  server.registerTool(
    'add_zone',
    {
      description: 'Add a copper pour zone for a net on a layer.',
      inputSchema: {
        layer: layerIdSchema.describe('Copper layer for this zone'),
        net: z.string().describe('Net name this zone pours copper for'),
        polygon: z.array(pointSchema).min(3).describe('Zone outline vertices in mm'),
        clearance: z.number().positive().describe('Clearance from other copper in mm'),
        minWidth: z.number().positive().describe('Minimum copper width in mm'),
        thermalGap: z.number().nonnegative().describe('Thermal relief gap in mm'),
        thermalSpokeWidth: z.number().positive().describe('Thermal relief spoke width in mm'),
      },
    },
    ({ layer, net, polygon, clearance, minWidth, thermalGap, thermalSpokeWidth }) => {
      const zone: Omit<Zone, 'id' | 'fill'> = {
        layer,
        net,
        polygon,
        clearance,
        minWidth,
        thermal: { gap: thermalGap, spokeWidth: thermalSpokeWidth },
      };
      const op: Op = { op: 'addZone', zone };
      return applyAndReport(ctx, op, (result) => `Added zone ${result.createdIds[0]} for net "${net}"`);
    },
  );

  server.registerTool(
    'add_mounting_hole',
    {
      description:
        'Add a mounting hole. Provide slotLength (> drill) to mill a slot (G85) instead of a round hole -- e.g. a slot to pass a display flex cable through the board. Provide countersink to cut a cone for a flat-head screw into one face of a round hole: it is drawn in 2D and 3D, cut into the STEP board, kept clear of pour copper, and run_drc flags copper or a courtyard in it. To change or countersink an existing hole, remove_item it (ids are listed by get_board_state) and add it again.',
      inputSchema: {
        x: z.number().describe('X position in mm'),
        y: z.number().describe('Y position in mm'),
        drill: z.number().positive().describe('Drill diameter in mm (the slot swept width)'),
        padDiameter: z.number().positive().describe('Pad/annular ring diameter in mm (>= drill)'),
        plated: z.boolean().optional().describe('Plated (copper-lined) hole (default true)'),
        slotLength: z
          .number()
          .optional()
          .describe('Slot total length in mm along the rotated long axis; > drill makes a milled slot (G85)'),
        rotation: z
          .number()
          .optional()
          .describe('Slot long-axis orientation in degrees CCW (0 = along +x). Default 0.'),
        countersink: z
          .object({
            diameter: z.number().positive().describe('Diameter across the cone at the board face in mm (> drill)'),
            angle: z.number().optional().describe('Included angle of the cone in degrees (default 90)'),
            side: z.enum(['top', 'bottom']).describe('Board face the cone is cut into'),
          })
          .optional()
          .describe('Countersink for a flat-head screw. Round holes only; the cone must be shallower than the board.'),
      },
    },
    ({ x, y, drill, padDiameter, plated, slotLength, rotation, countersink }) => {
      if (padDiameter < drill) {
        return errorResult(`padDiameter (${padDiameter}) must be >= drill (${drill})`);
      }
      if (slotLength !== undefined && slotLength <= drill) {
        return errorResult(`slotLength (${slotLength}) must be > drill (${drill}) to make a slot`);
      }
      const hole: Omit<MountingHole, 'id'> = {
        at: { x, y },
        drill,
        padDiameter,
        plated: plated ?? true,
        ...(slotLength !== undefined ? { slotLength } : {}),
        ...(rotation !== undefined ? { rotation } : {}),
        ...(countersink ? { countersink } : {}),
      };
      // The addHole op refuses a countersink that cannot be cut (countersinkError).
      const op: Op = { op: 'addHole', hole };
      return applyAndReport(
        ctx,
        op,
        (result) =>
          `Added mounting hole ${result.createdIds[0]} at (${fmt(x)}, ${fmt(y)})` +
          (countersink ? `, ${describeCountersink(countersink)}` : ''),
      );
    },
  );

  server.registerTool(
    'add_silk_text',
    {
      description: 'Add silkscreen text.',
      inputSchema: {
        layer: z.enum(['F.Silk', 'B.Silk']).describe('Silkscreen layer'),
        x: z.number().describe('X position in mm'),
        y: z.number().describe('Y position in mm'),
        text: z.string().min(1).describe('Text content'),
        height: z.number().positive().describe('Text height in mm'),
        rotation: z.number().optional().describe('Rotation in degrees CCW (default 0)'),
      },
    },
    ({ layer, x, y, text, height, rotation }) => {
      const silkText: Omit<SilkText, 'id'> = { layer, at: { x, y }, text, height, rotation: rotation ?? 0 };
      const op: Op = { op: 'addSilkText', text: silkText };
      return applyAndReport(ctx, op, (result) => `Added silk text ${result.createdIds[0]}: "${text}"`);
    },
  );

  const silkPointSchema = z.object({
    x: z.number().describe('X position in mm'),
    y: z.number().describe('Y position in mm'),
  });

  server.registerTool(
    'add_silk_line',
    {
      description:
        'Add silkscreen line(s) for mechanical reference outlines (e.g. the display glass or FPC-tail footprint drawn on the legend layer). Provide either a single segment (start + end, a loose silk line) or a `polyline` of >= 3 points, which becomes ONE silk group of connected segments that moves/scales/deletes as a unit (see edit_silk_group).',
      inputSchema: {
        layer: z.enum(['F.Silk', 'B.Silk']).describe('Silkscreen layer'),
        start: silkPointSchema.optional().describe('Segment start {x,y} in mm (single-segment form)'),
        end: silkPointSchema.optional().describe('Segment end {x,y} in mm (single-segment form)'),
        polyline: z
          .array(silkPointSchema)
          .optional()
          .describe('Ordered points {x,y} in mm; creates N-1 connected segments (reference-outline form)'),
        width: z.number().positive().optional().describe('Line width in mm (default 0.15)'),
        name: z.string().optional().describe('Group name for a polyline outline (default "Outline")'),
      },
    },
    ({ layer, start, end, polyline, width, name }) => {
      const w = width ?? 0.15;
      let points: Point[];
      if (polyline !== undefined) {
        if (start !== undefined || end !== undefined) {
          return errorResult('Provide either start+end or polyline, not both');
        }
        if (polyline.length < 2) {
          return errorResult('polyline needs at least 2 points to make a segment');
        }
        points = polyline;
      } else {
        if (start === undefined || end === undefined) {
          return errorResult('Provide start and end (or a polyline)');
        }
        points = [start, end];
      }
      if (points.length === 2) {
        const line: Omit<SilkLine, 'id'> = { layer, start: points[0]!, end: points[1]!, width: w };
        return applyAndReport(ctx, { op: 'addSilkLine', line }, (result) => `Added silk line ${result.createdIds[0]} on ${layer}`);
      }
      // A polyline is one shape: store it as a silk group so it moves,
      // scales and deletes as a unit (one undo step, one id).
      const lines = points.slice(0, -1).map((p, i) => ({ start: p, end: points[i + 1]!, width: w }));
      const local = localizeSilkContents({ fills: [], lines, texts: [] });
      const group: Omit<SilkGroup, 'id'> = {
        name: name?.trim() || 'Outline',
        layer,
        rotation: 0,
        scale: 1,
        ...local,
      };
      return applyAndReport(
        ctx,
        { op: 'addSilkGroup', group },
        (result) => `Added silk outline group ${result.createdIds[0]} (${lines.length} segments) on ${layer}`,
      );
    },
  );

  const textEditSchema = z.object({
    index: z.number().int().min(0).describe('Index of the text inside the group (see get_board_state)'),
    text: z.string().min(1).optional().describe('New text'),
    height: z.number().positive().optional().describe('New text height in mm, in the group\'s local (unscaled) frame'),
    rotation: z.number().optional().describe('New local rotation in degrees CCW'),
  });

  server.registerTool(
    'add_silk_graphic',
    {
      description:
        'Import vector artwork (SVG) onto a silkscreen layer as ONE editable silk group: filled shapes become real filled regions in the Gerber legend (no hatching), strokes become lines. The group can then be moved/resized/rotated/mirrored with edit_silk_group or by dragging in the UI. Give the SVG as a file path (svgPath, relative to the project directory) or inline markup (svg). Size it with width OR height in mm (aspect ratio kept; default height 10). Text in the SVG must be converted to outlines first; white shapes are treated as background and dropped.',
      inputSchema: {
        layer: z.enum(['F.Silk', 'B.Silk']).describe('Silkscreen layer'),
        svgPath: z.string().optional().describe('Path to an .svg file (absolute, or relative to the project directory)'),
        svg: z.string().optional().describe('Inline SVG markup (alternative to svgPath)'),
        x: z.number().describe('Centre X of the artwork in mm'),
        y: z.number().describe('Centre Y of the artwork in mm'),
        width: z.number().positive().optional().describe('Artwork width in mm (aspect kept)'),
        height: z.number().positive().optional().describe('Artwork height in mm (aspect kept; default 10 when width is not given)'),
        rotation: z.number().optional().describe('Rotation in degrees CCW (default 0)'),
        mirror: z.boolean().optional().describe('Mirror horizontally (e.g. art meant to read correctly from the back)'),
        name: z.string().optional().describe('Group name (default: the file name, or "Graphic")'),
        tolerance: z.number().positive().optional().describe('Curve simplification tolerance in mm (default 0.01)'),
      },
    },
    async ({ layer, svgPath, svg, x, y, width, height, rotation, mirror, name, tolerance }) => {
      if ((svgPath === undefined) === (svg === undefined)) return errorResult('Provide exactly one of svgPath or svg');
      let src: string;
      let defaultName = 'Graphic';
      if (svgPath !== undefined) {
        const abs = resolve(isAbsolute(svgPath) ? svgPath : join(ctx.projectDir, svgPath));
        try {
          src = await readFile(abs, 'utf8');
        } catch (err) {
          return errorResult(`Could not read "${abs}": ${err instanceof Error ? err.message : String(err)}`);
        }
        defaultName = abs.split(sep).pop()!.replace(/\.svg$/i, '');
      } else src = svg!;
      let art: ReturnType<typeof svgToSilk>;
      try {
        art = svgToSilk(src, { width, height, tolerance });
      } catch (err) {
        return errorResult(`SVG import failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      const group: Omit<SilkGroup, 'id'> = {
        name: name?.trim() || defaultName,
        layer,
        at: { x, y },
        rotation: rotation ?? 0,
        scale: 1,
        ...(mirror ? { mirror: true } : {}),
        fills: art.fills,
        lines: art.lines,
        texts: [],
      };
      const warn = art.warnings.length ? `\nWarnings:\n${art.warnings.map((w) => `- ${w}`).join('\n')}` : '';
      return applyAndReport(
        ctx,
        { op: 'addSilkGroup', group },
        (result) =>
          `Added silk graphic ${result.createdIds[0]} "${group.name}" on ${layer}: ${fmt(art.width)} x ${fmt(art.height)} mm, ` +
          `${art.fills.length} filled shape(s), ${art.lines.length} line(s), centred at (${fmt(x)}, ${fmt(y)}).${warn}\n` +
          'Run run_drc to check it against pads.',
      );
    },
  );

  server.registerTool(
    'edit_silk_group',
    {
      description:
        'Move, resize, rotate, mirror, rename, re-layer a silk group, or change the text inside it. Position (x, y) is the centre of the group\'s bounding box. Resize with width OR height in mm (aspect ratio locked, about the centre) or with an absolute scale factor. Rotation is absolute (degrees CCW, about the centre). Use textEdits to change a text item by index (see get_board_state for the list).',
      inputSchema: {
        id: z.string().describe('Silk group id'),
        x: z.number().optional().describe('New centre X in mm'),
        y: z.number().optional().describe('New centre Y in mm'),
        width: z.number().positive().optional().describe('New bounding-box width in mm (aspect kept)'),
        height: z.number().positive().optional().describe('New bounding-box height in mm (aspect kept)'),
        scale: z.number().positive().optional().describe('New absolute scale factor (1 = as imported)'),
        rotation: z.number().optional().describe('New rotation in degrees CCW'),
        mirror: z.boolean().optional().describe('Mirror horizontally'),
        layer: z.enum(['F.Silk', 'B.Silk']).optional().describe('Move the group to the other silk layer'),
        name: z.string().optional().describe('New name'),
        textEdits: z.array(textEditSchema).optional().describe('Changes to text items inside the group'),
      },
    },
    ({ id, x, y, width, height, scale, rotation, mirror, layer, name, textEdits }) => {
      const board = ctx.doc.board;
      let g = (board.silkGroups ?? []).find((s) => s.id === id);
      if (!g) return errorResult(`No silk group with id "${id}"`);
      if ([width, height, scale].filter((v) => v !== undefined).length > 1) {
        return errorResult('Give at most one of width, height, scale');
      }
      const center = silkGroupCenter(g);
      const step = (t: Pick<SilkGroup, 'at' | 'rotation' | 'scale' | 'mirror'>): void => {
        g = { ...g!, ...t };
      };
      const size = silkGroupSize(g);
      if (width !== undefined) step(rescaleSilkGroupAboutCenter(g, (g.scale * width) / size.width));
      if (height !== undefined) step(rescaleSilkGroupAboutCenter(g, (g.scale * height) / size.height));
      if (scale !== undefined) step(rescaleSilkGroupAboutCenter(g, scale));
      if (mirror !== undefined && mirror !== !!g.mirror) step(setSilkGroupMirror(g, mirror));
      if (rotation !== undefined) step(setSilkGroupRotation(g, rotation));
      step(centerSilkGroupAt(g, { x: x ?? center.x, y: y ?? center.y }));
      const patch: Partial<Omit<SilkGroup, 'id'>> = { at: g.at, rotation: g.rotation, scale: g.scale };
      if (g.mirror !== undefined) patch.mirror = g.mirror;
      if (layer !== undefined) patch.layer = layer;
      if (name !== undefined) patch.name = name;
      if (textEdits?.length) {
        const texts = g.texts.map((t) => ({ ...t }));
        for (const e of textEdits) {
          const t = texts[e.index];
          if (!t) return errorResult(`Group "${id}" has no text at index ${e.index} (it has ${texts.length})`);
          if (e.text !== undefined) t.text = e.text;
          if (e.height !== undefined) t.height = e.height;
          if (e.rotation !== undefined) t.rotation = e.rotation;
        }
        patch.texts = texts;
      }
      return applyAndReport(ctx, { op: 'editSilkGroup', id, group: patch }, (result) => {
        const updated = (result.board.silkGroups ?? []).find((s) => s.id === id)!;
        return `Updated ${describeSilkGroup(updated)}`;
      });
    },
  );

  server.registerTool(
    'group_silk',
    {
      description:
        'Combine loose silk text, silk lines and/or existing silk groups (all on the same layer) into ONE new silk group that moves/resizes/rotates as a unit. Grouping groups flattens them into the new group.',
      inputSchema: {
        ids: z.array(z.string()).min(1).describe('Ids of silk texts, silk lines and/or silk groups'),
        name: z.string().optional().describe('Name for the new group'),
      },
    },
    ({ ids, name }) =>
      applyAndReport(ctx, { op: 'groupSilk', ids, ...(name ? { name } : {}) }, (result) => {
        const g = (result.board.silkGroups ?? []).find((s) => s.id === result.createdIds[0])!;
        return `Grouped ${ids.length} item(s): ${describeSilkGroup(g)}`;
      }),
  );

  server.registerTool(
    'ungroup_silk',
    {
      description:
        'Explode a silk group: its lines and texts become loose silk items at their current placement; each filled shape becomes its own single-shape group (filled art has no loose form).',
      inputSchema: { id: z.string().describe('Silk group id') },
    },
    ({ id }) =>
      applyAndReport(ctx, { op: 'ungroupSilk', id }, (result) => `Ungrouped ${id}: created ${result.createdIds.join(', ') || 'nothing'}`),
  );

  server.registerTool(
    'remove_item',
    {
      description: 'Remove a keepout, zone, mounting hole, silk text, silk line, silk group, track, or via by id.',
      inputSchema: { id: z.string().describe('Item id, as returned by its creating tool') },
    },
    ({ id }) => {
      const op: Op = { op: 'removeItem', id };
      return applyAndReport(ctx, op, () => `Removed item ${id}`);
    },
  );

  server.registerTool(
    'add_track',
    {
      description:
        'Add a straight copper track (a single line segment; the underlying engine addTrack op also supports arcs, but this tool is line-segment-only for simplicity) to an existing net on a copper layer. Width defaults to the net\'s class trackWidth if omitted. The track is locked: autoroute never rips it up or widens it, and routes only what its net still lacks (pass locked:false for a track the autorouter may replace).',
      inputSchema: {
        layer: layerIdSchema.describe('Copper layer for this track'),
        width: z
          .number()
          .positive()
          .optional()
          .describe("Track width in mm (default: the net's class trackWidth)"),
        net: z.string().describe('Net name this track belongs to (must already exist)'),
        start: pointSchema.describe('Track start point in mm'),
        end: pointSchema.describe('Track end point in mm'),
        locked: z.boolean().optional().describe('Keep this track through autoroute (default true)'),
      },
    },
    ({ layer, width, net, start, end, locked }) => {
      const netObj = ctx.doc.board.nets.find((n) => n.name === net);
      const netClass = netObj ? ctx.doc.board.netClasses.find((c) => c.name === netObj.class) : undefined;
      const track: Omit<Track, 'id'> = {
        layer,
        width: width ?? netClass?.trackWidth ?? 0.25,
        net,
        seg: { type: 'line', start, end },
        ...(locked === false ? { locked: false } : {}),
      };
      const op: Op = { op: 'addTrack', track };
      return applyAndReport(
        ctx,
        op,
        (result) => `Added track ${result.createdIds[0]} on ${layer} for net "${net}", width ${fmt(track.width)}mm`,
      );
    },
  );

  server.registerTool(
    'add_via',
    {
      description:
        "Add a via (a plated through-hole that joins copper layers) to an existing net. drill/diameter default from the net's class viaDrill/viaDiameter if omitted. The via is locked: autoroute never removes it (pass locked:false for one it may replace).",
      inputSchema: {
        x: z.number().describe('X position in mm'),
        y: z.number().describe('Y position in mm'),
        net: z.string().describe('Net name this via belongs to (must already exist)'),
        drill: z
          .number()
          .positive()
          .optional()
          .describe("Via drill diameter in mm (default: the net's class viaDrill)"),
        diameter: z
          .number()
          .positive()
          .optional()
          .describe("Via pad diameter in mm (default: the net's class viaDiameter)"),
        locked: z.boolean().optional().describe('Keep this via through autoroute (default true)'),
      },
    },
    ({ x, y, net, drill, diameter, locked }) => {
      const netObj = ctx.doc.board.nets.find((n) => n.name === net);
      const netClass = netObj ? ctx.doc.board.netClasses.find((c) => c.name === netObj.class) : undefined;
      const via: Omit<Via, 'id'> = {
        at: { x, y },
        drill: drill ?? netClass?.viaDrill ?? 0.3,
        diameter: diameter ?? netClass?.viaDiameter ?? 0.6,
        net,
        ...(locked === false ? { locked: false } : {}),
      };
      const op: Op = { op: 'addVia', via };
      return applyAndReport(
        ctx,
        op,
        (result) => `Added via ${result.createdIds[0]} at (${fmt(x)}, ${fmt(y)}) for net "${net}"`,
      );
    },
  );

  server.registerTool(
    'get_ratsnest',
    {
      description:
        'Get the current ratsnest (unrouted airwire) lines. Copper pours count as connections (they are filled on a working copy first), so this agrees with the unconnected-net check of run_drc.',
      inputSchema: {},
    },
    () => {
      const lines = ratsnest(ctx.doc.board);
      if (lines.length === 0) return textResult('No unrouted connections.');
      const text = lines
        .map(
          (l) =>
            `${l.net}: (${fmt(l.from.x)}, ${fmt(l.from.y)}) -> (${fmt(l.to.x)}, ${fmt(l.to.y)})`,
        )
        .join('\n');
      return textResult(text);
    },
  );

  server.registerTool(
    'run_drc',
    {
      description:
        'Run design rule checks (DRC) against the current board using the fab ruleset matching its layer count (JLCPCB 2/4/6-layer capabilities). Copper zones are filled on a working copy first, so the check sees exactly what export_fab gates on. Checks clearance, track width, drill/annular/via-diameter minimums, copper-to-edge, keepouts, hole-to-hole spacing, countersinks (copper or a courtyard in the cut; a cone deeper than the board), courtyard overlap, silk-over-pad (silk text on a pad), unconnected nets, and outline issues. Silk text that only reaches the 0.15mm clearance around a pad, where silk is trimmed, is a non-gating silk-near-pad advisory. Also checks live JLCPCB assembly stock for every placed part: a part with less stock than the board needs is a gating stock-out violation, while low-stock (<100 boards buildable) and unknown-stock findings are reported as non-gating advisories (set FLAMINGO_STOCK_CHECK=off to skip). Returns a report of violations (an empty report means the board is DRC-clean) -- violations are reported as data, not a tool error.',
      inputSchema: {},
    },
    async () => {
      // Check the *filled* board, exactly like /api/drc and the export_fab
      // gate: an unfilled zone's raw outline polygon overlaps every
      // non-pour-net pad, so checking it as copper drowns real findings in
      // phantom clearance noise (observed: ~1225 phantoms on a real board
      // that exports clean). fillAllZones returns a copy -- the live doc's
      // stored zones stay unfilled and nothing lands on the undo log.
      const board = ctx.doc.board.zones.length > 0 ? fillAllZones(ctx.doc.board) : ctx.doc.board;
      const { violations, advisories } = await runDrcWithStock(ctx, board);
      return textResult(formatDrcReport(violations) + formatStockAdvisories(advisories));
    },
  );

  server.registerTool(
    'undo',
    { description: 'Undo the last board-modifying operation.', inputSchema: {} },
    () => {
      const board = ctx.doc.undo();
      if (board === null) return errorResult('Nothing to undo.');
      return textResult('Undid last operation.');
    },
  );

  server.registerTool(
    'redo',
    { description: 'Redo the last undone operation.', inputSchema: {} },
    () => {
      const board = ctx.doc.redo();
      if (board === null) return errorResult('Nothing to redo.');
      return textResult('Redid last undone operation.');
    },
  );

  server.registerTool(
    'unroute',
    {
      description:
        'Remove routed tracks and vias. Give a net name to unroute just that net, or omit to unroute the whole board. Locked copper (drawn with add_track / add_via, or locked with set_locked) stays unless includeLocked is true.',
      inputSchema: {
        net: z.string().optional().describe('Net to unroute (omit to unroute all nets)'),
        includeLocked: z.boolean().optional().describe('Also remove locked tracks and vias (default false)'),
      },
    },
    ({ net, includeLocked }) => {
      const before = ctx.doc.board;
      const op: Op = { op: 'unroute', net, ...(includeLocked ? { includeLocked: true } : {}) };
      return applyAndReport(ctx, op, () => {
        const b = ctx.doc.board;
        const kept = [...b.tracks, ...b.vias].filter((it) => it.locked && (net === undefined || it.net === net)).length;
        const gone = before.tracks.length + before.vias.length - b.tracks.length - b.vias.length;
        return `${net ? `Unrouted net "${net}"` : 'Unrouted all nets'}: ${gone} item(s) removed${kept > 0 ? `, ${kept} locked item(s) kept (includeLocked:true removes them)` : ''}.`;
      });
    },
  );

  server.registerTool(
    'set_locked',
    {
      description:
        'Lock or unlock tracks and vias. Locked copper is never ripped up or widened by autoroute and is handed to Freerouting as fixed; when a net with locked copper has a loose pad, autoroute routes only the missing connection. Give item ids (from get_board_state), net names, or neither for every track and via on the board.',
      inputSchema: {
        locked: z.boolean().describe('true to lock, false to unlock'),
        ids: z.array(z.string()).optional().describe('Track / via ids'),
        nets: z.array(z.string()).optional().describe('Nets whose tracks and vias to lock or unlock'),
      },
    },
    ({ locked, ids, nets }) => {
      const op: Op = { op: 'setLocked', locked, ...(ids ? { ids } : {}), ...(nets ? { nets } : {}) };
      return applyAndReport(ctx, op, () => {
        const b = ctx.doc.board;
        const n = [...b.tracks, ...b.vias].filter((it) => it.locked).length;
        return `${locked ? 'Locked' : 'Unlocked'}; the board now has ${n} locked track(s) and via(s) of ${b.tracks.length + b.vias.length}.`;
      });
    },
  );

  server.registerTool(
    'complete_nets',
    {
      description:
        'Join the loose parts of nets with the native path router: each net\'s disconnected groups are joined, shortest gap first, around all other copper, pads, holes, keepouts and the board edge. Nothing existing is moved or removed, and a net already joined (pours count) is left alone. Use it to finish nets that are partly drawn by hand (a power rail with a loose feedback resistor), or whatever autoroute left split. Fast (seconds) and repeatable: the same board gives the same copper. Reports, for each net it could not finish, why and how close it got.',
      inputSchema: {
        nets: z.array(z.string()).optional().describe('Nets to complete (omit for every net still split)'),
        layers: z.array(layerIdSchema).optional().describe('Copper layers new tracks may use (default: all). With one layer, no vias are placed.'),
        width: z.number().positive().optional().describe("Track width in mm (default: each net's class trackWidth). Narrowed at pads thinner than it."),
        viaDrill: z.number().positive().optional().describe("Via drill in mm (default: each net's class)"),
        viaDiameter: z.number().positive().optional().describe("Via pad diameter in mm (default: each net's class)"),
        clearance: z.number().positive().optional().describe("Copper clearance in mm (default: each net's class clearance; 0.02 mm is kept on top)"),
        timeLimitMs: z.number().int().positive().optional().describe('Stop starting new joins after this long (default 60000)'),
        nodeLimit: z.number().int().positive().optional().describe('How far one search may spread before giving up (default 4000000)'),
        threads: z.number().int().positive().optional().describe('Worker threads (default: all cores; the result does not depend on it)'),
        lock: z.boolean().optional().describe('Lock the copper laid so later autoroute calls keep it (default false)'),
      },
    },
    async (args) => {
      try {
        const result = await runCompleteNets(ctx.doc, ctx.join, args);
        return textResult(formatCompleteNetsSummary(result));
      } catch (err) {
        return errorResult(`complete_nets failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.registerTool(
    'widen_tracks',
    {
      description:
        'Widen under-class-width tracks back toward their net class trackWidth wherever the fattened copper still clears DRC. Segments that cannot widen whole are split so only the span at the pad/obstruction keeps the thin escape width (a neck-down). Runs automatically after autoroute; call directly after manual thin routing.',
      inputSchema: {
        nets: z
          .array(z.string())
          .optional()
          .describe('Nets whose tracks to widen (omit for every net)'),
      },
    },
    ({ nets }) => {
      const op: Op = { op: 'widenTracks', ...(nets && nets.length > 0 ? { nets } : {}) };
      return applyAndReport(ctx, op, (res) =>
        res.createdIds.length === 0
          ? 'No tracks could be widened (everything already at class width or blocked).'
          : `Widened tracks: ${res.createdIds.length} replacement segment(s) written.`,
      );
    },
  );

  server.registerTool(
    'autoroute',
    {
      description:
        'Autoroute the board with Freerouting. Give a list of nets to route only those (existing routes on other nets are respected as obstacles and are never touched), or omit to route the whole board. Locked copper (add_track / add_via / set_locked) is never ripped up: a net that has some is left in place and only its missing connections are routed, at class width, by the native path router. A net its pour already joins is not routed. rerouteOnly redoes part of the board with the rest locked. If Freerouting hits the timeout the call fails and the board is left unchanged. Requires a Java runtime; the freerouting.jar is downloaded on first use.',
      inputSchema: {
        nets: z
          .array(z.string())
          .optional()
          .describe('Nets to route (omit to route every net on the board)'),
        passes: z
          .number()
          .int()
          .positive()
          .optional()
          .describe('Max autorouter passes (default 20)'),
        keepExisting: z
          .boolean()
          .optional()
          .describe('With nets: keep those nets\' existing tracks/vias (hand-placed fanout) as protected copper instead of unrouting them first'),
        timeoutMs: z.number().int().positive().optional().describe('Stop Freerouting after this many ms and fail (default FLAMINGO_ROUTE_TIMEOUT_MS, else 300000)'),
        threads: z.number().int().positive().optional().describe('Freerouting worker threads (default 1, which is what makes a run repeatable)'),
        rerouteOnly: z
          .object({
            nets: z.array(z.string()).optional().describe('Reroute just these nets'),
            region: z
              .object({ x0: z.number(), y0: z.number(), x1: z.number(), y1: z.number() })
              .optional()
              .describe('Rectangle in mm (two opposite corners): only unlocked copper inside it is ripped up and rejoined'),
          })
          .optional()
          .describe('Reroute part of the board (a set of nets, a rectangle, or those nets inside the rectangle) with everything else locked for this call'),
        finish: z.boolean().optional().describe('Join what Freerouting leaves split with the path router (default true)'),
        stitch: z.boolean().optional().describe('Stitch orphaned pour islands with vias at the end (default true)'),
      },
    },
    async ({ nets, passes, keepExisting, timeoutMs, threads, rerouteOnly, finish, stitch }) => {
      try {
        const result = await runAutorouteBroadcast(
          ctx.doc,
          ctx.route,
          { nets, passes, keepExisting, timeoutMs, threads, rerouteOnly, finish, stitch },
          (status) => ctx.doc.emitRouteStatus(status),
          ctx.join,
        );
        return textResult(formatAutorouteSummary(result));
      } catch (err) {
        return errorResult(`autoroute failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
  );

  server.registerTool(
    'export_fab',
    {
      description:
        'Export the fabrication fileset for JLCPCB: gerbers.zip (Gerber X2 + Excellon drills), bom.csv, cpl.csv, plus a bonus board.render.svg reference image. Countersinks are NOT in the drill files (Excellon cannot express them): a countersunk hole is drilled plain, and the countersinks are listed in the reply and in "<board>-countersinks.txt" inside gerbers.zip to pass on to the board house. Runs DRC first and refuses to export (isError) if it finds unwaived violations -- pass waiveDrc:true to export anyway. Defaults outDir to "<directory of the current board file>/fab".',
      inputSchema: {
        outDir: z
          .string()
          .optional()
          .describe('Output directory, absolute or relative to the project directory. Defaults to "<board file dir>/fab"'),
        waiveDrc: z
          .boolean()
          .optional()
          .describe('Export even if DRC finds violations (default false -- export is refused on any violation)'),
      },
    },
    async ({ outDir, waiveDrc }) => {
      const board = ctx.doc.board;
      const filled = fillAllZones(board);
      const { violations, advisories } = await runDrcWithStock(ctx, filled);
      if (violations.length > 0 && !waiveDrc) {
        return errorResult(
          `${formatDrcReport(violations)}${formatStockAdvisories(advisories)}\n\nExport refused; fix the violation(s) above or pass waiveDrc:true to export anyway.`,
        );
      }

      const targetDir = resolveFabOutDir(ctx, outDir);
      let result: { gerberZip: string; bomCsv: string; cplCsv: string };
      try {
        result = await exportFab(board, targetDir);
      } catch (err) {
        return errorResult(`export_fab failed: ${err instanceof Error ? err.message : String(err)}`);
      }

      const lines = [
        `Exported fab outputs to ${targetDir}:`,
        `  ${result.gerberZip}`,
        `  ${result.bomCsv}`,
        `  ${result.cplCsv}`,
      ];
      if (violations.length > 0) {
        lines.push('', `Waived ${violations.length} DRC violation(s):`, formatDrcReport(violations));
      }
      const advisoryBlock = formatStockAdvisories(advisories);
      if (advisoryBlock) lines.push(advisoryBlock.trimStart());
      const csNote = countersinkNote(board);
      if (csNote) lines.push('', csNote.trimEnd());
      return textResult(lines.join('\n'));
    },
  );

  server.registerTool(
    'export_step',
    {
      description:
        'Export the board as a STEP file for mechanical CAD: the board outline extruded 1.6mm with every drill/slot cut through and every countersink cut as a cone, plus one named body per component (courtyard box at a per-package height). Faceted B-rep, millimetres.',
      inputSchema: {
        outDir: z
          .string()
          .optional()
          .describe('Directory to write into (defaults to "<board dir>/fab"). Absolute, or relative to the project directory.'),
      },
    },
    async ({ outDir }) => {
      const targetDir = resolveFabOutDir(ctx, outDir);
      const fileName = `${ctx.doc.board.name.replace(/[^\w.-]+/g, '_') || 'board'}.step`;
      const path = join(targetDir, fileName);
      try {
        await mkdir(targetDir, { recursive: true });
        await writeFile(path, exportStep(ctx.doc.board), 'utf8');
      } catch (err) {
        return errorResult(`export_step failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return textResult(`Wrote ${path}`);
    },
  );

  server.registerTool(
    'export_schematic',
    {
      description:
        'Draw a schematic of the board for documentation and write it as "<board>-schematic.svg" (vector, true scale) plus a PNG. The schematic is generated from the board netlist, there is nothing to draw by hand: parts with three or more pins are blocks with their library symbol and a net label, ground symbol or supply bar on every pin; two-pin parts (R, C, L, D...) are drawn as wired circuits under the block they belong to; nets with the same name are connected. Net names and each part\'s value and role are printed, so name nets and fill in roles before exporting. The reply says which parts had no library symbol and were drawn as a generic box.',
      inputSchema: {
        outDir: z
          .string()
          .optional()
          .describe('Directory to write into (defaults to "<board dir>/fab"). Absolute, or relative to the project directory.'),
        png: z.boolean().optional().describe('Also write the PNG (default true)'),
      },
    },
    async ({ outDir, png }) => {
      const board = ctx.doc.board;
      if (board.components.length === 0) return errorResult('export_schematic: the board has no components');
      const targetDir = resolveFabOutDir(ctx, outDir);
      const base = join(targetDir, schematicFileBase(board.name));
      const written: string[] = [];
      let summary: string[];
      try {
        const result = await boardSchematic(board, symbolLoader(ctx));
        await mkdir(targetDir, { recursive: true });
        await writeFile(`${base}.svg`, result.svg, 'utf8');
        written.push(`${base}.svg`);
        if (png !== false) {
          await writeFile(`${base}.png`, schematicPng(result));
          written.push(`${base}.png`);
        }
        summary = schematicSummary(board, result.schematic);
      } catch (err) {
        return errorResult(`export_schematic failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return textResult([`Wrote ${written.join(' and ')}`, ...summary].join('\n'));
    },
  );

  server.registerTool(
    'screenshot',
    {
      description:
        'Render the current board to a PNG image so you can see it. Unrouted airwires (ratsnest) and DRC violation markers are shown by default -- pass showRatsnest:false / showDrc:false to hide them. Two label overlays -- "labels:pads" (each pad number, cyan) and "labels:nets" (the net each pad belongs to, yellow) -- are ALSO shown by default so you can verify pin/net assignments; pass an explicit layers list to include only the layers/labels you name. Filter to specific layers, zoom to a region, or highlight one net.',
      inputSchema: {
        layers: z
          .array(screenshotLayerSchema)
          .optional()
          .describe(
            'Layers to render (omit for all layers + both label overlays). Include "labels:pads" and/or "labels:nets" to show pad-number / net-name overlays.',
          ),
        region: regionSchema.optional().describe('Zoom to this mm bounding box (omit for the whole board)'),
        highlightNet: z.string().optional().describe('Net name to highlight in cyan'),
        widthPx: z.number().int().positive().optional().describe('Image width in px (default 1200, capped at 2400)'),
        showRatsnest: z.boolean().optional().describe('Overlay unrouted airwires (default true)'),
        showDrc: z.boolean().optional().describe('Overlay DRC violation markers (default true)'),
      },
    },
    ({ layers, region, highlightNet, widthPx, showRatsnest, showDrc }): CallToolResult => {
      const { png, drcCount, ratlineCount } = renderPNGDetailed(ctx.doc.board, {
        layers,
        region,
        highlightNet,
        widthPx,
        showRatsnest,
        showDrc,
      });
      const { width, height } = pngDimensions(png);

      const layerStr = layers && layers.length > 0 ? layers.join(',') : 'all layers';
      const summary = `${width}x${height}px, layers: ${layerStr}, ${drcCount} DRC marker(s), ${ratlineCount} ratline(s)`;

      return {
        content: [
          { type: 'image', data: png.toString('base64'), mimeType: 'image/png' },
          { type: 'text', text: summary },
        ],
      };
    },
  );

  return server;
}
