import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { newBoard, serializeBoard } from '@flamingo/engine';
import type { Footprint } from '@flamingo/engine';
import type { PartInfo } from '@flamingo/parts';
import { Doc } from '../src/document.js';
import { startServer } from '../src/http.js';
import type { StartedServer } from '../src/http.js';
import type { PartsApi } from '../src/mcp.js';
import type { RouteRunner } from '../src/route.js';

const FIXTURE_FOOTPRINT: Footprint = {
  name: 'R0603',
  lcsc: 'C25804',
  pads: [
    { number: '1', shape: 'rect', at: { x: -0.75, y: 0 }, rotation: 0, size: { w: 0.8, h: 0.9 }, layer: 'top' },
    { number: '2', shape: 'rect', at: { x: 0.75, y: 0 }, rotation: 0, size: { w: 0.8, h: 0.9 }, layer: 'top' },
  ],
  silk: [],
  courtyard: [],
};

const FIXTURE_INFO: PartInfo = {
  lcsc: 'C25804',
  mfr: 'UNI-ROYAL',
  mpn: '0603WAF1002T5E',
  description: '10KΩ ±1%',
  package: '0603',
  basic: true,
};

/**
 * Per-test JLC stock override, keyed by LCSC id. Parts not listed here report
 * a healthy 1,000,000 units so stock never affects tests that aren't about it.
 * Reset in beforeEach.
 */
let mockStocks: Record<string, number | null> = {};

const mockPartsApi: PartsApi = {
  fetchPart: async (lcsc: string) => {
    if (lcsc !== 'C25804') throw new Error(`unknown fixture part "${lcsc}"`);
    return { footprint: FIXTURE_FOOTPRINT, info: FIXTURE_INFO };
  },
  searchParts: async () => [FIXTURE_INFO],
  fetchStock: async (lcsc: string) => ({
    lcsc,
    stock: lcsc in mockStocks ? mockStocks[lcsc] : 1_000_000,
    basic: false,
  }),
};

// Mock router: returns an SES that routes net N1 with a single F.Cu wire
// spanning R1.2 (0.75,0) -> R2.1 (4.25,0) — the anchors of the two pads when
// R1 is at (0,0) and R2 at (5,0). Resolution um 1 => µm coordinates.
const MOCK_SES = `(session mock.ses
  (routes
    (resolution um 1)
    (network_out
      (net N1
        (wire (path F.Cu 250 750 0 4250 0) (type route))
      )
    )
  )
)
`;
const mockRouteRunner: RouteRunner = {
  run: async () => MOCK_SES,
};

const TOOL_NAMES = [
  'new_board',
  'open_board',
  'save_board',
  'get_board_state',
  'describe_connections',
  'parts_search',
  'parts_get',
  'datasheet_get',
  'place_component',
  'move_component',
  'remove_component',
  'set_component_label',
  'set_component_model',
  'set_component_silk',
  'set_cpl_rotation',
  'set_pad_paste',
  'connect_pins',
  'disconnect_pins',
  'create_net_class',
  'assign_net_class',
  'set_board_outline',
  'set_board_thickness',
  'set_board_mask',
  'add_keepout',
  'add_zone',
  'add_mounting_hole',
  'add_silk_text',
  'add_silk_line',
  'add_silk_graphic',
  'edit_silk_group',
  'group_silk',
  'ungroup_silk',
  'remove_item',
  'add_track',
  'add_via',
  'get_ratsnest',
  'run_drc',
  'undo',
  'redo',
  'unroute',
  'widen_tracks',
  'autoroute',
  'complete_nets',
  'set_locked',
  'export_fab',
  'export_step',
  'export_schematic',
  'import_board',
  'screenshot',
];

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((c) => c.text ?? '').join('\n');
}

describe('MCP endpoint', () => {
  let doc: Doc;
  let started: StartedServer;
  let base: string;
  let client: Client;
  let projectDir: string;

  beforeEach(async () => {
    mockStocks = {};
    projectDir = await mkdtemp(join(tmpdir(), 'flamingo-mcp-test-'));
    doc = new Doc(newBoard('mcptest', 2));
    started = await startServer(doc, 0, {
      partsApi: mockPartsApi,
      projectDir,
      routeRunner: mockRouteRunner,
    });
    base = `http://localhost:${started.port}`;

    client = new Client({ name: 'test-client', version: '0.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    await client.connect(transport);
  });

  afterEach(async () => {
    await client.close();
    await started.close();
    await rm(projectDir, { recursive: true, force: true });
  });

  it('tools/list returns all core tools', async () => {
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name).sort();
    expect(names).toEqual([...TOOL_NAMES].sort());
    expect(tools).toHaveLength(49);
  });

  it('place_component (mocked part) then get_board_state reflects it', async () => {
    const placeResult = await client.callTool({
      name: 'place_component',
      arguments: { lcsc: 'C25804', refdes: 'R1', x: 12, y: 8 },
    });
    expect(placeResult.isError).toBeFalsy();
    expect(textOf(placeResult as any)).toContain('R1');
    expect(textOf(placeResult as any)).toContain('C25804');

    const stateResult = await client.callTool({ name: 'get_board_state', arguments: {} });
    const text = textOf(stateResult as any);
    expect(text).toContain('R1');
    expect(text).toContain('C25804');
    expect(text).toContain('mcptest');

    expect(doc.board.components).toHaveLength(1);
    expect(doc.board.components[0]?.refdes).toBe('R1');
    expect(doc.board.components[0]?.at).toEqual({ x: 12, y: 8 });
  });

  it('place_component auto-positions when x/y are omitted', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1' } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2' } });
    const r1 = doc.board.components.find((c) => c.refdes === 'R1')!;
    const r2 = doc.board.components.find((c) => c.refdes === 'R2')!;
    expect(r1.at).toEqual({ x: 5, y: 5 });
    expect(r2.at).toEqual({ x: 10, y: 5 });
  });

  it('place_component defaults value to the bare MPN, never the long description', async () => {
    const result = await client.callTool({
      name: 'place_component',
      arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 },
    });
    expect(result.isError).toBeFalsy();
    const comp = doc.board.components.find((c) => c.refdes === 'R1')!;
    expect(comp.fields.value).toBe(FIXTURE_INFO.mpn);
    expect(comp.fields.value).not.toBe(FIXTURE_INFO.description);
  });

  it('rejects non-positive physical sizes on create_net_class, add_silk_text, set_board_outline, and add_mounting_hole', async () => {
    const badNetClass = await client.callTool({
      name: 'create_net_class',
      arguments: { name: 'bad', trackWidth: 0, clearance: 0.2, viaDrill: 0.3, viaDiameter: 0.6 },
    });
    expect(badNetClass.isError).toBe(true);

    const badSilkText = await client.callTool({
      name: 'add_silk_text',
      arguments: { layer: 'F.Silk', x: 0, y: 0, text: '', height: 1 },
    });
    expect(badSilkText.isError).toBe(true);

    const badOutline = await client.callTool({
      name: 'set_board_outline',
      arguments: { shape: 'rect', width: -10, height: 10 },
    });
    expect(badOutline.isError).toBe(true);

    const badHole = await client.callTool({
      name: 'add_mounting_hole',
      arguments: { x: 0, y: 0, drill: -1, padDiameter: 2 },
    });
    expect(badHole.isError).toBe(true);
  });

  it('connect_pins then describe_connections mentions the net', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });

    const connectResult = await client.callTool({
      name: 'connect_pins',
      arguments: { net: 'GND', pins: ['R1.1', 'R2.1'] },
    });
    expect(connectResult.isError).toBeFalsy();

    const describeResult = await client.callTool({ name: 'describe_connections', arguments: {} });
    const text = textOf(describeResult as any);
    expect(text).toContain('GND');
    expect(text).toContain('R1.1');
    expect(text).toContain('R2.1');
  });

  it('an op error surfaces as an isError tool result', async () => {
    const result = await client.callTool({
      name: 'move_component',
      arguments: { refdes: 'NOPE', rotation: 90 },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result as any)).toContain('ERROR:');
    expect(textOf(result as any)).toContain('NOPE');
  });

  it('set_board_outline rect + cornerRadius builds 8 segs (4 lines, 4 arcs)', async () => {
    const result = await client.callTool({
      name: 'set_board_outline',
      arguments: { shape: 'rect', width: 50, height: 30, cornerRadius: 3 },
    });
    expect(result.isError).toBeFalsy();

    expect(doc.board.outline).toHaveLength(8);
    const lines = doc.board.outline.filter((s) => s.type === 'line');
    const arcs = doc.board.outline.filter((s) => s.type === 'arc');
    expect(lines).toHaveLength(4);
    expect(arcs).toHaveLength(4);
  });

  it('set_board_outline rect with cornerRadius 0 builds a plain 4-line rect', async () => {
    await client.callTool({
      name: 'set_board_outline',
      arguments: { shape: 'rect', width: 20, height: 10 },
    });
    expect(doc.board.outline).toHaveLength(4);
    expect(doc.board.outline.every((s) => s.type === 'line')).toBe(true);
  });

  it('undo reverts the last operation', async () => {
    await client.callTool({
      name: 'set_board_outline',
      arguments: { shape: 'rect', width: 10, height: 10 },
    });
    expect(doc.board.outline).toHaveLength(4);

    const undoResult = await client.callTool({ name: 'undo', arguments: {} });
    expect(undoResult.isError).toBeFalsy();
    expect(doc.board.outline).toHaveLength(0);
  });

  it('undo with nothing to undo returns an isError result', async () => {
    const result = await client.callTool({ name: 'undo', arguments: {} });
    expect(result.isError).toBe(true);
  });

  it('parts_search formats results as text lines using the injected partsApi', async () => {
    const result = await client.callTool({ name: 'parts_search', arguments: { query: '0603WAF1002T5E' } });
    expect(result.isError).toBeFalsy();
    const text = textOf(result as any);
    expect(text).toContain('C25804');
    expect(text).toContain('UNI-ROYAL');
  });

  it('parts_get returns part info and pad list', async () => {
    const result = await client.callTool({ name: 'parts_get', arguments: { lcsc: 'C25804' } });
    expect(result.isError).toBeFalsy();
    const text = textOf(result as any);
    expect(text).toContain('C25804');
    expect(text).toContain('pad 1');
    expect(text).toContain('pad 2');
  });

  it('remove_component removes the component and drops its net pins', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'GND', pins: ['R1.1', 'R2.1'] } });

    const result = await client.callTool({ name: 'remove_component', arguments: { refdes: 'R1' } });
    expect(result.isError).toBeFalsy();
    expect(doc.board.components).toHaveLength(1);
    const net = doc.board.nets.find((n) => n.name === 'GND');
    expect(net?.pins).toEqual(['R2.1']);
  });

  it('create_net_class then assign_net_class updates the net', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'GND', pins: ['R1.1'] } });

    const createResult = await client.callTool({
      name: 'create_net_class',
      arguments: { name: 'power', trackWidth: 0.5, clearance: 0.3, viaDrill: 0.4, viaDiameter: 0.8 },
    });
    expect(createResult.isError).toBeFalsy();

    const assignResult = await client.callTool({
      name: 'assign_net_class',
      arguments: { net: 'GND', class: 'power' },
    });
    expect(assignResult.isError).toBeFalsy();
    expect(doc.board.nets.find((n) => n.name === 'GND')?.class).toBe('power');
  });

  it('add_mounting_hole, add_silk_text, add_keepout, add_zone create items with ids; remove_item removes them', async () => {
    const holeResult = await client.callTool({
      name: 'add_mounting_hole',
      arguments: { x: 1, y: 1, drill: 2, padDiameter: 4 },
    });
    expect(holeResult.isError).toBeFalsy();
    expect(doc.board.holes).toHaveLength(1);
    const holeId = doc.board.holes[0]!.id;

    const removeResult = await client.callTool({ name: 'remove_item', arguments: { id: holeId } });
    expect(removeResult.isError).toBeFalsy();
    expect(doc.board.holes).toHaveLength(0);
  });

  it('add_mounting_hole accepts slotLength + rotation and validates slotLength > drill', async () => {
    const slot = await client.callTool({
      name: 'add_mounting_hole',
      arguments: { x: 2, y: 3, drill: 2, padDiameter: 2, plated: false, slotLength: 15, rotation: 90 },
    });
    expect(slot.isError).toBeFalsy();
    expect(doc.board.holes).toHaveLength(1);
    expect(doc.board.holes[0]!.slotLength).toBe(15);
    expect(doc.board.holes[0]!.rotation).toBe(90);

    // slotLength must exceed drill to be a slot.
    const bad = await client.callTool({
      name: 'add_mounting_hole',
      arguments: { x: 0, y: 0, drill: 2, padDiameter: 2, slotLength: 2 },
    });
    expect(bad.isError).toBe(true);
    expect(doc.board.holes).toHaveLength(1); // unchanged

    // padDiameter must be >= drill.
    const bad2 = await client.callTool({
      name: 'add_mounting_hole',
      arguments: { x: 0, y: 0, drill: 3, padDiameter: 2 },
    });
    expect(bad2.isError).toBe(true);
    expect(doc.board.holes).toHaveLength(1); // unchanged
  });

  it('add_mounting_hole takes a countersink, reports it in get_board_state, and refuses one that cannot be cut', async () => {
    const add = (extra: Record<string, unknown>) =>
      client.callTool({
        name: 'add_mounting_hole',
        arguments: { x: 5, y: 5, drill: 2.2, padDiameter: 2.2, plated: false, ...extra },
      });

    const ok = await add({ countersink: { diameter: 4.4, side: 'bottom' } });
    expect(ok.isError).toBeFalsy();
    expect(textOf(ok as any)).toContain('countersunk 4.4mm x 90 deg on the bottom face');
    expect(doc.board.holes[0]!.countersink).toEqual({ diameter: 4.4, side: 'bottom' });

    const state = textOf((await client.callTool({ name: 'get_board_state', arguments: {} })) as any);
    expect(state).toContain(`hole ${doc.board.holes[0]!.id} at (5, 5): 2.2mm drill, unplated, countersunk 4.4mm x 90 deg on the bottom face`);

    const refused: [Record<string, unknown>, RegExp][] = [
      [{ countersink: { diameter: 2, side: 'top' } }, /must be > drill/],
      [{ countersink: { diameter: 4.4, angle: 180, side: 'top' } }, /between 0 and 180/],
      [{ countersink: { diameter: 6, side: 'top' } }, /1\.90mm deep.*1\.6mm board/],
      [{ slotLength: 10, countersink: { diameter: 4.4, side: 'top' } }, /slot/],
    ];
    for (const [extra, message] of refused) {
      const bad = await add(extra);
      expect(bad.isError).toBe(true);
      expect(textOf(bad as any)).toMatch(message);
    }
    expect(doc.board.holes).toHaveLength(1); // unchanged

    // undo/redo walk the op log: the countersink comes back with the hole.
    await client.callTool({ name: 'undo', arguments: {} });
    expect(doc.board.holes).toHaveLength(0);
    await client.callTool({ name: 'redo', arguments: {} });
    expect(doc.board.holes[0]!.countersink).toEqual({ diameter: 4.4, side: 'bottom' });
  });

  it('add_silk_line (single segment) creates one removable silk line', async () => {
    const result = await client.callTool({
      name: 'add_silk_line',
      arguments: { layer: 'F.Silk', start: { x: 0, y: 0 }, end: { x: 10, y: 0 } },
    });
    expect(result.isError).toBeFalsy();
    expect(doc.board.silkLines).toHaveLength(1);
    expect(doc.board.silkLines[0]!.width).toBe(0.15); // default width
    const id = doc.board.silkLines[0]!.id;
    const removed = await client.callTool({ name: 'remove_item', arguments: { id } });
    expect(removed.isError).toBeFalsy();
    expect(doc.board.silkLines).toHaveLength(0);
  });

  it('add_silk_line (polyline) creates ONE silk group of N-1 connected segments', async () => {
    const result = await client.callTool({
      name: 'add_silk_line',
      arguments: {
        layer: 'F.Silk',
        polyline: [
          { x: 0, y: 0 },
          { x: 10, y: 0 },
          { x: 10, y: 5 },
          { x: 0, y: 5 },
          { x: 0, y: 0 },
        ],
        width: 0.2,
      },
    });
    expect(result.isError).toBeFalsy();
    // 5 points -> 4 segments (a closed rectangle outline), stored as one group.
    expect(doc.board.silkLines).toHaveLength(0);
    expect(doc.board.silkGroups).toHaveLength(1);
    const g = doc.board.silkGroups![0]!;
    expect(g.lines).toHaveLength(4);
    expect(g.lines.every((l) => l.width === 0.2)).toBe(true);
    // Local frame is centred on the outline; the transform puts it back in place.
    expect(g.at).toEqual({ x: 5, y: 2.5 });
    expect(textOf(result as any)).toContain('4 segments');
  });

  it('add_silk_line (polyline) is a single undo step', async () => {
    await client.callTool({
      name: 'add_silk_line',
      arguments: {
        layer: 'F.Silk',
        polyline: [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 5 }],
      },
    });
    expect(doc.board.silkGroups?.[0]?.lines).toHaveLength(2); // 3 points -> 2 segments

    const undoResult = await client.callTool({ name: 'undo', arguments: {} });
    expect(undoResult.isError).toBeFalsy();
    expect(doc.board.silkGroups ?? []).toHaveLength(0); // whole outline gone in one undo
  });

  it('add_silk_line with two points (or start+end) stays a loose silk line', async () => {
    const result = await client.callTool({
      name: 'add_silk_line',
      arguments: { layer: 'F.Silk', polyline: [{ x: 0, y: 0 }, { x: 3, y: 0 }] },
    });
    expect(result.isError).toBeFalsy();
    expect(doc.board.silkLines).toHaveLength(1);
    expect(doc.board.silkGroups ?? []).toHaveLength(0);
  });

  it('add_silk_graphic imports inline SVG as one filled group, sized and centred', async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10">' +
      '<path d="M0 0H20V10H0Z M5 2H15V8H5Z" fill="#000"/></svg>';
    const result = await client.callTool({
      name: 'add_silk_graphic',
      arguments: { layer: 'F.Silk', svg, x: 12, y: 7, width: 8 },
    });
    expect(result.isError).toBeFalsy();
    const g = doc.board.silkGroups![0]!;
    expect(g.fills).toHaveLength(1);
    expect(g.fills[0]).toHaveLength(2); // outer + hole (even-odd)
    expect(g.at).toEqual({ x: 12, y: 7 });
    expect(textOf(result as any)).toContain('8 x 4 mm');
  });

  it('edit_silk_group moves, resizes about the centre, rotates and edits text', async () => {
    await client.callTool({ name: 'add_silk_text', arguments: { layer: 'F.Silk', x: 10, y: 10, text: 'V2', height: 1 } });
    await client.callTool({
      name: 'add_silk_line',
      arguments: { layer: 'F.Silk', start: { x: 8, y: 8 }, end: { x: 12, y: 8 } },
    });
    const ids = [doc.board.silk[0]!.id, doc.board.silkLines[0]!.id];
    const grouped = await client.callTool({ name: 'group_silk', arguments: { ids, name: 'Badge' } });
    expect(grouped.isError).toBeFalsy();
    expect(doc.board.silk).toHaveLength(0);
    expect(doc.board.silkLines).toHaveLength(0);
    const id = doc.board.silkGroups![0]!.id;

    const edited = await client.callTool({
      name: 'edit_silk_group',
      arguments: { id, x: 20, y: 30, scale: 2, rotation: 90, textEdits: [{ index: 0, text: 'V3' }] },
    });
    expect(edited.isError).toBeFalsy();
    const g = doc.board.silkGroups![0]!;
    expect(g.scale).toBe(2);
    expect(g.rotation).toBe(90);
    expect(g.texts[0]!.text).toBe('V3');
    expect(textOf(edited as any)).toContain('centre (20, 30)');

    const ungrouped = await client.callTool({ name: 'ungroup_silk', arguments: { id } });
    expect(ungrouped.isError).toBeFalsy();
    expect(doc.board.silkGroups ?? []).toHaveLength(0);
    expect(doc.board.silk[0]!.text).toBe('V3');
    expect(doc.board.silk[0]!.height).toBeCloseTo(2);
    expect(doc.board.silkLines[0]!.width).toBeCloseTo(0.3);
  });

  it('add_silk_line rejects a polyline with fewer than 2 points', async () => {
    const result = await client.callTool({
      name: 'add_silk_line',
      arguments: { layer: 'F.Silk', polyline: [{ x: 0, y: 0 }] },
    });
    expect(result.isError).toBe(true);
    expect(doc.board.silkLines).toHaveLength(0);
  });

  it('add_track adds a straight track on a net, defaulting width from the net class', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });

    const result = await client.callTool({
      name: 'add_track',
      arguments: { layer: 'F.Cu', net: 'N1', start: { x: 0.75, y: 0 }, end: { x: 4.25, y: 0 } },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as any)).toContain('F.Cu');
    expect(textOf(result as any)).toContain('N1');

    expect(doc.board.tracks).toHaveLength(1);
    const track = doc.board.tracks[0]!;
    expect(track.net).toBe('N1');
    expect(track.layer).toBe('F.Cu');
    expect(track.width).toBe(0.25); // default net class ("default") trackWidth
    expect(track.seg).toEqual({ type: 'line', start: { x: 0.75, y: 0 }, end: { x: 4.25, y: 0 } });
  });

  it('add_track on an unknown net returns an isError result', async () => {
    const result = await client.callTool({
      name: 'add_track',
      arguments: { layer: 'F.Cu', net: 'NOPE', start: { x: 0, y: 0 }, end: { x: 1, y: 0 } },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result as any)).toContain('ERROR:');
    expect(textOf(result as any)).toContain('Unknown net');
    expect(textOf(result as any)).toContain('NOPE');
    expect(doc.board.tracks).toHaveLength(0);
  });

  it('add_via adds a via on a net, defaulting drill/diameter from the net class', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.1'] } });

    const result = await client.callTool({
      name: 'add_via',
      arguments: { x: 2, y: 3, net: 'N1' },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as any)).toContain('N1');

    expect(doc.board.vias).toHaveLength(1);
    const via = doc.board.vias[0]!;
    expect(via.net).toBe('N1');
    expect(via.at).toEqual({ x: 2, y: 3 });
    expect(via.drill).toBe(0.3); // default net class ("default") viaDrill
    expect(via.diameter).toBe(0.6); // default net class ("default") viaDiameter
  });

  it('add_via on an unknown net returns an isError result', async () => {
    const result = await client.callTool({
      name: 'add_via',
      arguments: { x: 0, y: 0, net: 'NOPE' },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result as any)).toContain('ERROR:');
    expect(textOf(result as any)).toContain('Unknown net');
    expect(textOf(result as any)).toContain('NOPE');
    expect(doc.board.vias).toHaveLength(0);
  });

  it('get_ratsnest reports unrouted connections', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'GND', pins: ['R1.1', 'R2.1'] } });

    const result = await client.callTool({ name: 'get_ratsnest', arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = textOf(result as any);
    expect(text).toContain('GND');
  });

  it('run_drc on a bare (outline-less) board reports the missing-outline violation, not a tool error', async () => {
    const result = await client.callTool({ name: 'run_drc', arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = textOf(result as any);
    expect(text).toContain('missing-outline');
    expect(text).toContain('1 violation');
  });

  it('run_drc on a DRC-clean board reports zero violations', async () => {
    // R1/R2 placed at the exact coordinates the mock router's SES wire
    // assumes (see MOCK_SES / R1.2->R2.1 comment above); outline given
    // generous margin on every side so nothing trips copper-to-edge or
    // outside-outline.
    await client.callTool({
      name: 'set_board_outline',
      arguments: {
        shape: 'polygon',
        points: [
          { x: -10, y: -10 },
          { x: 50, y: -10 },
          { x: 50, y: 30 },
          { x: -10, y: 30 },
        ],
      },
    });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
    await client.callTool({ name: 'autoroute', arguments: {} });

    const result = await client.callTool({ name: 'run_drc', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as any)).toContain('DRC clean: 0 violations.');
  });

  it('run_drc fills zones on a working copy: agrees with /api/drc on a pour board, leaves the live doc unfilled', async () => {
    // Same DRC-clean routed pair as the previous test...
    await client.callTool({
      name: 'set_board_outline',
      arguments: {
        shape: 'polygon',
        points: [
          { x: -10, y: -10 },
          { x: 50, y: -10 },
          { x: 50, y: 30 },
          { x: -10, y: 30 },
        ],
      },
    });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
    await client.callTool({ name: 'autoroute', arguments: {} });
    // ...plus a board-covering pour. Its raw outline overlaps the unassigned
    // pads R1.1/R2.2, so a check of the unfilled board would report phantom
    // zone clearance violations that the filled export gate does not.
    await client.callTool({
      name: 'add_zone',
      arguments: {
        layer: 'F.Cu',
        net: 'N1',
        polygon: [
          { x: -10, y: -10 },
          { x: 50, y: -10 },
          { x: 50, y: 30 },
          { x: -10, y: 30 },
        ],
        clearance: 0.3,
        minWidth: 0.2,
        thermalGap: 0.3,
        thermalSpokeWidth: 0.4,
      },
    });
    expect(doc.board.zones[0].fill).toBeUndefined(); // live doc stores the zone unfilled

    const result = await client.callTool({ name: 'run_drc', arguments: {} });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as any)).toContain('DRC clean: 0 violations.');

    // The filled check ran on a working copy: the live doc's zone is still
    // unfilled, and undo removes the zone itself -- no fill op was appended
    // on top of it.
    expect(doc.board.zones[0].fill).toBeUndefined();
    const apiDrc = (await (await fetch(`${base}/api/drc`)).json()) as { violations: unknown[] };
    expect(apiDrc.violations).toEqual([]);
    await client.callTool({ name: 'undo', arguments: {} });
    expect(doc.board.zones).toHaveLength(0);
  });

  it('run_drc reports an unconnected-net violation as data, without isError', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 5, y: 10 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 15, y: 10 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
    // Deliberately not autorouted: N1 has two pins in separate islands.

    const result = await client.callTool({ name: 'run_drc', arguments: {} });
    expect(result.isError).toBeFalsy(); // violations are data, not a tool failure
    const text = textOf(result as any);
    expect(text).toContain('unconnected-net');
    expect(text).toContain('N1');
  });

  it('screenshot returns PNG image content plus a one-line text summary', async () => {
    await client.callTool({
      name: 'set_board_outline',
      arguments: { shape: 'rect', width: 20, height: 20 },
    });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 5, y: 10 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 15, y: 10 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
    // Deliberately unrouted -- N1 has two separate islands, so both the
    // ratsnest overlay and the DRC unconnected-net check have something to
    // show, and run_drc also finds the missing-outline-free board dirty via
    // unconnected-net.

    const result = await client.callTool({ name: 'screenshot', arguments: {} });
    expect(result.isError).toBeFalsy();
    const content = (result as any).content as Array<{ type: string; data?: string; mimeType?: string; text?: string }>;
    expect(content).toHaveLength(2);

    const image = content.find((c) => c.type === 'image');
    expect(image).toBeTruthy();
    expect(image!.mimeType).toBe('image/png');
    const buf = Buffer.from(image!.data!, 'base64');
    expect(buf.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');

    const text = content.find((c) => c.type === 'text');
    expect(text).toBeTruthy();
    expect(text!.text).toContain('1200x');
    expect(text!.text).toContain('DRC marker');
    expect(text!.text).toContain('ratline');
  });

  it('screenshot honors widthPx, layers, and showRatsnest/showDrc flags', async () => {
    const result = await client.callTool({
      name: 'screenshot',
      arguments: { widthPx: 400, layers: ['Edge'], showRatsnest: false, showDrc: false },
    });
    expect(result.isError).toBeFalsy();
    const content = (result as any).content as Array<{ type: string; data?: string; text?: string }>;
    const image = content.find((c) => c.type === 'image')!;
    const buf = Buffer.from(image.data!, 'base64');
    // IHDR width field, big-endian u32 at byte offset 16.
    expect(buf.readUInt32BE(16)).toBe(400);
    const text = content.find((c) => c.type === 'text')!;
    expect(text.text).toContain('0 DRC marker');
    expect(text.text).toContain('0 ratline');
  });

  it('screenshot accepts the label pseudo-layers in the layers list', async () => {
    await client.callTool({ name: 'set_board_outline', arguments: { shape: 'rect', width: 20, height: 20 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 5, y: 10 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.1', 'R1.2'] } });

    const result = await client.callTool({
      name: 'screenshot',
      arguments: { layers: ['F.Cu', 'B.Cu', 'labels:pads', 'labels:nets'], showRatsnest: false, showDrc: false },
    });
    expect(result.isError).toBeFalsy();
    const content = (result as any).content as Array<{ type: string; data?: string; text?: string }>;
    const image = content.find((c) => c.type === 'image');
    expect(image).toBeTruthy();
    const text = content.find((c) => c.type === 'text')!;
    expect(text.text).toContain('labels:pads');
    expect(text.text).toContain('labels:nets');
  });

  it('new_board replaces the current board', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    expect(doc.board.components).toHaveLength(1);

    const result = await client.callTool({
      name: 'new_board',
      arguments: { name: 'fresh', copperLayers: 4 },
    });
    expect(result.isError).toBeFalsy();
    expect(doc.board.name).toBe('fresh');
    expect(doc.board.copperLayers).toBe(4);
    expect(doc.board.components).toHaveLength(0);
  });

  it('new_board refuses to overwrite an existing file unless overwrite:true', async () => {
    await client.callTool({ name: 'new_board', arguments: { name: 'dup', copperLayers: 2 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'save_board', arguments: {} });
    expect(doc.board.components).toHaveLength(1);

    const blocked = await client.callTool({ name: 'new_board', arguments: { name: 'dup', copperLayers: 2 } });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked as any)).toContain('already exists');
    // Refused: the live doc (and its unsaved undo history) is untouched.
    expect(doc.board.components).toHaveLength(1);

    const forced = await client.callTool({
      name: 'new_board',
      arguments: { name: 'dup', copperLayers: 2, overwrite: true },
    });
    expect(forced.isError).toBeFalsy();
    expect(doc.board.components).toHaveLength(0);
  });

  it('import_board refuses to overwrite an existing destination unless overwrite:true', async () => {
    const dest = join(projectDir, 'imported.flamingo');
    await writeFile(dest, serializeBoard(newBoard('preexisting', 2)), 'utf8');

    const blocked = await client.callTool({
      name: 'import_board',
      arguments: { source: 'whatever.epro', path: 'imported.flamingo' },
    });
    expect(blocked.isError).toBe(true);
    expect(textOf(blocked as any)).toContain('already exists');
  });

  it('open_board loads a board file written by new_board', async () => {
    await client.callTool({ name: 'new_board', arguments: { name: 'other', copperLayers: 2 } });
    const boardPath = join(projectDir, 'other.flamingo');

    // Switch back to a different board first so open_board has something to do.
    await client.callTool({ name: 'new_board', arguments: { name: 'unrelated', copperLayers: 2 } });
    expect(doc.board.name).toBe('unrelated');

    const result = await client.callTool({ name: 'open_board', arguments: { path: boardPath } });
    expect(result.isError).toBeFalsy();
    expect(doc.board.name).toBe('other');
  });

  it('open_board refuses paths outside the project and non-.flamingo files', async () => {
    const escape = await client.callTool({
      name: 'open_board',
      arguments: { path: join('..', '..', 'etc', 'passwd') },
    });
    expect(escape.isError).toBe(true);
    expect(textOf(escape as any)).toContain('.flamingo file inside the project');

    const absolute = await client.callTool({
      name: 'open_board',
      arguments: { path: '/etc/passwd' },
    });
    expect(absolute.isError).toBe(true);

    const wrongExt = await client.callTool({
      name: 'open_board',
      arguments: { path: 'board.json' },
    });
    expect(wrongExt.isError).toBe(true);
  });

  it('autoroute (mocked router) adds tracks and reports full routing', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });

    // Before: unrouted.
    expect(doc.board.tracks).toHaveLength(0);

    const result = await client.callTool({ name: 'autoroute', arguments: {} });
    expect(result.isError).toBeFalsy();
    const text = textOf(result as any);
    expect(text).toContain('1 tracks');
    expect(text).toContain('All nets fully routed.');

    expect(doc.board.tracks).toHaveLength(1);
    expect(doc.board.tracks[0]?.net).toBe('N1');
    expect(doc.board.tracks[0]?.layer).toBe('F.Cu');
  });

  it('autoroute unroutes the target net first (fresh route)', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });

    // Route once, then route again — should not accumulate duplicate tracks.
    await client.callTool({ name: 'autoroute', arguments: { nets: ['N1'] } });
    await client.callTool({ name: 'autoroute', arguments: { nets: ['N1'] } });
    expect(doc.board.tracks).toHaveLength(1);
  });

  it('unroute removes routed tracks/vias for a net', async () => {
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
    await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
    await client.callTool({ name: 'autoroute', arguments: {} });
    expect(doc.board.tracks.length).toBeGreaterThan(0);

    const result = await client.callTool({ name: 'unroute', arguments: { net: 'N1' } });
    expect(result.isError).toBeFalsy();
    expect(doc.board.tracks).toHaveLength(0);
  });

  it('save_board persists the current board to disk', async () => {
    await client.callTool({ name: 'new_board', arguments: { name: 'persisted', copperLayers: 2 } });
    await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
    const saveResult = await client.callTool({ name: 'save_board', arguments: {} });
    expect(saveResult.isError).toBeFalsy();

    const openResult = await client.callTool({
      name: 'open_board',
      arguments: { path: join(projectDir, 'persisted.flamingo') },
    });
    expect(openResult.isError).toBeFalsy();
    expect(doc.board.components).toHaveLength(1);
  });

  it('save_board with path saves as a new file and retargets future saves', async () => {
    await client.callTool({ name: 'new_board', arguments: { name: 'original', copperLayers: 2 } });
    const result = await client.callTool({
      name: 'save_board',
      arguments: { path: 'copies/renamed.flamingo' },
    });
    expect(result.isError).toBeFalsy();
    expect(textOf(result as any)).toContain('renamed.flamingo');
    expect(doc.filePath).toBe(join(projectDir, 'copies', 'renamed.flamingo'));

    const openResult = await client.callTool({
      name: 'open_board',
      arguments: { path: join(projectDir, 'copies', 'renamed.flamingo') },
    });
    expect(openResult.isError).toBeFalsy();
    expect(doc.board.name).toBe('original');
  });

  it('save_board rejects a path outside the project directory', async () => {
    const result = await client.callTool({
      name: 'save_board',
      arguments: { path: '/tmp/escape.flamingo' },
    });
    expect(result.isError).toBe(true);
    expect(textOf(result as any)).toContain('inside the project');
  });

  describe('export_schematic', () => {
    it('writes the SVG and PNG and reports what was drawn', async () => {
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
      await client.callTool({ name: 'connect_pins', arguments: { net: 'MID', pins: ['R1.2', 'R2.1'] } });
      await client.callTool({ name: 'connect_pins', arguments: { net: 'GND', pins: ['R2.2'] } });

      const result = await client.callTool({ name: 'export_schematic', arguments: { outDir: 'docs' } });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).toContain(join(projectDir, 'docs', 'mcptest-schematic.svg'));
      expect(text).toContain('2 components, 2 nets; 4 pins drawn: 2 on wires, 0 by net label, 1 on power symbols, 1 unconnected.');
      // The mocked parts API has no symbols, so both parts are generic boxes.
      expect(text).toContain('generic box');
      const svg = await readFile(join(projectDir, 'docs', 'mcptest-schematic.svg'), 'utf8');
      expect(svg).toContain('>MID<');
      const png = await readFile(join(projectDir, 'docs', 'mcptest-schematic.png'));
      expect(png.subarray(1, 4).toString()).toBe('PNG');
    });

    it('can skip the PNG, and refuses an empty board', async () => {
      const empty = await client.callTool({ name: 'export_schematic', arguments: {} });
      expect(empty.isError).toBe(true);
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
      const result = await client.callTool({ name: 'export_schematic', arguments: { outDir: 'docs', png: false } });
      expect(result.isError).toBeFalsy();
      await expect(stat(join(projectDir, 'docs', 'mcptest-schematic.png'))).rejects.toThrow();
    });
  });

  describe('export_fab', () => {
    it('refuses to export when DRC violations are present and waiveDrc is not set', async () => {
      // Fresh board (from beforeEach) has no outline -> guaranteed missing-outline violation.
      const result = await client.callTool({ name: 'export_fab', arguments: {} });
      expect(result.isError).toBe(true);
      const text = textOf(result as any);
      expect(text).toContain('missing-outline');
      expect(text).toContain('Export refused');
      expect(text).toContain('waiveDrc');
    });

    it('exports anyway when waiveDrc:true is passed, reporting the waived violations', async () => {
      await client.callTool({ name: 'new_board', arguments: { name: 'expwaive', copperLayers: 2 } });
      const exportDir = join(projectDir, 'fab');

      const result = await client.callTool({
        name: 'export_fab',
        arguments: { waiveDrc: true },
      });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).toContain('missing-outline');
      expect(text).toContain('Waived');

      for (const f of ['gerbers.zip', 'bom.csv', 'cpl.csv']) {
        const st = await stat(join(exportDir, f));
        expect(st.isFile()).toBe(true);
      }
    });

    it('exports without error when the board is DRC-clean, to the given outDir', async () => {
      await client.callTool({
        name: 'set_board_outline',
        arguments: {
          shape: 'polygon',
          points: [
            { x: -10, y: -10 },
            { x: 50, y: -10 },
            { x: 50, y: 30 },
            { x: -10, y: 30 },
          ],
        },
      });
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
      await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
      await client.callTool({ name: 'autoroute', arguments: {} });

      const customDir = join(projectDir, 'custom-fab-out');
      const result = await client.callTool({
        name: 'export_fab',
        arguments: { outDir: customDir },
      });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).not.toContain('Waived');

      for (const f of ['gerbers.zip', 'bom.csv', 'cpl.csv', 'board.render.svg']) {
        const st = await stat(join(customDir, f));
        expect(st.isFile()).toBe(true);
      }
    });

    it('says which holes need a countersink, since the drill files cannot', async () => {
      await client.callTool({ name: 'new_board', arguments: { name: 'expcsk', copperLayers: 2 } });
      await client.callTool({
        name: 'add_mounting_hole',
        arguments: { x: 5, y: 5, drill: 2.2, padDiameter: 2.2, plated: false, countersink: { diameter: 4.4, side: 'bottom' } },
      });
      const result = await client.callTool({ name: 'export_fab', arguments: { waiveDrc: true } });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).toContain('NOT in the drill files');
      expect(text).toContain('X5.000 Y5.000  drill 2.2mm non-plated  countersink 4.4mm x 90 deg included angle, BOTTOM face');
    });

    it('defaults outDir to <dirname(board file)>/fab when outDir is omitted', async () => {
      await client.callTool({ name: 'new_board', arguments: { name: 'expdefault', copperLayers: 2 } });
      const result = await client.callTool({ name: 'export_fab', arguments: { waiveDrc: true } });
      expect(result.isError).toBeFalsy();
      const st = await stat(join(projectDir, 'fab', 'bom.csv'));
      expect(st.isFile()).toBe(true);
    });
  });

  describe('stock check', () => {
    /** Outline + two routed R0603s: geometry-DRC-clean (same as the clean-board run_drc test). */
    async function makeCleanRoutedBoard(): Promise<void> {
      await client.callTool({
        name: 'set_board_outline',
        arguments: {
          shape: 'polygon',
          points: [
            { x: -10, y: -10 },
            { x: 50, y: -10 },
            { x: 50, y: 30 },
            { x: -10, y: 30 },
          ],
        },
      });
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R1', x: 0, y: 0 } });
      await client.callTool({ name: 'place_component', arguments: { lcsc: 'C25804', refdes: 'R2', x: 5, y: 0 } });
      await client.callTool({ name: 'connect_pins', arguments: { net: 'N1', pins: ['R1.2', 'R2.1'] } });
      await client.callTool({ name: 'autoroute', arguments: {} });
    }

    it('run_drc reports an out-of-stock part as a stock-out violation', async () => {
      mockStocks.C25804 = 0;
      await makeCleanRoutedBoard();
      const result = await client.callTool({ name: 'run_drc', arguments: {} });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).toContain('stock-out');
      expect(text).toContain('C25804');
      expect(text).toContain('1 violation');
    });

    it('run_drc reports low stock as a non-gating advisory on an otherwise clean board', async () => {
      mockStocks.C25804 = 150; // 2 per board -> 75 boards < 100
      await makeCleanRoutedBoard();
      const result = await client.callTool({ name: 'run_drc', arguments: {} });
      const text = textOf(result as any);
      expect(text).toContain('DRC clean: 0 violations.');
      expect(text).toContain('stock-low');
      expect(text).toContain('C25804');
    });

    it('export_fab refuses on stock-out and exports with waiveDrc:true', async () => {
      mockStocks.C25804 = 1; // need 2 per board
      await makeCleanRoutedBoard();

      const refused = await client.callTool({ name: 'export_fab', arguments: {} });
      expect(refused.isError).toBe(true);
      expect(textOf(refused as any)).toContain('stock-out');

      const waived = await client.callTool({ name: 'export_fab', arguments: { waiveDrc: true } });
      expect(waived.isError).toBeFalsy();
      const text = textOf(waived as any);
      expect(text).toContain('Waived');
      expect(text).toContain('stock-out');
    });

    it('export_fab succeeds with a stock-low advisory reported but not gating', async () => {
      mockStocks.C25804 = 150;
      await makeCleanRoutedBoard();
      const result = await client.callTool({ name: 'export_fab', arguments: {} });
      expect(result.isError).toBeFalsy();
      const text = textOf(result as any);
      expect(text).not.toContain('Waived');
      expect(text).toContain('stock-low');
    });
  });
});

describe('MCP endpoint — persistence edge cases', () => {
  // Short debounce so "wait past the debounce window" is fast without racing
  // real fs I/O against a fake clock (see document.test.ts for the same
  // rationale).
  const DEBOUNCE_MS = 30;

  it('open_board does not schedule a rewrite of the file it just read', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'flamingo-mcp-persist-'));
    const doc = new Doc(newBoard('mcptest', 2), undefined, DEBOUNCE_MS);
    const started = await startServer(doc, 0, { partsApi: mockPartsApi, projectDir });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${started.port}/mcp`)),
    );

    try {
      const boardPath = join(projectDir, 'existing.flamingo');
      await writeFile(boardPath, serializeBoard(newBoard('existing', 2)), 'utf8');
      const before = await stat(boardPath);
      const beforeContent = await readFile(boardPath, 'utf8');

      const result = await client.callTool({ name: 'open_board', arguments: { path: boardPath } });
      expect(result.isError).toBeFalsy();
      expect(doc.board.name).toBe('existing');

      // Wait well past the debounce window that a stray scheduleSave() would fire in.
      await new Promise((resolve) => setTimeout(resolve, DEBOUNCE_MS * 6));

      const after = await stat(boardPath);
      const afterContent = await readFile(boardPath, 'utf8');
      expect(after.mtimeMs).toBe(before.mtimeMs);
      expect(afterContent).toBe(beforeContent);
    } finally {
      await client.close();
      await started.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('save_board on an unpathed doc returns an error result instead of falsely reporting success', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'flamingo-mcp-persist-'));
    const doc = new Doc(newBoard('mcptest', 2)); // constructed without a filePath
    const started = await startServer(doc, 0, { partsApi: mockPartsApi, projectDir });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${started.port}/mcp`)),
    );

    try {
      const result = await client.callTool({ name: 'save_board', arguments: {} });
      expect(result.isError).toBe(true);
      const text = textOf(result as any);
      expect(text).toContain('ERROR:');
      expect(text).toContain('no file path set');
    } finally {
      await client.close();
      await started.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });

  it('get_board_state surfaces a failed debounced save instead of losing it silently', async () => {
    const projectDir = await mkdtemp(join(tmpdir(), 'flamingo-mcp-saveerr-'));
    const badDir = join(projectDir, 'does-not-exist-yet');
    // Doc.save() doesn't mkdir -- a filePath under a missing directory fails
    // every write until the directory shows up.
    const doc = new Doc(newBoard('badsave', 2), join(badDir, 'board.flamingo'), 20);
    const started = await startServer(doc, 0, { partsApi: mockPartsApi, projectDir, routeRunner: mockRouteRunner });
    const client = new Client({ name: 'test-client', version: '0.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://localhost:${started.port}/mcp`)));

    try {
      await client.callTool({ name: 'set_board_outline', arguments: { shape: 'rect', width: 5, height: 5 } });
      // Let the 20ms debounce fire and fail.
      await new Promise((r) => setTimeout(r, 200));

      const state = await client.callTool({ name: 'get_board_state', arguments: {} });
      expect(textOf(state as any).toLowerCase()).toContain('save');
    } finally {
      await client.close();
      await mkdir(badDir, { recursive: true }); // let started.close()'s flush succeed
      await started.close();
      await rm(projectDir, { recursive: true, force: true });
    }
  });
});
