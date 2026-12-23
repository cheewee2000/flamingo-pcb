/**
 * Flamingo UI - side panels + status bar.
 *
 * Pure DOM wiring: reads `store` for data, writes `store.set(...)` for user
 * actions (checkbox toggle, net click), and never touches the canvas.
 * Rebuilds the layer/net/board-info lists only when the board reference
 * actually changes (cheap at hobby scale, and avoids nuking scroll position
 * or checkbox focus on every mousemove-driven state update); the selected-net
 * highlight and the status bar update unconditionally on every state change.
 */

import type {
  Board,
  ComponentInst,
  DrcViolation,
  Keepout,
  LayerId,
  MountingHole,
  Op,
  Point,
  SilkGroup,
  SilkLine,
  SilkText,
  Zone,
} from '@flamingo/engine';
import {
  centerSilkGroupAt,
  boardThickness,
  MASKS,
  copperLayersOf,
  rescaleSilkGroupAboutCenter,
  setSilkGroupMirror,
  setSilkGroupRotation,
  silkGroupCenter,
  silkGroupSize,
} from '@flamingo/engine';
import {
  DIMS_KEY,
  LABEL_NETS_KEY,
  LABEL_PADS_KEY,
  RATSNEST_KEY,
  SILK_KEY,
  ZONES_KEY,
  soloCopperLayer,
  exitSolo,
  soloedCopperLayer,
  store,
  withLayerKeys,
  type AppState,
  type HitInfo,
  type ToolOptions,
} from './state.js';
import type { ToolManager } from './tools/manager.js';
import type { RouteStatus } from './ws.js';
import { islandsFor } from './renderer.js';

export interface PanelEls {
  layerList: HTMLElement;
  overlayList: HTMLElement;
  netList: HTMLElement;
  boardInfo: HTMLElement;
  sideBadge: HTMLElement;
  statusCursor: HTMLElement;
  statusZoom: HTMLElement;
  statusHover: HTMLElement;
  statusConn: HTMLElement;
  statusMeasure: HTMLElement;
  toolButtons: HTMLElement;
  toolOptions: HTMLElement;
  snapToggle: HTMLInputElement;
  undoBtn: HTMLButtonElement;
  redoBtn: HTMLButtonElement;
  routeBtn: HTMLButtonElement;
  routeStatus: HTMLElement;
  ripAllBtn: HTMLButtonElement;
  exportFabBtn: HTMLButtonElement;
  exportFabStatus: HTMLElement;
  bomList: HTMLElement;
  propsPanel: HTMLElement;
  projectName: HTMLElement;
  openBtn: HTMLButtonElement;
  saveBtn: HTMLButtonElement;
  searchInput: HTMLInputElement;
  searchResults: HTMLElement;
  drcBtn: HTMLButtonElement;
  drcStatus: HTMLElement;
  drcList: HTMLElement;
}

/** Actions the panels trigger that need canvas/view access (owned by main.ts). */
export interface PanelActions {
  focusComponent(refdes: string): void;
  /** Fit the view to everything on a net (its pins' pads plus routed tracks/vias). */
  focusNet(netName: string): void;
  /** Called after /api/open succeeds: refetch the board and refit the view. */
  boardOpened(): void;
  /** Send a board-mutating op over the websocket (property edits). */
  sendOp(op: Op): void;
  /** Center the view on a board point (DRC violation click-through). */
  focusPoint(p: Point): void;
  /** Open a file picker and import the chosen SVG as a silk group on `layer`. */
  importSvg(layer: 'F.Silk' | 'B.Silk'): void;
}

// Swatch colors for the two label pseudo-layers, matching the overlay colors in
// packages/engine/src/render.ts (PAD_LABEL_COLOR / NET_LABEL_COLOR).
const LABEL_SWATCH: Record<string, string> = {
  [LABEL_PADS_KEY]: '#22D3EE',
  [LABEL_NETS_KEY]: '#FACC15',
};

// COPIED from packages/engine/src/render.ts's LAYER_COLORS (binding table).
// Keep in sync by hand; exported so packages/ui/test/consistency.test.ts can
// assert this stays equal to the engine's LAYER_COLORS (drift insurance for
// the hand-kept-in-sync copy).
export const LAYER_SWATCH_COLORS: Record<string, string> = {
  'F.Cu': '#C83434',
  'In1.Cu': '#7FC87F',
  'In2.Cu': '#CE7D2C',
  'In3.Cu': '#9C6BC8',
  'In4.Cu': '#C8B96B',
  'B.Cu': '#4D7FC4',
};

function layerSwatchColor(key: string): string {
  return LAYER_SWATCH_COLORS[key] ?? '#999';
}

/** Save `blob` via a synthetic anchor click, naming it from a content-disposition header when present. */
export function downloadBlob(blob: Blob, disposition: string, fallbackName: string): void {
  const m = /filename="?([^"]+)"?/.exec(disposition);
  const name = m ? m[1] : fallbackName;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

function hoverText(hit: HitInfo): string {
  if (hit.kind === 'pad') return `${hit.refdes}.${hit.padNumber}  net:${hit.net}`;
  if (hit.kind === 'track') return `track  net:${hit.net}`;
  return `via  net:${hit.net}`;
}

/** Wire the layer list, net list, BOM, properties, board-info panel, toolbar, and status bar to `store`. */
export interface PanelsApi {
  /** Step the sidebar selection to the adjacent net / BOM item. dir: +1 down, -1 up. Returns true when handled. */
  navigateList(dir: 1 | -1): boolean;
  /** Show only the copper layer at `index` in stack order (0 = F.Cu); null shows every layer again. Returns true when handled. */
  soloLayerAt(index: number | null): boolean;
}

export function initPanels(els: PanelEls, toolManager: ToolManager, actions: PanelActions): PanelsApi {
  let lastBoard: AppState['board'] = null;
  let lastToolOptionsTool: string | null = null;
  let lastSelection: AppState['selection'] = null;
  let lastPropsBoard: AppState['board'] = null;
  let lastSilkSelection: AppState['silkSelection'] = [];
  const netRows = new Map<string, HTMLElement>();
  const bomRowsByRefdes = new Map<string, HTMLElement>();
  let measureReadoutEl: HTMLElement | null = null;
  // Live route-button updater + the last status it saw (set by wireRouteControls,
  // called from onStateChange whenever store.routeStatus changes).
  let routeStatusHandler: ((s: RouteStatus | null) => void) | null = null;
  let lastRouteStatus: RouteStatus | null = null;
  // True while the header project-name is being inline-edited, so board
  // updates don't clobber the open input with the (still-old) name.
  let renamingName = false;

  // Layers: one tile per copper layer (click = show only, shift-click = add or
  // remove) plus All and the ghost/hide choice for hidden copper. Overlays
  // (zones, silk, ratsnest, labels, dimensions) are toggle chips in their own
  // section. Both write layerVisibility; syncLayerControls mirrors it back.
  const copperTiles = new Map<string, HTMLButtonElement>();
  const overlayChips = new Map<string, HTMLButtonElement>();
  let allChip: HTMLButtonElement | null = null;
  const hiddenModeBtns = new Map<AppState['hiddenCopper'], HTMLButtonElement>();
  let layerCopper: string[] = [];
  let lastLayerVis: AppState['layerVisibility'] | null = null;
  let lastHiddenCopper: AppState['hiddenCopper'] | null = null;
  // A "show only" session: the visibility from just before it (`before`) and
  // the one the solo set (`atSolo`), so All / the shown tile / 0 can put the
  // overlays back while keeping any the viewer toggled meanwhile (exitSolo).
  // Null outside a session: after a shift-click, or on a different board.
  let soloSnapshot: { before: AppState['layerVisibility']; atSolo: AppState['layerVisibility'] } | null = null;
  // Board name + copper layers the snapshot belongs to.
  let soloBoardKey: string | null = null;

  // Mouse clicks must not leave a layer control focused: with focus on a
  // tile, releasing Space after a space-drag pan (or Enter closing a polygon)
  // would click it again. Keyboard focus via Tab still works.
  for (const el of [els.layerList, els.overlayList]) el.addEventListener('mousedown', (ev) => ev.preventDefault());

  function setVis(vis: AppState['layerVisibility']): void {
    store.set({ layerVisibility: vis });
  }

  function showAllLayers(): void {
    setVis(exitSolo(store.get().layerVisibility, layerCopper, soloSnapshot));
    soloSnapshot = null;
  }

  function soloLayer(layer: string): void {
    const vis = store.get().layerVisibility;
    if (soloedCopperLayer(vis, layerCopper) === layer) {
      // The tile already reads as solo, whether or not a session is open.
      showAllLayers();
      return;
    }
    if (soloSnapshot) {
      // Switching layer inside a session: the overlays stay as the viewer has them.
      const next = { ...vis };
      for (const k of layerCopper) next[k] = k === layer;
      setVis(next);
      return;
    }
    const next = soloCopperLayer(vis, layerCopper, layer);
    soloSnapshot = { before: vis, atSolo: next };
    setVis(next);
  }

  /** A manual (shift-click) change ends the solo session: All then only turns copper on. */
  function toggleLayer(key: string): void {
    const cur = store.get().layerVisibility;
    if (layerCopper.includes(key)) soloSnapshot = null;
    setVis({ ...cur, [key]: cur[key] === false });
  }

  function soloLayerAt(index: number | null): boolean {
    if (!store.get().board) return false;
    if (index === null) {
      showAllLayers();
      return true;
    }
    const layer = layerCopper[index];
    if (!layer) return false;
    soloLayer(layer);
    return true;
  }

  function syncLayerControls(state: AppState): void {
    const vis = state.layerVisibility;
    const solo = soloedCopperLayer(vis, layerCopper);
    for (const [key, tile] of copperTiles) {
      tile.classList.toggle('on', vis[key] !== false);
      tile.classList.toggle('solo', key === solo);
    }
    allChip?.classList.toggle('on', layerCopper.every((k) => vis[k] !== false));
    for (const [key, chip] of overlayChips) chip.classList.toggle('on', vis[key] !== false);
    for (const [mode, btn] of hiddenModeBtns) btn.classList.toggle('on', state.hiddenCopper === mode);
  }

  /** Track count, track length and distinct nets on each copper layer. */
  function copperStats(board: NonNullable<AppState['board']>): Map<string, { tracks: number; lengthMm: number; nets: number; pour: boolean }> {
    const out = new Map<string, { tracks: number; lengthMm: number; nets: Set<string>; pour: boolean }>();
    const get = (l: string) => {
      let e = out.get(l);
      if (!e) out.set(l, (e = { tracks: 0, lengthMm: 0, nets: new Set(), pour: false }));
      return e;
    };
    for (const t of board.tracks) {
      const e = get(t.layer);
      e.tracks++;
      e.lengthMm += Math.hypot(t.seg.end.x - t.seg.start.x, t.seg.end.y - t.seg.start.y); // chord for arcs: only drives a relative bar
      e.nets.add(t.net);
    }
    for (const z of board.zones) {
      const e = get(z.layer);
      e.pour = true;
      e.nets.add(z.net);
    }
    return new Map([...out].map(([k, e]) => [k, { tracks: e.tracks, lengthMm: e.lengthMm, nets: e.nets.size, pour: e.pour }]));
  }

  function buildLayerList(state: AppState): void {
    els.layerList.replaceChildren();
    els.overlayList.replaceChildren();
    copperTiles.clear();
    overlayChips.clear();
    hiddenModeBtns.clear();
    allChip = null;
    const board = state.board;
    if (!board) return;
    layerCopper = copperLayersOf(board);
    const boardKey = `${board.name}\n${layerCopper.join(',')}`;
    if (boardKey !== soloBoardKey) {
      // Another board (or layer count): its solo session must not carry over.
      soloBoardKey = boardKey;
      soloSnapshot = null;
    }
    const overlays = [ZONES_KEY, SILK_KEY, RATSNEST_KEY, LABEL_PADS_KEY, LABEL_NETS_KEY, DIMS_KEY];
    store.set({ layerVisibility: withLayerKeys(state.layerVisibility, [...layerCopper, ...overlays]) });

    const stats = copperStats(board);
    const maxLen = Math.max(1e-9, ...layerCopper.map((l) => stats.get(l)?.lengthMm ?? 0));
    const grid = document.createElement('div');
    grid.className = 'layer-tiles';
    layerCopper.forEach((layer, i) => {
      const st = stats.get(layer) ?? { tracks: 0, lengthMm: 0, nets: 0, pour: false };
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'layer-tile';
      tile.style.setProperty('--chip', layerSwatchColor(layer));
      tile.title = `Show only ${layer} (${i + 1}) · shift-click to add or remove it\n${Math.round(st.lengthMm)}mm of track`;
      const name = document.createElement('span');
      name.className = 'layer-tile-name';
      name.textContent = layer;
      const key = document.createElement('kbd');
      key.textContent = String(i + 1);
      const nums = document.createElement('span');
      nums.className = 'layer-tile-stats';
      for (const part of [`${st.tracks} trk`, `${st.nets} net`, ...(st.pour ? ['pour'] : [])]) {
        const span = document.createElement('span');
        span.textContent = part;
        nums.appendChild(span);
      }
      const bar = document.createElement('span');
      bar.className = 'layer-tile-bar';
      bar.style.width = `${(st.lengthMm / maxLen) * 100}%`;
      tile.append(name, key, nums, bar);
      tile.addEventListener('click', (ev) => {
        if (ev.shiftKey || ev.metaKey) toggleLayer(layer);
        else soloLayer(layer);
      });
      grid.appendChild(tile);
      copperTiles.set(layer, tile);
    });
    els.layerList.appendChild(grid);

    const row = document.createElement('div');
    row.className = 'layer-row';
    const all = document.createElement('button');
    all.type = 'button';
    all.className = 'layer-chip layer-chip-all';
    all.append('All ');
    const allKey = document.createElement('kbd');
    allKey.textContent = '0';
    all.append(allKey);
    all.title = 'Show every copper layer (0)';
    all.addEventListener('click', showAllLayers);
    allChip = all;
    const seg = document.createElement('div');
    seg.className = 'layer-seg';
    seg.title = 'How hidden copper layers draw';
    const segLabel = document.createElement('span');
    segLabel.textContent = 'hidden';
    seg.appendChild(segLabel);
    for (const [mode, label] of [['ghost', 'Ghost'], ['hide', 'Hide']] as const) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = label;
      b.addEventListener('click', () => store.set({ hiddenCopper: mode }));
      seg.appendChild(b);
      hiddenModeBtns.set(mode, b);
    }
    row.append(all, seg);
    els.layerList.appendChild(row);

    for (const key of overlays) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'overlay-chip';
      chip.style.setProperty('--chip', LABEL_SWATCH[key] ?? '#888');
      chip.textContent = key;
      chip.addEventListener('click', () => toggleLayer(key));
      els.overlayList.appendChild(chip);
      overlayChips.set(key, chip);
    }
    lastLayerVis = store.get().layerVisibility;
    lastHiddenCopper = store.get().hiddenCopper;
    syncLayerControls(store.get());
  }

  function buildNetList(state: AppState): void {
    els.netList.replaceChildren();
    netRows.clear();
    const board = state.board;
    if (!board) return;
    // A net's class track width — the fallback shown for unrouted nets.
    const widthByClass = new Map(board.netClasses.map((c) => [c.name, c.trackWidth]));
    // The distinct widths actually present on each net's tracks. A routed net
    // can carry several (thin escape spans at fine-pitch pads plus class-width
    // runs elsewhere after the escape-width retry + widen passes), so list them.
    const widthsByNet = new Map<string, Set<number>>();
    for (const t of board.tracks) {
      let s = widthsByNet.get(t.net);
      if (!s) {
        s = new Set();
        widthsByNet.set(t.net, s);
      }
      s.add(Math.round(t.width * 1000) / 1000);
    }
    const lockedNets = new Set([...board.tracks, ...board.vias].filter((it) => it.locked).map((it) => it.net));
    const fmt = (w: number): string => String(Math.round(w * 1000) / 1000);
    const nets = [...board.nets].sort((a, b) => a.name.localeCompare(b.name));
    for (const net of nets) {
      const row = document.createElement('div');
      row.className = 'net-list-item';
      const nameSpan = document.createElement('span');
      nameSpan.className = 'net-name';
      nameSpan.textContent = net.name;
      const widthSpan = document.createElement('span');
      widthSpan.className = 'net-width';
      const actual = widthsByNet.get(net.name);
      if (actual && actual.size > 0) {
        widthSpan.textContent = `${[...actual].sort((a, b) => a - b).map(fmt).join(', ')}mm`;
      } else {
        const w = widthByClass.get(net.class);
        widthSpan.textContent = w != null ? `${fmt(w)}mm` : '—';
      }
      if (lockedNets.has(net.name)) {
        widthSpan.textContent += ' · locked';
        row.title = 'Has locked copper (drawn by hand or set_locked): autoroute keeps it and routes only what is missing';
      }
      row.append(nameSpan, widthSpan);
      row.addEventListener('click', () => {
        const cur = store.get().selectedNet;
        store.set({ selectedNet: cur === net.name ? null : net.name });
      });
      els.netList.appendChild(row);
      netRows.set(net.name, row);
    }
  }

  function buildBoardInfo(state: AppState): void {
    els.boardInfo.replaceChildren();
    const board = state.board;
    if (!board) return;
    const rows: [string, string][] = [
      ['name', board.name],
      ['layers', String(board.copperLayers)],
      ['rules', board.rules],
      ['components', String(board.components.length)],
      ['nets', String(board.nets.length)],
      ['tracks', String(board.tracks.length)],
      ['vias', String(board.vias.length)],
      ['unrouted', String(state.ratsnestLines.length)],
    ];
    for (const [k, v] of rows) {
      const div = document.createElement('div');
      const kSpan = document.createElement('span');
      kSpan.textContent = k;
      const vSpan = document.createElement('span');
      vSpan.textContent = v;
      div.append(kSpan, vSpan);
      els.boardInfo.appendChild(div);
    }
    // Click to edit, like a selected item's rows: the 3D view and the STEP exports draw the board this thick.
    els.boardInfo.children[2].after(
      numberRow('thickness', boardThickness(board), (v) => actions.sendOp({ op: 'setBoardMeta', thickness: v })),
      selectRow('mask', board.mask ?? 'purple', Object.keys(MASKS), (v) => actions.sendOp({ op: 'setBoardMeta', mask: v as keyof typeof MASKS })),
    );
  }

  // ---------------------------------------------------------------------------
  // BOM: components grouped by part (LCSC id, falling back to footprint name).
  // Clicking a refdes chip selects that component and centers the view on it.
  // ---------------------------------------------------------------------------

  function refdesCompare(a: string, b: string): number {
    const ma = a.match(/^([A-Za-z]+)(\d+)$/);
    const mb = b.match(/^([A-Za-z]+)(\d+)$/);
    if (ma && mb && ma[1] === mb[1]) return Number(ma[2]) - Number(mb[2]);
    return a.localeCompare(b);
  }

  function buildBom(state: AppState): void {
    els.bomList.replaceChildren();
    bomRowsByRefdes.clear();
    const board = state.board;
    if (!board) return;

    interface BomLine {
      key: string;
      lcsc: string;
      title: string;
      refs: string[];
    }
    const lines = new Map<string, BomLine>();
    for (const c of board.components) {
      const key = c.lcsc || c.footprint.name || c.refdes;
      let line = lines.get(key);
      if (!line) {
        const title = c.fields.value || c.fields.package || c.footprint.name || key;
        line = { key, lcsc: c.lcsc, title, refs: [] };
        lines.set(key, line);
      }
      line.refs.push(c.refdes);
    }
    const sorted = [...lines.values()].sort((a, b) => refdesCompare(a.refs[0], b.refs[0]));

    for (const line of sorted) {
      line.refs.sort(refdesCompare);
      const row = document.createElement('div');
      row.className = 'bom-row';

      const head = document.createElement('div');
      head.className = 'bom-row-head';
      const title = document.createElement('span');
      title.className = 'bom-title';
      title.textContent = line.title;
      title.title = line.lcsc ? `${line.title} · ${line.lcsc}` : line.title;
      const qty = document.createElement('span');
      qty.className = 'bom-qty';
      qty.textContent = `×${line.refs.length}`;
      head.append(title, qty);

      const refs = document.createElement('div');
      refs.className = 'bom-refs';
      for (const refdes of line.refs) {
        const chip = document.createElement('button');
        chip.type = 'button';
        chip.className = 'bom-ref';
        chip.textContent = refdes;
        chip.addEventListener('click', () => actions.focusComponent(refdes));
        refs.appendChild(chip);
        bomRowsByRefdes.set(refdes, chip);
      }

      row.append(head, refs);
      els.bomList.appendChild(row);
    }
  }

  // ---------------------------------------------------------------------------
  // Properties: rows for the current edit selection. Components and holes are
  // EDITABLE — each input commits an op on change (blur/Enter); the board
  // update that comes back over the websocket rebuilds the panel.
  // ---------------------------------------------------------------------------

  function staticRow(k: string, v: string): HTMLElement {
    const div = document.createElement('div');
    div.className = 'props-row';
    const kSpan = document.createElement('span');
    kSpan.textContent = k;
    const vSpan = document.createElement('span');
    vSpan.textContent = v;
    vSpan.title = v;
    div.append(kSpan, vSpan);
    return div;
  }

  /**
   * Click-to-edit row: renders as a plain value; clicking it swaps in an
   * input built by `buildInput(finish)`. Enter/blur commits (the input's own
   * 'change' listener), Escape cancels; `finish()` restores the static value
   * (a successful commit rebuilds the whole panel from the board update
   * anyway, so restoring the old text never shows stale data for long).
   */
  function inlineEditRow(k: string, display: string, buildInput: (finish: () => void) => HTMLElement): HTMLElement {
    const div = document.createElement('div');
    div.className = 'props-row props-editable';
    const kSpan = document.createElement('span');
    kSpan.textContent = k;
    const vSpan = document.createElement('span');
    vSpan.className = 'props-value';
    vSpan.textContent = display;
    vSpan.title = 'click to edit';
    vSpan.addEventListener('click', () => {
      const finish = (): void => {
        if (input.parentElement === div) div.replaceChild(vSpan, input);
      };
      const input = buildInput(finish);
      input.classList.add('props-inline-input');
      div.replaceChild(input, vSpan);
      input.focus();
      if (input instanceof HTMLInputElement) input.select();
    });
    div.append(kSpan, vSpan);
    return div;
  }

  function wireInputKeys(input: HTMLInputElement | HTMLSelectElement, finish: () => void, original: string): void {
    input.addEventListener('keydown', (ev: Event) => {
      const key = (ev as KeyboardEvent).key;
      if (key === 'Enter') input.blur();
      if (key === 'Escape') {
        ev.stopPropagation(); // don't also fire the global Escape-to-select
        input.value = original; // so the implicit blur can't fire a 'change' commit
        finish();
      }
    });
    input.addEventListener('blur', () => finish());
  }

  function textRow(k: string, value: string, commit: (v: string) => void): HTMLElement {
    return inlineEditRow(k, value || '—', (finish) => {
      const input = document.createElement('input');
      input.type = 'text';
      input.value = value;
      input.addEventListener('change', () => commit(input.value));
      wireInputKeys(input, finish, value);
      return input;
    });
  }

  function numberRow(k: string, value: number, commit: (v: number) => void, step = 0.1): HTMLElement {
    const shown = String(Math.round(value * 1000) / 1000);
    return inlineEditRow(k, shown, (finish) => {
      const input = document.createElement('input');
      input.type = 'number';
      input.step = String(step);
      input.value = shown;
      input.addEventListener('change', () => {
        const v = parseFloat(input.value);
        if (Number.isFinite(v)) commit(v);
      });
      wireInputKeys(input, finish, shown);
      return input;
    });
  }

  function selectRow(k: string, value: string, options: string[], commit: (v: string) => void): HTMLElement {
    return inlineEditRow(k, value, (finish) => {
      const sel = document.createElement('select');
      for (const o of options) {
        const opt = document.createElement('option');
        opt.value = o;
        opt.textContent = o;
        opt.selected = o === value;
        sel.appendChild(opt);
      }
      sel.addEventListener('change', () => sel.value !== value && commit(sel.value));
      wireInputKeys(sel, finish, value);
      return sel;
    });
  }

  /** Boolean rows toggle directly on click — a two-step swap-to-checkbox would be busywork. */
  function checkboxRow(k: string, checked: boolean, commit: (v: boolean) => void): HTMLElement {
    const div = document.createElement('div');
    div.className = 'props-row props-editable';
    const kSpan = document.createElement('span');
    kSpan.textContent = k;
    const vSpan = document.createElement('span');
    vSpan.className = 'props-value';
    vSpan.textContent = checked ? 'yes' : 'no';
    vSpan.title = 'click to toggle';
    vSpan.addEventListener('click', () => commit(!checked));
    div.append(kSpan, vSpan);
    return div;
  }

  function propsRows(state: AppState): Array<[string, string]> | null {
    const board = state.board;
    const sel = state.selection;
    if (!board || !sel) return null;
    switch (sel.kind) {
      case 'component':
        return null; // editable form built by buildComponentProps
      case 'hole':
        return null; // editable form built by buildHoleProps
      case 'track': {
        const t = board.tracks.find((x) => x.id === sel.id);
        if (!t) return null;
        return [
          ['type', 'track'],
          ['net', t.net],
          ['layer', t.layer],
          ['width', `${t.width} mm`],
        ];
      }
      case 'via': {
        const v = board.vias.find((x) => x.id === sel.id);
        if (!v) return null;
        return [
          ['type', 'via'],
          ['net', v.net],
          ['at', `${v.at.x.toFixed(2)}, ${v.at.y.toFixed(2)} mm`],
          ['size', `${v.diameter} / ${v.drill} mm`],
        ];
      }
      case 'zone':
        return null; // editable form built by buildZoneProps
      case 'keepout':
        return null; // editable form built by buildKeepoutProps
      case 'silk':
        return null; // editable form built by buildSilkProps
      case 'silkLine':
        return null; // built by buildSilkLineProps
      case 'silkGroup':
        return null; // built by buildSilkGroupProps
      case 'dimension': {
        const dim = board.dimensions.find((x) => x.id === sel.id);
        if (!dim) return null;
        const len = Math.hypot(dim.b.x - dim.a.x, dim.b.y - dim.a.y);
        return [
          ['type', 'dimension'],
          ['length', `${len.toFixed(2)} mm`],
          ['a', `${dim.a.x.toFixed(2)}, ${dim.a.y.toFixed(2)}`],
          ['b', `${dim.b.x.toFixed(2)}, ${dim.b.y.toFixed(2)}`],
        ];
      }
    }
  }

  function buildProps(state: AppState): void {
    els.propsPanel.replaceChildren();
    if (state.multiSelection.length > 1) {
      const head = document.createElement('div');
      head.className = 'props-row';
      const kSpan = document.createElement('span');
      kSpan.textContent = 'selected';
      const vSpan = document.createElement('span');
      vSpan.textContent = `${state.multiSelection.length} components`;
      head.append(kSpan, vSpan);
      const list = document.createElement('div');
      list.className = 'props-desc';
      list.textContent = state.multiSelection.join(' ');
      const hint = document.createElement('div');
      hint.className = 'props-desc';
      hint.textContent = 'Drag any member to move the group. Del removes all.';
      els.propsPanel.append(head, list, hint);
      return;
    }
    const sel = state.selection;
    const board = state.board;
    if (board && (state.silkSelection ?? []).length > 0) {
      buildSilkMultiProps(state.silkSelection, board);
      return;
    }
    if (sel && board && sel.kind === 'silkGroup') {
      const g = (board.silkGroups ?? []).find((x) => x.id === sel.id);
      if (g) {
        buildSilkGroupProps(g);
        return;
      }
    }
    if (sel && board && sel.kind === 'silkLine') {
      const l = board.silkLines.find((x) => x.id === sel.id);
      if (l) {
        buildSilkLineProps(l);
        return;
      }
    }
    if (sel && board && sel.kind === 'component') {
      const c = board.components.find((x) => x.refdes === sel.refdes);
      if (c) {
        buildComponentProps(c);
        return;
      }
    }
    if (sel && board && sel.kind === 'hole') {
      const h = board.holes.find((x) => x.id === sel.id);
      if (h) {
        buildHoleProps(h);
        return;
      }
    }
    if (sel && board && sel.kind === 'keepout') {
      const k = board.keepouts.find((x) => x.id === sel.id);
      if (k) {
        buildKeepoutProps(k);
        return;
      }
    }
    if (sel && board && sel.kind === 'zone') {
      const z = board.zones.find((x) => x.id === sel.id);
      if (z) {
        buildZoneProps(z, board);
        return;
      }
    }
    if (sel && board && sel.kind === 'silk') {
      const s = board.silk.find((x) => x.id === sel.id);
      if (s) {
        buildSilkProps(s);
        return;
      }
    }
    const rows = propsRows(state);
    if (!rows) {
      const hint = document.createElement('div');
      hint.className = 'props-empty';
      hint.textContent = 'nothing selected';
      els.propsPanel.appendChild(hint);
      return;
    }
    for (const [k, v] of rows) els.propsPanel.appendChild(staticRow(k, v));
  }

  function buildComponentProps(c: ComponentInst): void {
    const refdes = c.refdes;
    els.propsPanel.append(
      staticRow('refdes', refdes),
      textRow('value', c.fields.value ?? '', (v) => actions.sendOp({ op: 'setComponentFields', refdes, fields: { value: v } })),
      numberRow('x mm', c.at.x, (v) => actions.sendOp({ op: 'moveComponent', refdes, at: { x: v, y: c.at.y } })),
      numberRow('y mm', c.at.y, (v) => actions.sendOp({ op: 'moveComponent', refdes, at: { x: c.at.x, y: v } })),
      numberRow('rot °', c.rotation, (v) => actions.sendOp({ op: 'moveComponent', refdes, rotation: v }), 45),
      selectRow('side', c.side, ['top', 'bottom'], (v) => actions.sendOp({ op: 'moveComponent', refdes, side: v as 'top' | 'bottom' })),
      textRow('role', c.fields.role ?? '', (v) => actions.sendOp({ op: 'setComponentFields', refdes, fields: { role: v } })),
    );
    if (c.fields.package) els.propsPanel.appendChild(staticRow('package', c.fields.package));
    if (c.lcsc) els.propsPanel.appendChild(staticRow('lcsc', c.lcsc));
    if (c.fields.mfr) els.propsPanel.appendChild(staticRow('mfr', c.fields.mfr));
    els.propsPanel.appendChild(staticRow('pads', String(c.footprint.pads.length)));
    if (c.fields.description && c.fields.description !== c.fields.value) {
      const desc = document.createElement('div');
      desc.className = 'props-desc';
      desc.textContent = c.fields.description;
      els.propsPanel.appendChild(desc);
    }
    const center = document.createElement('button');
    center.type = 'button';
    center.className = 'props-center';
    center.textContent = 'center in view →';
    center.addEventListener('click', () => actions.focusComponent(refdes));
    els.propsPanel.appendChild(center);
  }

  function buildSilkProps(s: SilkText): void {
    const id = s.id;
    const edit = (patch: Partial<Omit<SilkText, 'id'>>): void =>
      actions.sendOp({ op: 'editSilkText', id, text: patch });
    els.propsPanel.append(
      staticRow('type', 'silk text'),
      textRow('text', s.text, (v) => {
        if (v.trim() !== '') edit({ text: v });
      }),
      numberRow('height mm', s.height, (v) => {
        if (v > 0) edit({ height: v });
      }, 0.1),
      numberRow('rot °', s.rotation, (v) => edit({ rotation: v }), 45),
      selectRow('layer', s.layer, ['F.Silk', 'B.Silk'], (v) => edit({ layer: v as SilkText['layer'] })),
      numberRow('x mm', s.at.x, (v) => edit({ at: { x: v, y: s.at.y } })),
      numberRow('y mm', s.at.y, (v) => edit({ at: { x: s.at.x, y: v } })),
    );
  }

  function actionButton(label: string, onClick: () => void, title?: string): HTMLButtonElement {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'props-center';
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    return b;
  }

  function hintRow(text: string): HTMLElement {
    const d = document.createElement('div');
    d.className = 'props-desc';
    d.textContent = text;
    return d;
  }

  function buildSilkGroupProps(g: SilkGroup): void {
    const id = g.id;
    const edit = (patch: Partial<Omit<SilkGroup, 'id'>>): void => actions.sendOp({ op: 'editSilkGroup', id, group: patch });
    const c = silkGroupCenter(g);
    const size = silkGroupSize(g);
    const content = [
      g.fills.length ? `${g.fills.length} shape${g.fills.length === 1 ? '' : 's'}` : '',
      g.lines.length ? `${g.lines.length} line${g.lines.length === 1 ? '' : 's'}` : '',
      g.texts.length ? `${g.texts.length} text${g.texts.length === 1 ? '' : 's'}` : '',
    ].filter(Boolean);
    els.propsPanel.append(
      staticRow('type', 'silk group'),
      textRow('name', g.name, (v) => v.trim() && edit({ name: v.trim() })),
      selectRow('layer', g.layer, ['F.Silk', 'B.Silk'], (v) => edit({ layer: v as SilkGroup['layer'] })),
      numberRow('x mm', c.x, (v) => edit(centerSilkGroupAt(g, { x: v, y: c.y }))),
      numberRow('y mm', c.y, (v) => edit(centerSilkGroupAt(g, { x: c.x, y: v }))),
      numberRow('width mm', size.width, (v) => v > 0 && edit(rescaleSilkGroupAboutCenter(g, (g.scale * v) / size.width))),
      numberRow('height mm', size.height, (v) => v > 0 && edit(rescaleSilkGroupAboutCenter(g, (g.scale * v) / size.height))),
      numberRow('rot °', g.rotation, (v) => edit(setSilkGroupRotation(g, v)), 15),
      checkboxRow('mirror', !!g.mirror, (v) => edit(setSilkGroupMirror(g, v))),
    );
    // Each text item stays editable inside the group.
    g.texts.forEach((t, i) => {
      els.propsPanel.appendChild(
        textRow(g.texts.length === 1 ? 'text' : `text ${i + 1}`, t.text, (v) => {
          if (v.trim() === '') return;
          edit({ texts: g.texts.map((x, j) => (j === i ? { ...x, text: v } : x)) });
        }),
      );
    });
    els.propsPanel.append(
      staticRow('contents', content.join(', ') || 'empty'),
      actionButton('ungroup', () => actions.sendOp({ op: 'ungroupSilk', id }), 'Split into loose items (⌘⇧G)'),
      hintRow('Drag to move · corners resize · knob rotates (Shift snaps 15°) · R turns 90°.'),
    );
  }

  function buildSilkLineProps(l: SilkLine): void {
    const len = Math.hypot(l.end.x - l.start.x, l.end.y - l.start.y);
    els.propsPanel.append(
      staticRow('type', 'silk line'),
      staticRow('layer', l.layer),
      staticRow('length', `${len.toFixed(2)} mm`),
      staticRow('width', `${l.width} mm`),
      actionButton('make group', () => actions.sendOp({ op: 'groupSilk', ids: [l.id] }), 'Turn into a movable silk group (⌘G)'),
      hintRow('Shift-click or drag a box to select more silk, then ⌘G to group.'),
    );
  }

  function buildSilkMultiProps(ids: string[], board: Board): void {
    const layers = new Set<string>();
    for (const id of ids) {
      const item =
        board.silk.find((x) => x.id === id) ??
        board.silkLines.find((x) => x.id === id) ??
        (board.silkGroups ?? []).find((x) => x.id === id);
      if (item) layers.add(item.layer);
    }
    els.propsPanel.append(staticRow('selected', `${ids.length} silk item${ids.length === 1 ? '' : 's'}`));
    if (layers.size > 1) {
      els.propsPanel.appendChild(hintRow('Items are on both silk layers; a group must be on one layer.'));
    } else {
      els.propsPanel.appendChild(actionButton('group', () => actions.sendOp({ op: 'groupSilk', ids }), 'Combine into one group (⌘G)'));
    }
    els.propsPanel.appendChild(hintRow('Shift-click adds/removes items. Del removes them all.'));
  }

  function buildKeepoutProps(k: Keepout): void {
    const id = k.id;
    const edit = (patch: Partial<Omit<Keepout, 'id'>>): void => actions.sendOp({ op: 'editKeepout', id, keepout: patch });
    const xs = k.polygon.map((p) => p.x);
    const ys = k.polygon.map((p) => p.y);
    els.propsPanel.append(
      staticRow('type', 'keepout'),
      staticRow('layers', Array.isArray(k.layers) ? k.layers.join(' ') : String(k.layers)),
      checkboxRow('blocks copper', k.keepout.copper, (v) => edit({ keepout: { ...k.keepout, copper: v } })),
      checkboxRow('blocks via', k.keepout.via, (v) => edit({ keepout: { ...k.keepout, via: v } })),
      checkboxRow('blocks pour only', k.keepout.pour ?? false, (v) => edit({ keepout: { ...k.keepout, pour: v } })),
    );
    // Axis-aligned rectangles (the common case) get editable bounds; anything
    // else shows its extent read-only.
    const isRect = k.polygon.length === 4 && new Set(xs).size === 2 && new Set(ys).size === 2;
    if (isRect) {
      const x0 = Math.min(...xs);
      const x1 = Math.max(...xs);
      const y0 = Math.min(...ys);
      const y1 = Math.max(...ys);
      const rect = (nx0: number, nx1: number, ny0: number, ny1: number): void => {
        if (nx1 <= nx0 || ny1 <= ny0) return;
        edit({
          polygon: [
            { x: nx0, y: ny0 },
            { x: nx1, y: ny0 },
            { x: nx1, y: ny1 },
            { x: nx0, y: ny1 },
          ],
        });
      };
      els.propsPanel.append(
        numberRow('x min', x0, (v) => rect(v, x1, y0, y1)),
        numberRow('x max', x1, (v) => rect(x0, v, y0, y1)),
        numberRow('y min', y0, (v) => rect(x0, x1, v, y1)),
        numberRow('y max', y1, (v) => rect(x0, x1, y0, v)),
        staticRow('size', `${(x1 - x0).toFixed(2)} × ${(y1 - y0).toFixed(2)} mm`),
      );
    } else {
      els.propsPanel.append(
        staticRow('points', String(k.polygon.length)),
        staticRow('extent', `${(Math.max(...xs) - Math.min(...xs)).toFixed(1)} × ${(Math.max(...ys) - Math.min(...ys)).toFixed(1)} mm`),
      );
      const hint = document.createElement('div');
      hint.className = 'props-desc';
      hint.textContent = 'polygon keepout — bounds editing applies to rectangles only';
      els.propsPanel.appendChild(hint);
    }
  }

  function buildZoneProps(z: Zone, board: Board): void {
    const id = z.id;
    const edit = (patch: Partial<Omit<Zone, 'id' | 'fill'>>): void => actions.sendOp({ op: 'editZone', id, zone: patch });
    const xs = z.polygon.map((p) => p.x);
    const ys = z.polygon.map((p) => p.y);
    els.propsPanel.append(
      staticRow('type', 'zone'),
      textRow('net', z.net, (v) => edit({ net: v })),
      selectRow('layer', z.layer, copperLayersOf(board), (v) => edit({ layer: v as LayerId })),
      numberRow('clearance', z.clearance, (v) => edit({ clearance: v }), 0.05),
      numberRow('min width', z.minWidth, (v) => edit({ minWidth: v }), 0.05),
      numberRow('thermal gap', z.thermal.gap, (v) => edit({ thermal: { ...z.thermal, gap: v } }), 0.05),
      numberRow('thermal spoke', z.thermal.spokeWidth, (v) => edit({ thermal: { ...z.thermal, spokeWidth: v } }), 0.05),
    );
    // Axis-aligned rectangles (the common case, e.g. a full-board pour) get
    // editable bounds; anything else shows its extent read-only — mirrors the
    // keepout polygon treatment above.
    const isRect = z.polygon.length === 4 && new Set(xs).size === 2 && new Set(ys).size === 2;
    if (isRect) {
      const x0 = Math.min(...xs);
      const x1 = Math.max(...xs);
      const y0 = Math.min(...ys);
      const y1 = Math.max(...ys);
      const rect = (nx0: number, nx1: number, ny0: number, ny1: number): void => {
        if (nx1 <= nx0 || ny1 <= ny0) return;
        edit({
          polygon: [
            { x: nx0, y: ny0 },
            { x: nx1, y: ny0 },
            { x: nx1, y: ny1 },
            { x: nx0, y: ny1 },
          ],
        });
      };
      els.propsPanel.append(
        numberRow('x min', x0, (v) => rect(v, x1, y0, y1)),
        numberRow('x max', x1, (v) => rect(x0, v, y0, y1)),
        numberRow('y min', y0, (v) => rect(x0, x1, v, y1)),
        numberRow('y max', y1, (v) => rect(x0, x1, y0, v)),
        staticRow('size', `${(x1 - x0).toFixed(2)} × ${(y1 - y0).toFixed(2)} mm`),
      );
    } else {
      els.propsPanel.append(
        staticRow('points', String(z.polygon.length)),
        staticRow('extent', `${(Math.max(...xs) - Math.min(...xs)).toFixed(1)} × ${(Math.max(...ys) - Math.min(...ys)).toFixed(1)} mm`),
      );
      const hint = document.createElement('div');
      hint.className = 'props-desc';
      hint.textContent = 'polygon zone — bounds editing applies to rectangles only';
      els.propsPanel.appendChild(hint);
    }
  }

  function buildHoleProps(h: MountingHole): void {
    const id = h.id;
    const isSlotHole = (h.slotLength ?? 0) > h.drill;
    const edit = (patch: Partial<Omit<MountingHole, 'id'>>): void => actions.sendOp({ op: 'editHole', id, hole: patch });
    els.propsPanel.append(
      staticRow('type', `${h.plated ? 'plated ' : ''}${isSlotHole ? 'slot' : 'hole'}`),
      numberRow('x mm', h.at.x, (v) => edit({ at: { x: v, y: h.at.y } })),
      numberRow('y mm', h.at.y, (v) => edit({ at: { x: h.at.x, y: v } })),
      numberRow(isSlotHole ? 'width mm' : 'drill mm', h.drill, (v) => {
        edit(h.plated ? { drill: v } : { drill: v, padDiameter: v });
      }),
      numberRow('slot len mm', h.slotLength ?? 0, (v) => edit({ slotLength: v }), 0.5),
      numberRow('rot °', h.rotation ?? 0, (v) => edit({ rotation: v }), 45),
      checkboxRow('plated', h.plated, (v) => edit({ plated: v })),
    );
    if (h.plated) {
      els.propsPanel.appendChild(numberRow('pad Ø mm', h.padDiameter, (v) => edit({ padDiameter: v })));
    }
    const cs = h.countersink;
    els.propsPanel.appendChild(
      numberRow('csk Ø mm', cs?.diameter ?? 0, (v) => edit({ countersink: { side: 'top', ...cs, diameter: v } })),
    );
    if (cs) {
      els.propsPanel.append(
        numberRow('csk angle °', cs.angle ?? 90, (v) => edit({ countersink: { ...cs, angle: v } }), 10),
        selectRow('csk side', cs.side, ['top', 'bottom'], (v) => edit({ countersink: { ...cs, side: v as 'top' | 'bottom' } })),
      );
    }
    const hint = document.createElement('div');
    hint.className = 'props-desc';
    hint.textContent = 'slot len 0 = plain round hole; csk Ø 0 = no countersink';
    els.propsPanel.appendChild(hint);
  }

  function updateSelection(state: AppState): void {
    for (const [name, row] of netRows) {
      const selected = state.selectedNet === name;
      row.classList.toggle('selected', selected);
      // Island count badge on the selected net (matches the renderer's tinting).
      // Update only the name span so the trackWidth span (.net-width) survives.
      const count = selected && state.board ? islandsFor(state.board, name).length : 0;
      const nameSpan = row.querySelector('.net-name');
      if (nameSpan) nameSpan.textContent = count > 1 ? `${name} — ${count} islands` : name;
    }
    const selRefdes = state.selection?.kind === 'component' ? state.selection.refdes : null;
    const multi = new Set(state.multiSelection);
    for (const [refdes, chip] of bomRowsByRefdes) {
      chip.classList.toggle('selected', refdes === selRefdes || multi.has(refdes));
    }
  }

  /**
   * Keyboard navigation for the sidebar lists. With a net selected, Arrow
   * Up/Down step to the adjacent net (alphabetical order, as rendered); with a
   * component (BOM item) selected, they step to the adjacent refdes in BOM
   * render order and recenter the view (same path as clicking a chip). Clamps
   * at the ends. Returns true when it owns the key so the caller can preventDefault.
   */
  function navigateList(dir: 1 | -1): boolean {
    const state = store.get();
    if (state.selectedNet !== null && netRows.has(state.selectedNet)) {
      const names = [...netRows.keys()];
      const idx = names.indexOf(state.selectedNet);
      const next = names[Math.max(0, Math.min(names.length - 1, idx + dir))];
      if (next && next !== state.selectedNet) {
        store.set({ selectedNet: next });
        netRows.get(next)?.scrollIntoView({ block: 'nearest' });
      }
      return true;
    }
    if (state.selection?.kind === 'component') {
      const refs = [...bomRowsByRefdes.keys()];
      const idx = refs.indexOf(state.selection.refdes);
      if (idx >= 0) {
        const next = refs[Math.max(0, Math.min(refs.length - 1, idx + dir))];
        if (next && next !== state.selection.refdes) {
          actions.focusComponent(next);
          bomRowsByRefdes.get(next)?.scrollIntoView({ block: 'nearest' });
        }
        return true;
      }
    }
    return false;
  }

  function updateStatusBar(state: AppState): void {
    els.statusCursor.textContent = state.cursorMm
      ? `x: ${state.cursorMm.x.toFixed(2)} y: ${state.cursorMm.y.toFixed(2)}`
      : 'x: -- y: --';
    els.statusZoom.textContent = `${state.view.scale.toFixed(1)} px/mm`;
    els.statusHover.textContent = state.hover ? hoverText(state.hover) : '';
    els.statusMeasure.textContent = state.measureMm !== null ? `measure: ${state.measureMm.toFixed(2)} mm` : '';
    els.statusConn.textContent = state.connected ? 'connected' : 'disconnected';
    els.statusConn.classList.toggle('connected', state.connected);
    els.statusConn.classList.toggle('disconnected', !state.connected);
    els.sideBadge.hidden = !state.view.flipped;
  }

  // ---------------------------------------------------------------------------
  // Toolbar (Task 10): tool buttons, per-tool options row, snap toggle, undo/redo.
  // ---------------------------------------------------------------------------

  function buildToolButtons(): void {
    els.toolButtons.replaceChildren();
    for (const tool of toolManager.tools) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'tool-btn';
      btn.dataset.toolId = tool.id;
      btn.title = `${tool.label} (${tool.shortcut})`;
      btn.textContent = `${tool.label} (${tool.shortcut})`;
      btn.addEventListener('click', () => toolManager.setActive(tool.id));
      els.toolButtons.appendChild(btn);
    }
  }

  function updateToolButtons(state: AppState): void {
    for (const btn of Array.from(els.toolButtons.children)) {
      if (btn instanceof HTMLElement) {
        btn.classList.toggle('active', btn.dataset.toolId === state.activeTool);
      }
    }
  }

  /** Keep zoneLayer/zoneNet pointed at a value that actually exists on the current board. */
  function syncToolOptionDefaults(state: AppState): void {
    const board = state.board;
    if (!board) return;
    const layers = copperLayersOf(board);
    const nets = board.nets.map((n) => n.name);
    const cur = state.toolOptions;
    const patch: Partial<ToolOptions> = {};
    if (!layers.includes(cur.zoneLayer)) patch.zoneLayer = layers[0];
    if (!layers.includes(cur.trackLayer)) patch.trackLayer = layers[0];
    if (!nets.includes(cur.zoneNet)) patch.zoneNet = nets[0] ?? '';
    if (!nets.includes(cur.viaNet)) patch.viaNet = nets.includes('GND') ? 'GND' : nets[0] ?? '';
    if (Object.keys(patch).length > 0) {
      store.set({ toolOptions: { ...cur, ...patch } });
    }
  }

  function setToolOptions(patch: Partial<ToolOptions>): void {
    store.set({ toolOptions: { ...store.get().toolOptions, ...patch } });
  }

  function buildToolOptions(state: AppState): void {
    els.toolOptions.replaceChildren();
    measureReadoutEl = null;
    const board = state.board;
    const opts = state.toolOptions;

    switch (state.activeTool) {
      case 'outline': {
        const row = document.createElement('div');
        row.className = 'tool-options-row';
        const buttons = document.createElement('div');
        buttons.style.display = 'flex';
        buttons.style.gap = '4px';
        for (const mode of ['rect', 'polygon'] as const) {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'tool-suboption' + (opts.outlineMode === mode ? ' active' : '');
          btn.textContent = mode;
          btn.addEventListener('click', () => setToolOptions({ outlineMode: mode }));
          buttons.appendChild(btn);
        }
        row.appendChild(buttons);
        const hint = document.createElement('div');
        hint.className = 'tool-hint';
        hint.textContent = 'Rect: drag corners (Shift = square). Polygon: click points, Enter/dblclick closes.';
        row.appendChild(hint);
        els.toolOptions.appendChild(row);
        break;
      }
      case 'zone': {
        if (!board) break;
        const row = document.createElement('div');
        row.className = 'tool-options-row';

        const layerLabel = document.createElement('label');
        layerLabel.textContent = 'layer';
        const layerSel = document.createElement('select');
        for (const l of copperLayersOf(board)) {
          const o = document.createElement('option');
          o.value = l;
          o.textContent = l;
          o.selected = l === opts.zoneLayer;
          layerSel.appendChild(o);
        }
        layerSel.addEventListener('change', () => setToolOptions({ zoneLayer: layerSel.value as LayerId }));
        layerLabel.appendChild(layerSel);

        const netLabel = document.createElement('label');
        netLabel.textContent = 'net';
        const netSel = document.createElement('select');
        for (const n of board.nets.map((x) => x.name)) {
          const o = document.createElement('option');
          o.value = n;
          o.textContent = n;
          o.selected = n === opts.zoneNet;
          netSel.appendChild(o);
        }
        netSel.addEventListener('change', () => setToolOptions({ zoneNet: netSel.value }));
        netLabel.appendChild(netSel);

        row.append(layerLabel, netLabel);
        els.toolOptions.appendChild(row);
        break;
      }
      case 'hole': {
        const row = document.createElement('div');
        row.className = 'tool-options-row';

        const drillLabel = document.createElement('label');
        drillLabel.textContent = 'drill mm';
        const drillInput = document.createElement('input');
        drillInput.type = 'number';
        drillInput.step = '0.1';
        drillInput.min = '0.1';
        drillInput.value = String(opts.holeDrillMm);
        drillInput.addEventListener('change', () => {
          const v = parseFloat(drillInput.value);
          if (Number.isFinite(v) && v > 0) setToolOptions({ holeDrillMm: v });
        });
        drillLabel.appendChild(drillInput);

        const platedLabel = document.createElement('label');
        const platedInput = document.createElement('input');
        platedInput.type = 'checkbox';
        platedInput.checked = opts.holePlated;
        platedInput.addEventListener('change', () => setToolOptions({ holePlated: platedInput.checked }));
        platedLabel.append(platedInput, ' plated');

        row.append(drillLabel, platedLabel);
        els.toolOptions.appendChild(row);
        break;
      }
      case 'via': {
        if (!board) break;
        const row = document.createElement('div');
        row.className = 'tool-options-row';

        const netLabel = document.createElement('label');
        netLabel.textContent = 'net';
        const netSel = document.createElement('select');
        for (const n of board.nets.map((x) => x.name)) {
          const o = document.createElement('option');
          o.value = n;
          o.textContent = n;
          o.selected = n === opts.viaNet;
          netSel.appendChild(o);
        }
        netSel.addEventListener('change', () => setToolOptions({ viaNet: netSel.value }));
        netLabel.appendChild(netSel);

        const hint = document.createElement('div');
        hint.className = 'tool-hint';
        hint.textContent = 'Click copper to drop a via on its net; over bare board the dropdown net is used. Size comes from the net class.';

        row.append(netLabel, hint);
        els.toolOptions.appendChild(row);
        break;
      }
      case 'track': {
        if (!board) break;
        const row = document.createElement('div');
        row.className = 'tool-options-row';

        const layerLabel = document.createElement('label');
        layerLabel.textContent = 'layer';
        const layerSel = document.createElement('select');
        for (const l of copperLayersOf(board)) {
          const o = document.createElement('option');
          o.value = l;
          o.textContent = l;
          o.selected = l === opts.trackLayer;
          layerSel.appendChild(o);
        }
        layerSel.addEventListener('change', () => setToolOptions({ trackLayer: layerSel.value as LayerId }));
        layerLabel.appendChild(layerSel);

        const hint = document.createElement('div');
        hint.className = 'tool-hint';
        hint.textContent =
          'Click a pad/track to start on its net, then click to lay vertices (Shift = free angle). L switches layer + drops a via. Same-net click, Enter, or dbl-click finishes; Esc discards.';

        row.append(layerLabel, hint);
        els.toolOptions.appendChild(row);
        break;
      }
      case 'dimension': {
        appendHint('Click the two points to measure, then click a third time to place the dimension line.');
        break;
      }
      case 'measure': {
        const readout = document.createElement('div');
        readout.className = 'tool-hint';
        readout.textContent = state.measureMm !== null ? `${state.measureMm.toFixed(2)} mm` : 'drag to measure';
        els.toolOptions.appendChild(readout);
        measureReadoutEl = readout;
        break;
      }
      case 'select': {
        appendHint(
          'Click to select. Drag a component to move it. Drag on empty space to window-select several; drag any member to move them together. R rotate, F flip, Del/Backspace remove.',
        );
        break;
      }
      case 'ripup': {
        appendHint('Click a track/via to remove it. Alt-click removes the whole net.');
        break;
      }
      case 'keepout': {
        appendHint('Click points to build a polygon. Enter or double-click closes it.');
        break;
      }
      case 'silk': {
        appendHint('Click to place a text label. Enter commits, Esc cancels.');
        const row = document.createElement('div');
        row.className = 'tool-options-row';
        for (const layer of ['F.Silk', 'B.Silk'] as const) {
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = `Import SVG → ${layer}`;
          b.title = 'Add vector art as an editable silk group (or drop an .svg onto the board)';
          b.addEventListener('click', () => actions.importSvg(layer));
          row.appendChild(b);
        }
        els.toolOptions.appendChild(row);
        break;
      }
      default:
        break;
    }

    function appendHint(text: string): void {
      const hint = document.createElement('div');
      hint.className = 'tool-hint';
      hint.textContent = text;
      els.toolOptions.appendChild(hint);
    }
  }

  function updateMeasureReadout(state: AppState): void {
    if (measureReadoutEl) {
      measureReadoutEl.textContent = state.measureMm !== null ? `${state.measureMm.toFixed(2)} mm` : 'drag to measure';
    }
  }

  // ---------------------------------------------------------------------------
  // Search: components (refdes, value, description, mfr, role, LCSC id,
  // footprint name) and nets by name. Selecting a component result selects it
  // and centers the view (same path as the BOM chips); selecting a net result
  // highlights the net (which also tints its islands).
  // ---------------------------------------------------------------------------

  interface SearchHit {
    kind: 'component' | 'net';
    key: string;
    label: string;
    detail: string;
  }

  function computeSearchHits(board: Board, rawQuery: string): SearchHit[] {
    const query = rawQuery.trim().toLowerCase();
    if (!query) return [];
    const hits: { hit: SearchHit; rank: number }[] = [];
    for (const c of board.components) {
      const haystacks = [
        c.refdes,
        c.fields.value ?? '',
        c.fields.description ?? '',
        c.fields.mfr ?? '',
        c.fields.role ?? '',
        c.lcsc,
        c.footprint.name,
      ];
      const idx = haystacks.findIndex((h) => h.toLowerCase().includes(query));
      if (idx === -1) continue;
      const starts = haystacks[idx].toLowerCase().startsWith(query);
      hits.push({
        rank: (starts ? 0 : 10) + idx,
        hit: {
          kind: 'component',
          key: c.refdes,
          label: c.refdes,
          detail: [c.fields.value, c.fields.mfr, c.lcsc].filter(Boolean).join(' · '),
        },
      });
    }
    for (const n of board.nets) {
      if (!n.name.toLowerCase().includes(query)) continue;
      hits.push({
        rank: n.name.toLowerCase().startsWith(query) ? 1 : 11,
        hit: { kind: 'net', key: n.name, label: n.name, detail: `net · ${n.pins.length} pins` },
      });
    }
    hits.sort((a, b) => a.rank - b.rank || a.hit.label.localeCompare(b.hit.label));
    return hits.slice(0, 20).map((h) => h.hit);
  }

  function wireSearch(): void {
    let hits: SearchHit[] = [];
    let active = -1;

    function close(): void {
      els.searchResults.hidden = true;
      els.searchResults.replaceChildren();
      hits = [];
      active = -1;
    }

    function choose(hit: SearchHit): void {
      if (hit.kind === 'component') {
        store.set({ selection: { kind: 'component', refdes: hit.key }, multiSelection: [] });
        actions.focusComponent(hit.key);
      } else {
        store.set({ selectedNet: hit.key });
      }
      close();
      els.searchInput.blur();
    }

    function render(): void {
      els.searchResults.replaceChildren();
      els.searchResults.hidden = hits.length === 0;
      hits.forEach((hit, i) => {
        const row = document.createElement('div');
        row.className = 'search-result-item' + (i === active ? ' active' : '');
        const label = document.createElement('span');
        label.className = 'search-result-label';
        label.textContent = hit.label;
        const detail = document.createElement('span');
        detail.className = 'search-result-detail';
        detail.textContent = hit.detail;
        row.append(label, detail);
        // mousedown, not click: fires before the input's blur closes the list.
        row.addEventListener('mousedown', (ev) => {
          ev.preventDefault();
          choose(hit);
        });
        els.searchResults.appendChild(row);
      });
    }

    els.searchInput.addEventListener('input', () => {
      const board = store.get().board;
      hits = board ? computeSearchHits(board, els.searchInput.value) : [];
      active = hits.length > 0 ? 0 : -1;
      render();
    });
    els.searchInput.addEventListener('keydown', (ev) => {
      if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
        ev.preventDefault();
        if (hits.length === 0) return;
        active = (active + (ev.key === 'ArrowDown' ? 1 : hits.length - 1)) % hits.length;
        render();
      } else if (ev.key === 'Enter') {
        if (active >= 0 && active < hits.length) choose(hits[active]);
      } else if (ev.key === 'Escape') {
        close();
        els.searchInput.blur();
        ev.stopPropagation(); // don't also reset the active tool
      }
    });
    els.searchInput.addEventListener('blur', () => {
      // Delay so a result mousedown wins the race.
      setTimeout(close, 100);
    });
  }

  // ---------------------------------------------------------------------------
  // Project controls: Save (explicit flush; the server also autosaves after
  // every op) and Open (modal listing every .flamingo the server can see).
  // ---------------------------------------------------------------------------

  function wireProjectControls(): void {
    els.saveBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const res = await fetch('/api/save', { method: 'POST' });
          const body = await res.json();
          if (!res.ok || !body.ok) throw new Error(body.error ?? res.statusText);
          els.saveBtn.textContent = 'Saved';
        } catch {
          els.saveBtn.textContent = 'Save failed';
          els.saveBtn.classList.add('err');
        }
        setTimeout(() => {
          els.saveBtn.textContent = 'Save';
          els.saveBtn.classList.remove('err');
        }, 1500);
      })();
    });
    els.openBtn.addEventListener('click', showProjectsModal);
    // Cmd/Ctrl+S saves the board file, not the browser's "save page as" dialog.
    // Registered here (not main.ts's shortcut map) so it works even while an
    // input has focus, and always preventDefaults the browser behavior.
    window.addEventListener('keydown', (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 's') {
        ev.preventDefault();
        els.saveBtn.click();
      }
    });
  }

  /**
   * Click the header project name to rename the board inline: the span swaps
   * to a text input (no browser prompt). Enter or blur commits, Escape
   * cancels. Commit trims and ignores an empty or unchanged name, otherwise
   * sends `setBoardMeta`; the board update that streams back refreshes the
   * name everywhere it's shown.
   */
  function wireProjectRename(): void {
    els.projectName.addEventListener('click', () => {
      if (renamingName) return;
      const board = store.get().board;
      if (!board) return;
      renamingName = true;
      const current = board.name;
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'project-name-input';
      input.value = current;
      els.projectName.replaceChildren(input);
      input.focus();
      input.select();
      let done = false;
      const finish = (commit: boolean): void => {
        if (done) return;
        done = true;
        renamingName = false;
        const next = input.value.trim();
        const changed = commit && next !== '' && next !== current;
        if (changed) actions.sendOp({ op: 'setBoardMeta', name: next });
        // Show the intended name immediately; the ws board update confirms it.
        els.projectName.textContent = changed ? next : store.get().board?.name ?? current;
      };
      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          finish(true);
        } else if (ev.key === 'Escape') {
          ev.stopPropagation(); // don't also fire any global Escape handler
          finish(false);
        }
      });
      input.addEventListener('blur', () => finish(true));
    });
  }

  function showProjectsModal(): void {
    const scrim = document.createElement('div');
    scrim.className = 'modal-scrim';
    const modal = document.createElement('div');
    modal.className = 'modal';
    const head = document.createElement('div');
    head.className = 'modal-head';
    const title = document.createElement('span');
    title.className = 'modal-title';
    title.textContent = 'Open project';
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.textContent = '×';
    head.append(title, closeBtn);
    const list = document.createElement('div');
    list.className = 'project-list';
    list.textContent = 'loading…';
    modal.append(head, list);
    scrim.appendChild(modal);
    document.body.appendChild(scrim);

    const close = (): void => {
      document.removeEventListener('keydown', onKey);
      scrim.remove();
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') close();
    };
    document.addEventListener('keydown', onKey);
    scrim.addEventListener('click', (ev) => {
      if (ev.target === scrim) close();
    });
    closeBtn.addEventListener('click', close);

    void (async () => {
      interface ProjectEntry {
        path: string;
        name: string;
        mtimeMs: number;
      }
      try {
        const res = await fetch('/api/projects');
        const body = (await res.json()) as { ok: boolean; error?: string; current: string | null; projects: ProjectEntry[] };
        if (!res.ok || !body.ok) throw new Error(body.error ?? res.statusText);
        list.replaceChildren();
        if (body.projects.length === 0) {
          list.textContent = 'no .flamingo files found';
          return;
        }
        for (const p of body.projects) {
          const isCurrent = p.path === body.current;
          const row = document.createElement('button');
          row.type = 'button';
          row.className = 'project-row' + (isCurrent ? ' current' : '');
          const nm = document.createElement('span');
          nm.className = 'project-row-name';
          nm.textContent = isCurrent ? `${p.name} · current` : p.name;
          const pth = document.createElement('span');
          pth.className = 'project-row-path';
          pth.textContent = p.path;
          pth.title = p.path;
          row.append(nm, pth);
          if (!isCurrent) {
            row.addEventListener('click', () => {
              void (async () => {
                row.disabled = true;
                try {
                  const r = await fetch('/api/open', {
                    method: 'POST',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify({ path: p.path }),
                  });
                  const b = await r.json();
                  if (!r.ok || !b.ok) throw new Error(b.error ?? r.statusText);
                  close();
                  actions.boardOpened();
                } catch (err) {
                  row.disabled = false;
                  nm.textContent = `${p.name} — failed: ${err instanceof Error ? err.message : String(err)}`;
                  nm.classList.add('err');
                }
              })();
            });
          }
          list.appendChild(row);
        }
      } catch (err) {
        list.textContent = `failed to list projects: ${err instanceof Error ? err.message : String(err)}`;
      }
    })();
  }

  function wireToolbarControls(): void {
    els.snapToggle.checked = store.get().snapEnabled;
    els.snapToggle.addEventListener('change', () => {
      store.set({ snapEnabled: els.snapToggle.checked });
    });
    els.undoBtn.addEventListener('click', () => {
      void fetch('/api/undo', { method: 'POST' });
    });
    els.redoBtn.addEventListener('click', () => {
      void fetch('/api/redo', { method: 'POST' });
    });
  }

  // ---------------------------------------------------------------------------
  // Lock & Route: an in-page confirm (no window.confirm) that POSTs /api/route,
  // shows a routing-in-progress state, then reports routed/unrouted counts. The
  // routed board streams back over the existing /ws channel automatically.
  // ---------------------------------------------------------------------------

  function wireRouteControls(): void {
    let routing = false;
    const btn = els.routeBtn;
    const status = els.routeStatus;

    function idle(): void {
      status.replaceChildren();
      btn.disabled = false;
      btn.textContent = 'Lock & Route';
    }

    function setResult(text: string, kind: 'ok' | 'err'): void {
      status.replaceChildren();
      const el = document.createElement('div');
      el.className = `route-result ${kind}`;
      el.textContent = text;
      status.appendChild(el);
    }

    /** Button label from a live 'running' status, e.g. "Routing… retry · pass 3 · 12 unrouted". */
    function liveLabel(s: RouteStatus): string {
      const bits: string[] = [];
      if (s.stage === 'retry') bits.push('retry');
      if (s.pass !== undefined) bits.push(`pass ${s.pass}`);
      if (s.unrouted !== undefined) bits.push(`${s.unrouted} unrouted`);
      return bits.length > 0 ? `Routing… ${bits.join(' · ')}` : 'Routing…';
    }

    // Drive the button from broadcast route status so it reflects any route in
    // progress -- including one started elsewhere (the MCP autoroute tool), not
    // just this client's button. A local doRoute() owns the finish for its own
    // request (numeric summary + reset in finally), so terminal states are
    // ignored here while `routing` is true.
    routeStatusHandler = (s: RouteStatus | null): void => {
      if (!s) return;
      if (s.state === 'running') {
        btn.disabled = true;
        btn.textContent = liveLabel(s);
        return;
      }
      if (routing) return;
      btn.disabled = false;
      btn.textContent = 'Lock & Route';
      if (s.message) setResult(s.message, s.state === 'failed' ? 'err' : 'ok');
    };

    async function doRoute(): Promise<void> {
      if (routing) return;
      routing = true;
      btn.disabled = true;
      status.replaceChildren();
      const busy = document.createElement('div');
      busy.className = 'route-busy';
      busy.textContent = 'Routing… this can take a minute.';
      status.appendChild(busy);
      try {
        const res = await fetch('/api/route', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
        });
        const body = await res.json();
        if (res.ok && body.ok) {
          const summary = body.fullyRouted
            ? `Routed ${body.routedCount} net(s): ${body.tracksAdded} tracks, ${body.viasAdded} vias. All nets routed.`
            : `Routed ${body.tracksAdded} tracks, ${body.viasAdded} vias — ${body.remaining.length} net(s) still unrouted.`;
          setResult(summary, 'ok');
        } else {
          setResult(`Route failed: ${body.error ?? res.statusText}`, 'err');
        }
      } catch (err) {
        setResult(`Route failed: ${err instanceof Error ? err.message : String(err)}`, 'err');
      } finally {
        routing = false;
        btn.disabled = false;
        btn.textContent = 'Lock & Route';
      }
    }

    function showConfirm(): void {
      status.replaceChildren();
      const msg = document.createElement('div');
      msg.className = 'route-confirm-msg';
      msg.textContent = 'Lock placement and run the autorouter?';
      const row = document.createElement('div');
      row.className = 'route-confirm-row';
      const go = document.createElement('button');
      go.type = 'button';
      go.className = 'route-confirm-go';
      go.textContent = 'Route';
      go.addEventListener('click', () => {
        void doRoute();
      });
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'route-confirm-cancel';
      cancel.textContent = 'Cancel';
      cancel.addEventListener('click', idle);
      row.append(go, cancel);
      status.append(msg, row);
    }

    btn.addEventListener('click', () => {
      if (routing) return;
      showConfirm();
    });
  }

  // ---------------------------------------------------------------------------
  // Rip up all: a destructive one-click-arm/second-click-confirm. First click
  // arms the button (label + danger styling), a second click within 3s sends an
  // `unroute` op with no net — the engine clears every track and via, and the
  // updated board streams back over /ws. Undoable like any other op.
  // ---------------------------------------------------------------------------

  function wireRipAllControls(): void {
    const btn = els.ripAllBtn;
    let armed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    function reset(): void {
      armed = false;
      btn.classList.remove('confirm');
      btn.textContent = 'Rip up all';
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    btn.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        btn.classList.add('confirm');
        btn.textContent = 'Really rip up all?';
        timer = setTimeout(reset, 3000);
        return;
      }
      reset();
      actions.sendOp({ op: 'unroute', includeLocked: true });
    });
  }

  // ---------------------------------------------------------------------------
  // Export fab: GET /api/export.fab, download the zip on success. DRC gates the
  // export server-side (400 with a violations list); we show the count + first
  // few messages in-page (no browser dialogs) and arm a two-step "Export
  // anyway" that retries with ?waive=1 — same confirm shape as Rip up all.
  // ---------------------------------------------------------------------------

  function wireExportFabControls(): void {
    const btn = els.exportFabBtn;
    const status = els.exportFabStatus;
    let busy = false;
    let armed = false; // armed = the last attempt was DRC-gated; next click waives.
    let timer: ReturnType<typeof setTimeout> | undefined;

    function disarm(): void {
      armed = false;
      btn.classList.remove('confirm');
      btn.textContent = 'Export fab';
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
    }

    function setStatus(text: string, kind: 'ok' | 'err' | 'busy'): void {
      status.replaceChildren();
      const el = document.createElement('div');
      el.className = kind === 'busy' ? 'route-busy' : `route-result ${kind}`;
      el.textContent = text;
      status.appendChild(el);
    }

    async function download(res: Response): Promise<void> {
      downloadBlob(await res.blob(), res.headers.get('content-disposition') ?? '', 'flamingo-fab.zip');
    }

    async function run(waive: boolean): Promise<void> {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      setStatus('Exporting…', 'busy');
      try {
        const res = await fetch(`/api/export.fab${waive ? '?waive=1' : ''}`);
        if (res.ok) {
          await download(res);
          setStatus(waive ? 'Exported (DRC waived).' : 'Exported gerbers.zip + BOM + CPL.', 'ok');
          disarm();
        } else if (res.status === 400) {
          const body = (await res.json()) as { violations?: Array<{ message?: string } | string> };
          const v = body.violations ?? [];
          const first = v
            .slice(0, 3)
            .map((x) => (typeof x === 'string' ? x : (x.message ?? JSON.stringify(x))))
            .join(' · ');
          setStatus(`DRC blocks export: ${v.length} violation(s). ${first}`, 'err');
          armed = true;
          btn.classList.add('confirm');
          btn.textContent = 'Export anyway';
          if (timer !== undefined) clearTimeout(timer);
          timer = setTimeout(disarm, 6000);
        } else {
          const body = await res.json().catch(() => ({}) as { error?: string });
          setStatus(`Export failed: ${body.error ?? res.statusText}`, 'err');
          disarm();
        }
      } catch (err) {
        setStatus(`Export failed: ${err instanceof Error ? err.message : String(err)}`, 'err');
        disarm();
      } finally {
        busy = false;
        btn.disabled = false;
      }
    }

    btn.addEventListener('click', () => {
      if (busy) return;
      void run(armed);
    });
  }

  function onStateChange(state: AppState): void {
    const boardChanged = state.board !== lastBoard;
    if (boardChanged) {
      lastBoard = state.board;
      if (!renamingName) els.projectName.textContent = state.board ? state.board.name : '';
      buildLayerList(state);
      buildNetList(state);
      buildBoardInfo(state);
      buildBom(state);
      syncToolOptionDefaults(state);
    }
    if (state.activeTool !== lastToolOptionsTool || boardChanged) {
      lastToolOptionsTool = state.activeTool;
      buildToolOptions(state);
    }
    if (state.selection !== lastSelection || state.board !== lastPropsBoard || state.silkSelection !== lastSilkSelection) {
      lastSelection = state.selection;
      lastPropsBoard = state.board;
      lastSilkSelection = state.silkSelection;
      buildProps(state);
    }
    if (state.layerVisibility !== lastLayerVis || state.hiddenCopper !== lastHiddenCopper) {
      lastLayerVis = state.layerVisibility;
      lastHiddenCopper = state.hiddenCopper;
      syncLayerControls(state);
    }
    if (state.routeStatus !== lastRouteStatus) {
      lastRouteStatus = state.routeStatus;
      routeStatusHandler?.(state.routeStatus);
    }
    updateSelection(state);
    updateStatusBar(state);
    updateToolButtons(state);
    updateMeasureReadout(state);
  }

  buildToolButtons();
  wireToolbarControls();
  wireProjectControls();
  wireProjectRename();
  // ---------------------------------------------------------------------------
  // DRC panel: GET /api/drc (server runs the check on the *filled* board, same
  // as the export gate), list the violations, and push their locations into
  // store.drcMarkers so the canvas draws red rings. Clicking a row centers the
  // view on that violation. Markers/list persist until the next run.
  // ---------------------------------------------------------------------------

  function wireDrcControls(): void {
    const btn = els.drcBtn;
    let busy = false;

    function setStatus(text: string, kind: 'ok' | 'err' | 'busy'): void {
      els.drcStatus.replaceChildren();
      const el = document.createElement('div');
      el.className = kind === 'busy' ? 'route-busy' : `route-result ${kind}`;
      el.textContent = text;
      els.drcStatus.appendChild(el);
    }

    function showViolations(violations: DrcViolation[]): void {
      els.drcList.replaceChildren();
      for (const v of violations) {
        const row = document.createElement('div');
        row.className = 'drc-list-item';
        row.textContent = `${v.rule}: ${v.message}`;
        row.title = `${v.message}\n@ (${v.at.x.toFixed(2)}, ${v.at.y.toFixed(2)}) — ${v.items.join(', ')}`;
        row.addEventListener('click', () => actions.focusPoint(v.at));
        els.drcList.appendChild(row);
      }
      store.set({ drcMarkers: violations.map((v) => v.at) });
    }

    btn.addEventListener('click', () => {
      if (busy) return;
      busy = true;
      btn.disabled = true;
      setStatus('Checking…', 'busy');
      void (async () => {
        try {
          const res = await fetch('/api/drc');
          const body = (await res.json()) as { ok: boolean; violations?: DrcViolation[]; error?: string };
          if (!res.ok || !body.ok) throw new Error(body.error ?? res.statusText);
          const violations = body.violations ?? [];
          showViolations(violations);
          setStatus(violations.length === 0 ? 'No violations.' : `${violations.length} violation(s).`, violations.length === 0 ? 'ok' : 'err');
        } catch (err) {
          setStatus(`DRC failed: ${err instanceof Error ? err.message : String(err)}`, 'err');
        } finally {
          busy = false;
          btn.disabled = false;
        }
      })();
    });
  }

  wireSearch();
  wireRouteControls();
  wireDrcControls();
  wireRipAllControls();
  wireExportFabControls();
  store.subscribe(onStateChange);
  onStateChange(store.get());

  return { navigateList, soloLayerAt };
}
