import type {
  Board,
  ComponentInst,
  Footprint,
  Keepout,
  MountingHole,
  NetClass,
  Point,
  PathSeg,
  SilkText,
  Dimension,
  SilkLine,
  SilkGroup,
  Track,
  Via,
  Zone,
} from './types.js';
import { boardThickness, copperLayersOf, isCopper, MASKS } from './layers.js';
import { countersinkError } from './geometry.js';
import { widenTracks } from './widen.js';
import { localizeSilkContents, silkGroupWorldContents, type WorldSilkContents } from './silkgroup.js';
import { idSource } from './ids.js';
import { pointInRegion, trackInRegion } from './region.js';
import type { Region } from './region.js';

/**
 * Discriminated union of all board-mutating operations.
 * Later tasks (server, MCP, UI) construct these objects by name — the shape
 * is binding.
 */
export type Op =
  | {
      op: 'placeComponent';
      refdes: string;
      lcsc: string;
      footprint: Footprint;
      at: Point;
      rotation: number;
      side: 'top' | 'bottom';
      fields: ComponentInst['fields'];
    }
  | { op: 'moveComponent'; refdes: string; at?: Point; rotation?: number; side?: 'top' | 'bottom' }
  | { op: 'moveComponents'; moves: Array<{ refdes: string; at: Point }> }
  | { op: 'setComponentFields'; refdes: string; fields: Partial<ComponentInst['fields']> }
  /** Set (or, with `label` omitted, clear) the refdes silk label override. */
  | { op: 'setComponentLabel'; refdes: string; label?: ComponentInst['label'] }
  /** Hide / show the component's footprint silk items. */
  | { op: 'setComponentSilk'; refdes: string; hidden: boolean }
  | { op: 'setComponentModel'; refdes: string; model?: ComponentInst['model'] }
  /** Set the degrees added to the part's CPL rotation; 0 or omitted clears it. Never moves the part. */
  | { op: 'setCplRotationOffset'; refdes: string; offset?: number }
  /** Stencil paste override for every pad numbered `pad`; `paste` omitted restores the default. */
  | { op: 'setPadPaste'; refdes: string; pad: string; paste?: boolean }
  | { op: 'editHole'; id: string; hole: Partial<Omit<MountingHole, 'id'>> }
  | { op: 'editKeepout'; id: string; keepout: Partial<Omit<Keepout, 'id'>> }
  | { op: 'editZone'; id: string; zone: Partial<Omit<Zone, 'id' | 'fill'>> }
  | { op: 'removeComponent'; refdes: string }
  | { op: 'setOutline'; outline: PathSeg[] }
  | { op: 'addKeepout'; keepout: Omit<Keepout, 'id'> }
  | { op: 'addZone'; zone: Omit<Zone, 'id' | 'fill'> }
  | { op: 'addHole'; hole: Omit<MountingHole, 'id'> }
  | { op: 'addSilkText'; text: Omit<SilkText, 'id'> }
  | { op: 'editSilkText'; id: string; text: Partial<Omit<SilkText, 'id'>> }
  | { op: 'addSilkLine'; line: Omit<SilkLine, 'id'> }
  /** Add an editable silk graphic (artwork in its local frame + transform). */
  | { op: 'addSilkGroup'; group: Omit<SilkGroup, 'id'> }
  /** Patch a silk group: transform, name, layer, or its contents (e.g. `texts` to change a label). */
  | { op: 'editSilkGroup'; id: string; group: Partial<Omit<SilkGroup, 'id'>> }
  /** Combine loose silk text/lines and/or existing groups (same layer) into one new group. */
  | { op: 'groupSilk'; ids: string[]; name?: string }
  /** Explode a group: lines and texts become loose items; each filled shape becomes its own group. */
  | { op: 'ungroupSilk'; id: string }
  | { op: 'addDimension'; dimension: Omit<Dimension, 'id'> }
  | { op: 'removeItem'; id: string }
  | { op: 'connectPins'; net: string; pins: string[] }
  | { op: 'disconnectPins'; pins: string[] }
  | { op: 'renameNet'; from: string; to: string }
  | { op: 'createNetClass'; netClass: NetClass }
  | { op: 'assignNetClass'; net: string; class: string }
  | { op: 'addTrack'; track: Omit<Track, 'id'> }
  | { op: 'addVia'; via: Omit<Via, 'id'> }
  | { op: 'addTracks'; tracks: Omit<Track, 'id'>[]; vias: Omit<Via, 'id'>[] }
  | { op: 'reshapeTracks'; remove: string[]; add: Omit<Track, 'id'>[] }
  | { op: 'transaction'; ops: Op[] }
  /**
   * Remove routed copper (one net, or the whole board). Locked tracks and vias
   * stay unless `includeLocked` is true. With `region`, only tracks that
   * pass through the rectangle and vias centred in it go.
   */
  | { op: 'unroute'; net?: string; includeLocked?: boolean; region?: Region }
  /**
   * Lock or unlock tracks and vias: the listed item ids, every item of the
   * listed nets, or (neither given) every track and via on the board.
   */
  | { op: 'setLocked'; locked: boolean; ids?: string[]; nets?: string[] }
  | { op: 'widenTracks'; nets?: string[] }
  | { op: 'setBoardMeta'; name?: string; copperLayers?: 2 | 4 | 6; thickness?: number; mask?: Board['mask'] };

export interface OpResult {
  ok: true;
  board: Board;
  createdIds: string[];
}

export interface OpError {
  ok: false;
  error: string;
}

const RULES_MAP: Record<2 | 4 | 6, 'jlcpcb-2l' | 'jlcpcb-4l' | 'jlcpcb-6l'> = {
  2: 'jlcpcb-2l',
  4: 'jlcpcb-4l',
  6: 'jlcpcb-6l',
};

function ok(board: Board, createdIds: string[]): OpResult {
  return { ok: true, board, createdIds };
}

function err(error: string): OpError {
  return { ok: false, error };
}

/** Validation message for a silk group, or null when it is well-formed. */
function validateSilkGroup(g: Omit<SilkGroup, 'id'>): string | null {
  if (g.layer !== 'F.Silk' && g.layer !== 'B.Silk') return `silk group layer must be F.Silk or B.Silk`;
  if (!(g.scale > 0) || !Number.isFinite(g.scale)) return 'silk group scale must be > 0';
  if (!Number.isFinite(g.rotation) || !Number.isFinite(g.at?.x) || !Number.isFinite(g.at?.y)) {
    return 'silk group position and rotation must be finite numbers';
  }
  if (!Array.isArray(g.fills) || !Array.isArray(g.lines) || !Array.isArray(g.texts)) {
    return 'silk group needs fills, lines and texts arrays';
  }
  if (g.fills.length + g.lines.length + g.texts.length === 0) return 'silk group is empty';
  for (const t of g.texts) {
    if (typeof t.text !== 'string' || t.text.trim() === '') return 'silk group text cannot be empty';
    if (!(t.height > 0)) return 'silk group text height must be > 0';
  }
  for (const l of g.lines) if (!(l.width > 0)) return 'silk group line width must be > 0';
  return null;
}

const PIN_RE = /^([^.]+)\.([^.]+)$/;

function parsePin(pin: string): { refdes: string; pad: string } | null {
  const m = PIN_RE.exec(pin);
  if (!m) return null;
  return { refdes: m[1], pad: m[2] };
}

/**
 * Validate that a pin ref ("REFDES.PADNUMBER") is well-formed and refers to
 * an existing refdes + pad number on that component's footprint.
 */
function validatePinRef(board: Board, pin: string): OpError | null {
  const parsed = parsePin(pin);
  if (!parsed) {
    return err(`Invalid pin format "${pin}" (expected REFDES.PADNUMBER)`);
  }
  const comp = board.components.find((c) => c.refdes === parsed.refdes);
  if (!comp) {
    return err(`Unknown refdes "${parsed.refdes}" (in pin "${pin}")`);
  }
  const pad = comp.footprint.pads.find((p) => p.number === parsed.pad);
  if (!pad) {
    return err(`Pad "${parsed.pad}" not found on footprint of "${parsed.refdes}" (pin "${pin}")`);
  }
  return null;
}

/**
 * Apply a single Op to a Board, returning a new Board (structuredClone) or an
 * error. Never mutates the input board. Never throws for validation failures
 * — throwing is reserved for programmer errors.
 */
export function applyOp(b: Board, op: Op): OpResult | OpError {
  const board = structuredClone(b);
  op = structuredClone(op);
  const createdIds: string[] = [];
  const newId = idSource(board);

  switch (op.op) {
    case 'placeComponent': {
      if (board.components.some((c) => c.refdes === op.refdes)) {
        return err(`Component with refdes "${op.refdes}" already exists`);
      }
      const comp: ComponentInst = {
        refdes: op.refdes,
        lcsc: op.lcsc,
        footprint: op.footprint,
        at: op.at,
        rotation: op.rotation,
        side: op.side,
        fields: op.fields,
      };
      board.components.push(comp);
      return ok(board, createdIds);
    }

    case 'moveComponent': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      if (op.at !== undefined) comp.at = op.at;
      if (op.rotation !== undefined) comp.rotation = op.rotation;
      if (op.side !== undefined) comp.side = op.side;
      return ok(board, createdIds);
    }

    case 'moveComponents': {
      // Group move as ONE op so a single undo restores every position.
      // Validate all refs before touching anything.
      for (const move of op.moves) {
        if (!board.components.some((c) => c.refdes === move.refdes)) {
          return err(`Unknown refdes "${move.refdes}"`);
        }
      }
      for (const move of op.moves) {
        const comp = board.components.find((c) => c.refdes === move.refdes)!;
        comp.at = move.at;
      }
      return ok(board, createdIds);
    }

    case 'setComponentFields': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      comp.fields = { ...comp.fields, ...op.fields };
      return ok(board, createdIds);
    }

    case 'setComponentLabel': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      if (op.label === undefined) delete comp.label;
      else comp.label = op.label;
      return ok(board, createdIds);
    }

    case 'setComponentModel': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      const m = op.model;
      if (m === undefined) {
        delete comp.model;
        return ok(board, createdIds);
      }
      // The server reads this path off disk: only an .obj at or under the board's own folder.
      if (typeof m.file !== 'string' || !/\.obj$/i.test(m.file) || /^([/\\]|[A-Za-z]:)/.test(m.file) || m.file.split(/[/\\]/).includes('..'))
        return err(`A component model is an .obj file beside the board file (a relative path, no ".."), got "${m.file}"`);
      const nums = [m.originMm?.x, m.originMm?.y, m.zMm, m.rotationDeg?.x, m.rotationDeg?.y, m.rotationDeg?.z];
      if (nums.some((n) => n !== undefined && !Number.isFinite(n))) return err('A component model is placed with finite numbers');
      comp.model = m;
      return ok(board, createdIds);
    }

    case 'setComponentSilk': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      if (op.hidden) comp.silk = { hidden: true };
      else delete comp.silk;
      return ok(board, createdIds);
    }

    case 'setCplRotationOffset': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      const offset = op.offset ?? 0;
      if (!Number.isFinite(offset)) return err('offset must be a finite number of degrees');
      const norm = ((offset % 360) + 360) % 360;
      if (norm === 0) delete comp.cplRotationOffset;
      else comp.cplRotationOffset = norm;
      return ok(board, createdIds);
    }

    case 'setPadPaste': {
      const comp = board.components.find((c) => c.refdes === op.refdes);
      if (!comp) return err(`Unknown refdes "${op.refdes}"`);
      const pads = comp.footprint.pads.filter((p) => p.number === op.pad);
      if (pads.length === 0) return err(`${op.refdes} has no pad "${op.pad}"`);
      for (const pad of pads) {
        if (op.paste === undefined) delete pad.paste;
        else pad.paste = op.paste;
      }
      return ok(board, createdIds);
    }

    case 'editHole': {
      const hole = board.holes.find((h) => h.id === op.id);
      if (!hole) return err(`No hole with id "${op.id}"`);
      const patch = op.hole;
      if (patch.drill !== undefined && !(patch.drill > 0)) return err('drill must be > 0');
      Object.assign(hole, patch);
      // A slotLength at or below the drill means "plain round hole".
      if (hole.slotLength !== undefined && hole.slotLength <= hole.drill) {
        delete hole.slotLength;
        delete hole.rotation;
      }
      // A countersink diameter of 0 (or less) means "no countersink".
      if (hole.countersink && !(hole.countersink.diameter > 0)) delete hole.countersink;
      const bad = countersinkError(hole, boardThickness(board));
      if (bad) return err(bad);
      return ok(board, createdIds);
    }

    case 'editKeepout': {
      const keepout = board.keepouts.find((k) => k.id === op.id);
      if (!keepout) return err(`No keepout with id "${op.id}"`);
      if (op.keepout.polygon !== undefined && op.keepout.polygon.length < 3) {
        return err('keepout polygon needs at least 3 points');
      }
      Object.assign(keepout, op.keepout);
      return ok(board, createdIds);
    }

    case 'editZone': {
      const zone = board.zones.find((z) => z.id === op.id);
      if (!zone) return err(`No zone with id "${op.id}"`);
      if (op.zone.polygon !== undefined && op.zone.polygon.length < 3) {
        return err('zone polygon needs at least 3 points');
      }
      Object.assign(zone, op.zone);
      // Geometry or rule changes invalidate any cached fill.
      delete zone.fill;
      return ok(board, createdIds);
    }

    case 'editSilkText': {
      const silk = board.silk.find((s) => s.id === op.id);
      if (!silk) return err(`No silk text with id "${op.id}"`);
      if (op.text.text !== undefined && op.text.text.trim() === '') {
        return err('silk text cannot be empty');
      }
      if (op.text.height !== undefined && !(op.text.height > 0)) {
        return err('silk text height must be > 0');
      }
      Object.assign(silk, op.text);
      return ok(board, createdIds);
    }

    case 'removeComponent': {
      const idx = board.components.findIndex((c) => c.refdes === op.refdes);
      if (idx === -1) return err(`Unknown refdes "${op.refdes}"`);
      board.components.splice(idx, 1);
      const prefix = `${op.refdes}.`;
      for (const net of board.nets) {
        net.pins = net.pins.filter((p) => !p.startsWith(prefix));
      }
      return ok(board, createdIds);
    }

    case 'setOutline': {
      board.outline = op.outline;
      return ok(board, createdIds);
    }

    case 'addKeepout': {
      const id = newId('keepout', op.keepout);
      const keepout: Keepout = { id, ...op.keepout };
      board.keepouts.push(keepout);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addZone': {
      // A pour on a missing net, or on a layer the board doesn't fab (F.Silk,
      // In1.Cu on a 2-layer board), would be silently dropped from the Gerbers.
      if (!board.nets.some((n) => n.name === op.zone.net)) {
        return err(`Unknown net "${op.zone.net}"`);
      }
      if (!copperLayersOf(board).includes(op.zone.layer)) {
        return err(`Layer "${op.zone.layer}" is not valid for a ${board.copperLayers}-layer board`);
      }
      const id = newId('zone', op.zone);
      const zone: Zone = { id, ...op.zone };
      board.zones.push(zone);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addHole': {
      const id = newId('hole', op.hole);
      const hole: MountingHole = { id, ...op.hole };
      const bad = countersinkError(hole, boardThickness(board));
      if (bad) return err(bad);
      board.holes.push(hole);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addSilkText': {
      const id = newId('text', op.text);
      const text: SilkText = { id, ...op.text };
      board.silk.push(text);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addSilkLine': {
      const id = newId('line', op.line);
      const line: SilkLine = { id, ...op.line };
      board.silkLines.push(line);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addSilkGroup': {
      const bad = validateSilkGroup(op.group);
      if (bad) return err(bad);
      const id = newId('silkgroup', op.group);
      (board.silkGroups ??= []).push({ id, ...op.group });
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'editSilkGroup': {
      const g = (board.silkGroups ?? []).find((x) => x.id === op.id);
      if (!g) return err(`No silk group with id "${op.id}"`);
      const next = { ...g, ...op.group, id: g.id };
      const bad = validateSilkGroup(next);
      if (bad) return err(bad);
      Object.assign(g, next);
      return ok(board, createdIds);
    }

    case 'groupSilk': {
      const ids = [...new Set(op.ids)];
      if (ids.length === 0) return err('groupSilk needs at least one id');
      const contents: WorldSilkContents = { fills: [], lines: [], texts: [] };
      let layer: SilkGroup['layer'] | undefined;
      const take = (l: SilkGroup['layer'], id: string): string | null => {
        if (layer && layer !== l) return `Cannot group items on different layers (${layer} and ${l}, item "${id}")`;
        layer = l;
        return null;
      };
      const groups = board.silkGroups ?? [];
      for (const id of ids) {
        const text = board.silk.find((x) => x.id === id);
        const line = board.silkLines.find((x) => x.id === id);
        const group = groups.find((x) => x.id === id);
        const item = text ?? line ?? group;
        if (!item) return err(`No silk text, silk line or silk group with id "${id}"`);
        const bad = take(item.layer, id);
        if (bad) return err(bad);
        if (text) contents.texts.push({ at: text.at, text: text.text, height: text.height, rotation: text.rotation });
        if (line) contents.lines.push({ start: line.start, end: line.end, width: line.width });
        if (group) {
          const w = silkGroupWorldContents(group);
          contents.fills.push(...w.fills);
          contents.lines.push(...w.lines);
          contents.texts.push(...w.texts);
        }
      }
      const idSet = new Set(ids);
      board.silk = board.silk.filter((x) => !idSet.has(x.id));
      board.silkLines = board.silkLines.filter((x) => !idSet.has(x.id));
      const kept = groups.filter((x) => !idSet.has(x.id));
      const local = localizeSilkContents(contents);
      const id = newId('silkgroup', local);
      const name = op.name?.trim() || `Group ${kept.length + 1}`;
      kept.push({ id, name, layer: layer!, rotation: 0, scale: 1, ...local });
      board.silkGroups = kept;
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'ungroupSilk': {
      const groups = board.silkGroups ?? [];
      const idx = groups.findIndex((x) => x.id === op.id);
      if (idx === -1) return err(`No silk group with id "${op.id}"`);
      const g = groups[idx]!;
      const w = silkGroupWorldContents(g);
      groups.splice(idx, 1);
      for (const l of w.lines) {
        const id = newId('silkline', l);
        board.silkLines.push({ id, layer: g.layer, ...l });
        createdIds.push(id);
      }
      for (const t of w.texts) {
        const id = newId('silk', t);
        board.silk.push({ id, layer: g.layer, ...t });
        createdIds.push(id);
      }
      w.fills.forEach((rings, i) => {
        const id = newId('silkgroup', rings);
        const local = localizeSilkContents({ fills: [rings], lines: [], texts: [] });
        groups.push({ id, name: `${g.name} ${i + 1}`, layer: g.layer, rotation: 0, scale: 1, ...local });
        createdIds.push(id);
      });
      board.silkGroups = groups;
      return ok(board, createdIds);
    }

    case 'addDimension': {
      const id = newId('dimension', op.dimension);
      const dimension: Dimension = { id, ...op.dimension };
      board.dimensions.push(dimension);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'removeItem': {
      const collections: Array<{ id: string }[]> = [
        board.keepouts,
        board.zones,
        board.holes,
        board.silk,
        board.silkLines,
        board.silkGroups ?? [],
        board.tracks,
        board.vias,
        board.dimensions,
      ];
      for (const arr of collections) {
        const idx = arr.findIndex((item) => item.id === op.id);
        if (idx !== -1) {
          arr.splice(idx, 1);
          return ok(board, createdIds);
        }
      }
      return err(
        `No item with id "${op.id}" found in keepouts/zones/holes/silk/silkLines/silkGroups/tracks/vias/dimensions`,
      );
    }

    case 'connectPins': {
      for (const pin of op.pins) {
        const validationError = validatePinRef(board, pin);
        if (validationError) return validationError;
      }
      for (const pin of op.pins) {
        const conflicting = board.nets.find(
          (n) => n.name !== op.net && n.pins.includes(pin),
        );
        if (conflicting) {
          return err(`Pin "${pin}" already belongs to net "${conflicting.name}"`);
        }
      }
      let net = board.nets.find((n) => n.name === op.net);
      if (!net) {
        net = { name: op.net, class: 'default', pins: [] };
        board.nets.push(net);
      }
      for (const pin of op.pins) {
        if (!net.pins.includes(pin)) net.pins.push(pin);
      }
      return ok(board, createdIds);
    }

    case 'disconnectPins': {
      for (const pin of op.pins) {
        const inAnyNet = board.nets.some((n) => n.pins.includes(pin));
        if (!inAnyNet) return err(`Unknown pin "${pin}" (not connected to any net)`);
      }
      for (const net of board.nets) {
        net.pins = net.pins.filter((p) => !op.pins.includes(p));
      }
      return ok(board, createdIds);
    }

    case 'renameNet': {
      const net = board.nets.find((n) => n.name === op.from);
      if (!net) return err(`Unknown net "${op.from}"`);
      if (board.nets.some((n) => n.name === op.to)) {
        return err(`Net "${op.to}" already exists`);
      }
      net.name = op.to;
      for (const t of board.tracks) if (t.net === op.from) t.net = op.to;
      for (const v of board.vias) if (v.net === op.from) v.net = op.to;
      for (const z of board.zones) if (z.net === op.from) z.net = op.to;
      return ok(board, createdIds);
    }

    case 'createNetClass': {
      if (board.netClasses.some((c) => c.name === op.netClass.name)) {
        return err(`Net class "${op.netClass.name}" already exists`);
      }
      board.netClasses.push(op.netClass);
      return ok(board, createdIds);
    }

    case 'assignNetClass': {
      const net = board.nets.find((n) => n.name === op.net);
      if (!net) return err(`Unknown net "${op.net}"`);
      const cls = board.netClasses.find((c) => c.name === op.class);
      if (!cls) return err(`Unknown net class "${op.class}"`);
      net.class = op.class;
      return ok(board, createdIds);
    }

    case 'addTrack': {
      if (!board.nets.some((n) => n.name === op.track.net)) {
        return err(`Unknown net "${op.track.net}"`);
      }
      const validLayers = copperLayersOf(board);
      if (!validLayers.includes(op.track.layer)) {
        return err(
          `Layer "${op.track.layer}" is not valid for a ${board.copperLayers}-layer board`,
        );
      }
      const id = newId('track', op.track);
      // A track added on its own is drawn on purpose: locked unless the caller says otherwise.
      const track: Track = { id, ...op.track };
      if (op.track.locked === false) delete track.locked;
      else track.locked = true;
      board.tracks.push(track);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addVia': {
      if (!board.nets.some((n) => n.name === op.via.net)) {
        return err(`Unknown net "${op.via.net}"`);
      }
      const id = newId('via', op.via);
      const via: Via = { id, ...op.via };
      if (op.via.locked === false) delete via.locked;
      else via.locked = true;
      board.vias.push(via);
      createdIds.push(id);
      return ok(board, createdIds);
    }

    case 'addTracks': {
      const validLayers = copperLayersOf(board);
      for (const t of op.tracks) {
        if (!board.nets.some((n) => n.name === t.net)) {
          return err(`Unknown net "${t.net}"`);
        }
        if (!validLayers.includes(t.layer)) {
          return err(
            `Layer "${t.layer}" is not valid for a ${board.copperLayers}-layer board`,
          );
        }
      }
      for (const v of op.vias) {
        if (!board.nets.some((n) => n.name === v.net)) {
          return err(`Unknown net "${v.net}"`);
        }
      }
      // Bulk adds are router output unless an item says it is locked.
      const trackIds = op.tracks.map((t) => {
        const id = newId('track', t);
        const track: Track = { id, ...t };
        if (track.locked !== true) delete track.locked;
        board.tracks.push(track);
        return track.id;
      });
      const viaIds = op.vias.map((v) => {
        const id = newId('via', v);
        const via: Via = { id, ...v };
        if (via.locked !== true) delete via.locked;
        board.vias.push(via);
        return via.id;
      });
      createdIds.push(...trackIds, ...viaIds);
      return ok(board, createdIds);
    }

    case 'reshapeTracks': {
      const validLayers = copperLayersOf(board);
      for (const t of op.add) {
        if (!board.nets.some((n) => n.name === t.net)) {
          return err(`Unknown net "${t.net}"`);
        }
        if (!validLayers.includes(t.layer)) {
          return err(`Layer "${t.layer}" is not valid for a ${board.copperLayers}-layer board`);
        }
      }
      const removeSet = new Set(op.remove);
      board.tracks = board.tracks.filter((t) => !removeSet.has(t.id));
      for (const t of op.add) {
        const id = newId('track', t);
        board.tracks.push({ id, ...t });
        createdIds.push(id);
      }
      return ok(board, createdIds);
    }

    case 'transaction': {
      // Snapshot-based undo makes this atomic for free: applyOp is pure and the
      // document only commits on ok, so returning an error leaves the live doc
      // untouched. Thread each sub-op through applyOp; one document.apply() =>
      // one undo step for the whole transaction.
      let cur: Board = board;
      for (const sub of op.ops) {
        const r = applyOp(cur, sub);
        if (!r.ok) return r;
        cur = r.board;
        createdIds.push(...r.createdIds);
      }
      return ok(cur, createdIds);
    }

    case 'unroute': {
      const net = op.net;
      const keep = (it: { net: string; locked?: boolean }): boolean =>
        (net !== undefined && it.net !== net) || (it.locked === true && op.includeLocked !== true);
      const region = op.region;
      board.tracks = board.tracks.filter((t) => keep(t) || (region !== undefined && !trackInRegion(t, region)));
      board.vias = board.vias.filter((v) => keep(v) || (region !== undefined && !pointInRegion(v.at, region)));
      return ok(board, createdIds);
    }

    case 'setLocked': {
      const ids = op.ids ? new Set(op.ids) : null;
      const nets = op.nets ? new Set(op.nets) : null;
      for (const n of nets ?? []) {
        if (!board.nets.some((x) => x.name === n)) return err(`Unknown net "${n}"`);
      }
      const known = new Set([...board.tracks.map((t) => t.id), ...board.vias.map((v) => v.id)]);
      for (const id of ids ?? []) {
        if (!known.has(id)) return err(`No track or via with id "${id}"`);
      }
      const hit = (it: { id: string; net: string }): boolean =>
        (!ids && !nets) || (ids?.has(it.id) ?? false) || (nets?.has(it.net) ?? false);
      for (const it of [...board.tracks, ...board.vias]) {
        if (!hit(it)) continue;
        if (op.locked) it.locked = true;
        else delete it.locked;
      }
      return ok(board, createdIds);
    }

    case 'widenTracks': {
      const res = widenTracks(board, op.nets);
      createdIds.push(...res.createdIds);
      return ok(board, createdIds);
    }

    case 'setBoardMeta': {
      if (op.thickness !== undefined && !(Number.isFinite(op.thickness) && op.thickness > 0 && op.thickness <= 10)) {
        return err(`Board thickness must be over 0 and at most 10 mm, got ${op.thickness}`);
      }
      if (op.mask !== undefined && !Object.hasOwn(MASKS, op.mask)) {
        return err(`Solder mask must be one of ${Object.keys(MASKS).join(', ')}, got ${op.mask}`);
      }
      if (op.name !== undefined) board.name = op.name;
      if (op.thickness !== undefined) board.thickness = op.thickness;
      if (op.mask !== undefined) board.mask = op.mask;
      if (op.copperLayers !== undefined) {
        const newCopperLayers = op.copperLayers;
        const newValidLayers = copperLayersOf({
          ...board,
          copperLayers: newCopperLayers,
        } as Board);
        for (const t of board.tracks) {
          if (!newValidLayers.includes(t.layer)) {
            return err(
              `Track "${t.id}" uses layer "${t.layer}" which is invalid for a ${newCopperLayers}-layer board`,
            );
          }
        }
        for (const z of board.zones) {
          if (!newValidLayers.includes(z.layer)) {
            return err(
              `Zone "${z.id}" uses layer "${z.layer}" which is invalid for a ${newCopperLayers}-layer board`,
            );
          }
        }
        for (const k of board.keepouts) {
          if (k.layers === 'all') continue;
          for (const l of k.layers) {
            if (isCopper(l) && !newValidLayers.includes(l)) {
              return err(
                `Keepout "${k.id}" references layer "${l}" which is invalid for a ${newCopperLayers}-layer board`,
              );
            }
          }
        }
        // Vias are through-hole and are always valid regardless of stackup.
        board.copperLayers = newCopperLayers;
        board.rules = RULES_MAP[newCopperLayers];
      }
      return ok(board, createdIds);
    }

    default: {
      const _exhaustive: never = op;
      return err(`Unknown op: ${JSON.stringify(_exhaustive)}`);
    }
  }
}
