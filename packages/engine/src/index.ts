// Re-export types
export type {
  LayerId,
  Point,
  PathSeg,
  Pad,
  SilkItem,
  Footprint,
  FootprintHole,
  ComponentInst,
  Net,
  NetClass,
  Track,
  Via,
  Zone,
  Keepout,
  MountingHole,
  Countersink,
  SilkText,
  Dimension,
  SilkLine,
  SilkGroup,
  SilkGroupLine,
  SilkGroupText,
  Board,
} from './types.js';

// Editable silk graphics (groups) + SVG import
export {
  SILK_TEXT_ADVANCE,
  silkGroupToWorld,
  silkGroupToLocal,
  silkGroupRotation,
  silkGroupWorld,
  allSilkLines,
  allSilkTexts,
  allSilkFills,
  silkTextCorners,
  silkGroupLocalBounds,
  silkGroupCorners,
  silkGroupSize,
  silkGroupCenter,
  silkGroupContains,
  fillShapes,
  moveSilkGroup,
  scaleSilkGroupFromCorner,
  rotateSilkGroup,
  rescaleSilkGroupAboutCenter,
  setSilkGroupMirror,
  setSilkGroupRotation,
  centerSilkGroupAt,
  silkGroupRotateHandle,
  localizeSilkContents,
  silkGroupWorldContents,
  MIN_SILK_GROUP_SCALE,
} from './silkgroup.js';
export type { FillShape, WorldSilkContents } from './silkgroup.js';
export { DEFAULT_SILK_TO_PAD, silkClearanceRegions, silkClearanceUnion } from './silkclip.js';
export type { SilkLayerId } from './silkclip.js';
export { svgToSilk, parsePathData, parseTransform } from './svg.js';
export type { SvgToSilkOptions, SvgToSilkResult } from './svg.js';

// Re-export board functions
export { newBoard, serializeBoard, parseBoard } from './board.js';

// Re-export layer functions
export { boardMask, boardThickness, MASKS, copperLayersOf, isCopper, padCopperLayers } from './layers.js';

// Re-export geometry functions
export {
  rotate,
  add,
  dist,
  segSegDistance,
  pointSegDistance,
  padWorld,
  padOutline,
  outlineToPolygon,
  bboxOf,
  boardBBox,
  polyIntersects,
  pointInPolygon,
  polyPolyDistance,
  polyGroupDistance,
  polyGroupIntersects,
  expandTrack,
  componentTransformPoints,
  componentTransformRotation,
  isSlot,
  holeSlotCenterline,
  padDrillCenterline,
  footprintHoles,
  allHoles,
  capsulePolygon,
  countersinkDepth,
  countersinkError,
  countersinkRadiusOn,
} from './geometry.js';
export type { PolyGroup } from './geometry.js';

// Re-export component silk label placement (single source of truth for the
// refdes label anchor used by the SVG/canvas renderers, gerber legend, DRC)
export {
  componentBodyBBox,
  componentLabelPlacement,
  componentLabelRect,
  COMPONENT_LABEL_HEIGHT_MM,
  COMPONENT_LABEL_GAP_MM,
  COMPONENT_LABEL_CHAR_ADVANCE,
  componentLabelHidden,
  componentSilkHidden,
} from './labels.js';
export type { ComponentLabelPlacement, ComponentLabelPosition } from './labels.js';

// Re-export ops
export type { Op, OpResult, OpError } from './ops.js';
export { applyOp } from './ops.js';

// Re-export connectivity
export type { RatLine, NetIsland, ConnectivityOptions } from './connectivity.js';
export { padAnchor, connectedGroups, netIslands, ratsnest, isFullyRouted, withPourFills, tracksAtPoint, tracksAtPad } from './connectivity.js';

// Re-export track widening
export type { WidenResult } from './widen.js';
export { widenTracks } from './widen.js';

// Re-export reroute (45° path primitives)
export { route45, rubberBandReshape, dragSegmentReshape } from './reroute.js';

// Re-export renderer
export type { RenderOpts, SplitLayers } from './render.js';
export {
  renderSVG,
  LAYER_COLORS,
  LABEL_PADS_LAYER,
  LABEL_NETS_LAYER,
  splitLabelLayers,
  labelFontMm,
  padLabelLayout,
  padNetMap,
  LABEL_FONT_MIN_MM,
  LABEL_FONT_MAX_MM,
} from './render.js';

// Re-export zone fill
export { fillZone, fillAllZones, bufferPolygon, unionPolygons } from './zonefill.js';
export type { StitchOptions, StitchPlan } from './stitch.js';
export { planZoneStitching } from './stitch.js';
export type { Region } from './region.js';
export { pointInRegion, trackInRegion } from './region.js';

// Re-export DRC
export type { RuleSet } from './drc/rules.js';
export { RULESETS } from './drc/rules.js';
export type { DrcViolation, CopperItem } from './drc/types.js';
export { runDRC, runDrcAdvisories, buildCopperItems, groupFillRings } from './drc/drc.js';

// Re-export schematic generation (a drawing made from the board's netlist)
export type {
  SymbolShape,
  SchematicSymbolPin,
  SymbolPinText,
  SchematicSymbol,
  SchematicPrim,
  SchematicPin,
  Schematic,
  SchematicOpts,
} from './schematic/index.js';
export { buildSchematic, renderSchematicSVG, genericSymbol, symbolBBox, netKind } from './schematic/index.js';
