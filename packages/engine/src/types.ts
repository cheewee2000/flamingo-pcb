/**
 * Flamingo Engine - Board Model Types
 * Units: mm
 * Coordinate system: y-up
 * Angles: degrees, counter-clockwise (CCW)
 */

export type LayerId =
  | 'F.Cu'
  | 'In1.Cu'
  | 'In2.Cu'
  | 'In3.Cu'
  | 'In4.Cu'
  | 'B.Cu'
  | 'F.Silk'
  | 'B.Silk'
  | 'F.Mask'
  | 'B.Mask'
  | 'F.Paste'
  | 'B.Paste'
  | 'Edge';

export interface Point {
  x: number;
  y: number;
}

export type PathSeg =
  | { type: 'line'; start: Point; end: Point }
  | {
      type: 'arc';
      start: Point;
      end: Point;
      center: Point;
      cw: boolean;
    };

export interface Pad {
  number: string;
  shape: 'rect' | 'oval' | 'circle' | 'polygon';
  at: Point; // relative to footprint origin
  rotation: number; // deg CCW, relative to footprint
  size: { w: number; h: number };
  polygon?: Point[]; // when shape==='polygon', relative to `at`
  drill?: { diameter: number; slotLength?: number; plated: boolean };
  layer: 'top' | 'bottom' | 'through';
  /**
   * Stencil paste override. true on a through-hole pad = paste-in-hole (e.g. USB-C shell legs reflowed on the
   * SMT line); false on an SMD pad = no paste (bare test / pogo pad). Default: SMD pads get paste, through pads don't.
   */
  paste?: boolean;
}

export type SilkItem =
  | { kind: 'line'; start: Point; end: Point; width: number }
  | {
      kind: 'arc';
      start: Point;
      end: Point;
      center: Point;
      cw: boolean;
      width: number;
    }
  | { kind: 'circle'; center: Point; radius: number; width: number }
  | { kind: 'text'; at: Point; text: string; height: number; rotation: number };

/**
 * A bare hole belonging to a footprint: no copper, no net, no annulus. These
 * are the NPTH pockets a part's own locating posts / bosses / pegs drop into
 * (EasyEDA `HOLE` shapes). They are mechanically load-bearing — a part whose
 * posts have nowhere to go stands proud and its pads will not reflow — so they
 * must reach the drill file even though nothing electrical depends on them.
 *
 * Coordinates are footprint-local, like `Pad.at`; use `footprintHoles()` to get
 * them in world space with the component transform applied.
 */
export interface FootprintHole {
  at: Point; // relative to footprint origin
  drill: number;
  /** Slot length along the rotated long axis; see MountingHole.slotLength. */
  slotLength?: number;
  /** Slot long-axis orientation, deg CCW relative to the footprint. */
  rotation?: number;
}

export interface Footprint {
  name: string;
  lcsc: string;
  pads: Pad[];
  silk: SilkItem[];
  courtyard: Point[][];
  /** Non-plated mechanical holes (locating posts). Absent on older boards. */
  holes?: FootprintHole[];
}

export interface ComponentInst {
  refdes: string;
  lcsc: string;
  footprint: Footprint;
  at: Point;
  rotation: number;
  side: 'top' | 'bottom';
  fields: {
    value?: string;
    description?: string;
    /** Plain-English note on what this part is for on THIS board (e.g.
     * "Decouples the 3V3 rail at U2"), as opposed to `description`, which
     * is the LCSC catalog text for what the part is. Shown in the UI's
     * selection properties panel. */
    role?: string;
    mfr?: string;
    package?: string;
    basic?: boolean;
  };
  /**
   * Optional refdes silk label override. Absent = the board-aware automatic
   * placement in labels.ts. `offset` pins the label's centre at
   * `at + offset` (world-space mm, so the label rides along when the part
   * moves; it never rotates — labels stay upright). `hidden` drops the label
   * from the renderers, the Gerber legend, STEP and DRC's silk-over-pad
   * check (JLCPCB assembly reads the CPL, not the legend).
   */
  label?: { offset?: Point; hidden?: boolean };
  /**
   * Optional footprint-silk override. `hidden` drops the footprint's own
   * silk items (outline lines/arcs/text from the LCSC footprint) from the
   * renderers, the Gerber legend, STEP and DRC's silk-over-pad check — for
   * parts packed so tightly that their outline lands on a neighbour's pad.
   * The refdes label is separate (`label`).
   */
  silk?: { hidden?: boolean };
  /**
   * Degrees added to this part's CPL rotation. For parts whose JLC library
   * image is turned relative to the footprint (found by checking pin 1 in
   * JLC's placement preview). Affects the CPL only, never the board.
   */
  cplRotationOffset?: number;
  /**
   * The part's own 3D model, for a part EasyEDA has none for (a module, a
   * hand-fitted switch). `file` is an OBJ beside the board file (path relative
   * to it): millimetres, +Z up, colours as inline `newmtl … Kd … endmtl`
   * blocks, the way EasyEDA writes its own. It is placed like an EasyEDA
   * model: turned by `rotationDeg`, its box centred on `originMm` (footprint
   * mm, default the part's origin) with its bottom `zMm` above the board
   * face (default 0). It beats the LCSC part's model in the 3D view and the
   * STEP HD export.
   */
  model?: { file: string; originMm?: Point; zMm?: number; rotationDeg?: { x: number; y: number; z: number } };
}

export interface Net {
  name: string;
  class: string;
  pins: string[];
}

export interface NetClass {
  name: string;
  trackWidth: number;
  clearance: number;
  viaDrill: number;
  viaDiameter: number;
}

export interface Track {
  id: string;
  layer: LayerId;
  width: number;
  net: string;
  seg: PathSeg;
  /**
   * Drawn on purpose: the autoroute pipeline never rips this track up, never
   * widens it, and hands it to Freerouting as fixed copper. Set by default on
   * anything added one at a time (the addTrack op / add_track tool), not on
   * router output. Absent on older boards and on routed copper (= unlocked).
   */
  locked?: boolean;
}

export interface Via {
  id: string;
  at: Point;
  drill: number;
  diameter: number;
  net: string;
  /** Drawn on purpose; see Track.locked. Absent = unlocked. */
  locked?: boolean;
}

export interface Zone {
  id: string;
  layer: LayerId;
  net: string;
  polygon: Point[];
  clearance: number;
  minWidth: number;
  thermal: { gap: number; spokeWidth: number };
  fill?: Point[][];
}

export interface Keepout {
  id: string;
  layers: LayerId[] | 'all';
  polygon: Point[];
  keepout: { copper: boolean; via: boolean; pour?: boolean };
}

export interface MountingHole {
  id: string;
  at: Point;
  drill: number;
  padDiameter: number;
  plated: boolean;
  /**
   * Total slot length in mm along the rotated long axis. When present and
   * greater than `drill`, the hole is a milled (G85) slot: geometrically a
   * capsule swept from a centerline of length `slotLength - drill` at the swept
   * width `drill` (the annulus uses `padDiameter`). Values <= drill (or absent)
   * mean a plain round hole.
   */
  slotLength?: number;
  /** Orientation of the slot's long axis in degrees CCW (0 = along +x). Default 0. */
  rotation?: number;
  /** Conical countersink cut into one face of the board. Round holes only. */
  countersink?: Countersink;
}

export interface Countersink {
  /** Diameter across the cone at the board face, in mm (> the hole's drill). */
  diameter: number;
  /** Included angle of the cone in degrees. Default 90. */
  angle?: number;
  /** The board face the cone is cut into. */
  side: 'top' | 'bottom';
}

export interface SilkText {
  id: string;
  layer: 'F.Silk' | 'B.Silk';
  at: Point;
  text: string;
  height: number;
  rotation: number;
}

/**
 * A straight silkscreen line segment, used for mechanical reference outlines
 * (e.g. display-glass and FPC-tail footprints drawn on the legend layer).
 */
export interface SilkLine {
  id: string;
  layer: 'F.Silk' | 'B.Silk';
  start: Point;
  end: Point;
  width: number;
}

/** A text item inside a SilkGroup, in the group's local frame (mm). */
export interface SilkGroupText {
  text: string;
  /** Centre of the text, local frame. */
  at: Point;
  height: number;
  /** Degrees CCW, local frame. */
  rotation: number;
}

/** A stroked line inside a SilkGroup, in the group's local frame (mm). */
export interface SilkGroupLine {
  start: Point;
  end: Point;
  width: number;
}

/**
 * An editable silkscreen graphic: filled shapes, strokes and text that move,
 * scale, rotate and mirror as one. Geometry is stored in a local frame (mm)
 * and placed on the board by the transform
 *
 *   world = at + rotate(rotation) · scale · (mirror ? (-x, y) : (x, y))
 *
 * so dragging/resizing only rewrites `at` / `scale` / `rotation` and never
 * resamples the artwork. Line widths and text heights scale with `scale`.
 * Text glyphs are never mirrored by `mirror` (only their placement is): they
 * follow their layer's reading convention like every other silk text.
 */
export interface SilkGroup {
  id: string;
  name: string;
  layer: 'F.Silk' | 'B.Silk';
  at: Point;
  rotation: number;
  scale: number;
  mirror?: boolean;
  /** Filled shapes. Each entry is one shape: a set of closed rings filled
   * with the even-odd rule (holes are simply rings nested inside others). */
  fills: Point[][][];
  lines: SilkGroupLine[];
  texts: SilkGroupText[];
}

/**
 * A linear dimension annotation between two measured points. Documentation
 * only — never affects DRC, routing, or fab outputs. The dimension line runs
 * parallel to a→b, displaced by `offset` mm along the left-hand perpendicular
 * of a→b (negative = right-hand side).
 */
export interface Dimension {
  id: string;
  a: Point;
  b: Point;
  offset: number;
}

export interface Board {
  formatVersion: 1;
  name: string;
  copperLayers: 2 | 4 | 6;
  /** Finished board thickness in mm, a fab order setting. Absent on boards saved
   * before it existed: read it as `boardThickness(board)` (1.6). The 3D view and
   * the STEP exports draw the board this thick. */
  thickness?: number;
  /** Solder mask colour, a fab order setting (Gerbers do not carry it). Absent means
   * purple: read it as `boardMask(board)`. The 3D view and the STEP exports draw the
   * board, the copper under the mask and the silk ink in this colour's palette. */
  mask?: 'purple' | 'white';
  outline: PathSeg[];
  keepouts: Keepout[];
  holes: MountingHole[];
  components: ComponentInst[];
  nets: Net[];
  netClasses: NetClass[];
  tracks: Track[];
  vias: Via[];
  zones: Zone[];
  silk: SilkText[];
  silkLines: SilkLine[];
  /** Editable silk graphics (see SilkGroup). Optional: absent on boards saved
   * before groups existed; read it as `board.silkGroups ?? []`. */
  silkGroups?: SilkGroup[];
  dimensions: Dimension[];
  rules: 'jlcpcb-2l' | 'jlcpcb-4l' | 'jlcpcb-4l-adv' | 'jlcpcb-6l';
}
