import { describe, it, expect } from "vitest";
import { newBoard } from "@flamingo/engine";
import type { Board } from "@flamingo/engine";
import { exportStep, exportStepDetail } from "../src/step.js";
import type { MeshGroup } from "../src/objmesh.js";

function rectBoard(): Board {
  const board = newBoard("steptest", 2);
  board.outline = [
    { type: "line", start: { x: 0, y: 0 }, end: { x: 30, y: 0 } },
    { type: "line", start: { x: 30, y: 0 }, end: { x: 30, y: 20 } },
    { type: "line", start: { x: 30, y: 20 }, end: { x: 0, y: 20 } },
    { type: "line", start: { x: 0, y: 20 }, end: { x: 0, y: 0 } },
  ];
  board.holes.push({
    id: "h1",
    at: { x: 5, y: 5 },
    drill: 2.2,
    padDiameter: 4,
    plated: false,
  });
  return board;
}

describe("exportStep", () => {
  it("emits a structurally sound AP214 advanced-brep file with the board solid", () => {
    const step = exportStep(rectBoard());
    expect(step.startsWith("ISO-10303-21;")).toBe(true);
    expect(step).toContain("FILE_SCHEMA(('AUTOMOTIVE_DESIGN");
    expect(step).toContain("MANIFOLD_SOLID_BREP('steptest'");
    expect(step).toContain("CLOSED_SHELL");
    expect(step).toContain("SHAPE_DEFINITION_REPRESENTATION");
    expect(step.trim().endsWith("END-ISO-10303-21;")).toBe(true);

    // Every #n reference must point at a defined entity (ids are 1..max).
    const defined = new Set(
      [...step.matchAll(/^#(\d+)=/gm)].map((m) => Number(m[1])),
    );
    const referenced = [...step.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
    for (const ref of referenced) expect(defined.has(ref)).toBe(true);

    // Prism = 2 caps + 4 walls, plus the mounting hole's two half-cylinders.
    expect([...step.matchAll(/ADVANCED_FACE/g)].length).toBe(8);
    expect([...step.matchAll(/CYLINDRICAL_SURFACE/g)].length).toBe(2);
    expect([...step.matchAll(/CIRCLE\(/g)].length).toBe(4);
    // Caps and walls share edges: 12 prism edges + 4 arcs + 2 hole verticals.
    expect([...step.matchAll(/EDGE_CURVE/g)].length).toBe(18);
  });

  it("draws the board as thick as the board says, 1.6 mm when it does not", () => {
    const zs = (step: string): number[] =>
      [...step.matchAll(/CARTESIAN_POINT\('',\(([^)]*)\)\)/g)].map((m) => Number(m[1].split(",")[2]));
    expect(Math.max(...zs(exportStep(rectBoard())))).toBe(1.6);
    expect(Math.max(...zs(exportStep({ ...rectBoard(), thickness: 2 })))).toBe(2);
    // the module keeps no thickness from the board before
    expect(Math.max(...zs(exportStep(rectBoard())))).toBe(1.6);
  });

  it("draws the board in its solder mask colour, purple when it does not say", () => {
    expect(exportStep(rectBoard())).toContain("COLOUR_RGB('',0.29,0.137,0.251)");
    expect(exportStep({ ...rectBoard(), mask: "white" })).toContain("COLOUR_RGB('',0.941,0.941,0.925)");
    // the module keeps no colour from the board before
    expect(exportStep(rectBoard())).toContain("COLOUR_RGB('',0.29,0.137,0.251)");
  });

  it("handles a board without an outline by emitting no solids", () => {
    const step = exportStep(newBoard("empty", 2));
    expect(step).toContain("SHAPE_REPRESENTATION");
    expect(step).not.toContain("MANIFOLD_SOLID_BREP");
  });
});

/**
 * Closed-shell check on the solid named `name`: every edge of its shell is
 * used by exactly two faces, once in each direction.
 */
function expectClosedSolid(step: string, name: string): void {
  const entity = new Map<number, string>();
  for (const m of step.matchAll(/^#(\d+)=(.*);$/gm)) entity.set(Number(m[1]), m[2]);
  const refs = (id: number): number[] =>
    [...entity.get(id)!.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
  const brep = [...entity].find(([, e]) =>
    e.startsWith(`MANIFOLD_SOLID_BREP('${name}'`),
  )!;
  const [shell] = refs(brep[0]);
  const uses = new Map<number, string[]>();
  for (const face of refs(shell)) {
    for (const bound of refs(face).filter((id) => /^FACE_(OUTER_)?BOUND/.test(entity.get(id)!))) {
      for (const oriented of refs(refs(bound)[0])) {
        const text = entity.get(oriented)!;
        const edge = refs(oriented)[0];
        uses.set(edge, [...(uses.get(edge) ?? []), text.endsWith(".T.)") ? "T" : "F"]);
      }
    }
  }
  expect(uses.size).toBeGreaterThan(0);
  for (const [edge, dirs] of uses) expect([edge, dirs.sort()]).toEqual([edge, ["F", "T"]]);
}

describe("countersunk holes", () => {
  function sunkBoard(): Board {
    const board = rectBoard(); // h1: plain 2.2mm hole at (5,5)
    board.holes.push({
      id: "bot",
      at: { x: 12, y: 8 },
      drill: 2.2,
      padDiameter: 2.2,
      plated: false,
      countersink: { diameter: 4.4, side: "bottom" },
    });
    board.holes.push({
      id: "top",
      at: { x: 22, y: 12 },
      drill: 3.2,
      padDiameter: 3.2,
      plated: false,
      countersink: { diameter: 5.6, angle: 82, side: "top" },
    });
    return board;
  }

  it("the plain board (no countersink) passes the closed-shell check", () => {
    expectClosedSolid(exportStep(rectBoard()), "steptest");
  });

  it("cuts each cone into the board and keeps it one closed solid, in both exports", () => {
    for (const step of [
      exportStep(sunkBoard()),
      exportStepDetail(sunkBoard(), new Map()),
    ]) {
      expectClosedSolid(step, "steptest");
      // Two half-cones per countersink, on top of the plain prism's 8 faces
      // and the two half-cylinders each of the two new bores.
      expect([...step.matchAll(/CONICAL_SURFACE/g)].length).toBe(4);
      expect([...step.matchAll(/MANIFOLD_SOLID_BREP\('steptest'/g)].length).toBe(1);
      // Bottom cone: 1.1mm radius at its foot (z = 1.1), opening downward.
      expect(step).toMatch(/CARTESIAN_POINT\('',\(12\.,8\.,1\.1\)\)/);
      expect(step).toContain("CONICAL_SURFACE('',");
      // Its mouth is a 2.2mm-radius circle on the bottom face (z = 0).
      expect(step).toContain("CARTESIAN_POINT('',(14.2,8.,0.))");
      expect(step).toContain("CARTESIAN_POINT('',(9.8,8.,0.))");
      // The top cone's mouth: 2.8mm radius at z = 1.6.
      expect(step).toContain("CARTESIAN_POINT('',(24.8,12.,1.6))");
    }
  });

  it("leaves the bore plain when mounting holes are excluded or the cone cannot be cut", () => {
    const off = exportStep(sunkBoard(), { include: { mnt: false } });
    expect(off).not.toContain("CONICAL_SURFACE");
    const deep = sunkBoard();
    deep.holes[1].countersink = { diameter: 9, side: "bottom" };
    const step = exportStep(deep);
    expect([...step.matchAll(/CONICAL_SURFACE/g)].length).toBe(2); // only the top one
    expectClosedSolid(step, "steptest");
  });
});

describe("exportStepDetail", () => {
  it("emits copper, silk, and mesh solids with presentation colors", () => {
    const board = rectBoard();
    board.tracks.push({
      id: "t1",
      net: "N1",
      layer: "F.Cu",
      width: 0.25,
      seg: { type: "line", start: { x: 2, y: 2 }, end: { x: 20, y: 2 } },
    });
    board.silkLines.push({
      id: "s1",
      layer: "F.Silk",
      start: { x: 2, y: 18 },
      end: { x: 20, y: 18 },
      width: 0.15,
    });
    board.silk.push({
      id: "st1",
      layer: "F.Silk",
      at: { x: 15, y: 10 },
      text: "HELLO",
      height: 1,
      rotation: 0,
    });
    board.components.push({
      refdes: "U9",
      lcsc: "C0",
      footprint: {
        name: "test-fp",
        lcsc: "C0",
        pads: [
          {
            number: "1",
            shape: "rect",
            at: { x: 0, y: 0 },
            rotation: 0,
            size: { w: 1, h: 1 },
            layer: "top",
          },
        ],
        silk: [],
        courtyard: [],
      },
      at: { x: 10, y: 10 },
      rotation: 0,
      side: "top",
      fields: {},
    });

    // One fake world-placed mesh group standing in for a component model.
    const models = new Map<string, MeshGroup[]>([
      [
        "U9",
        [
          {
            color: [0.1, 0.2, 0.3],
            tris: [
              [
                { x: 1, y: 1, z: 1.6 },
                { x: 2, y: 1, z: 1.6 },
                { x: 1, y: 2, z: 2.6 },
              ],
            ],
          },
        ],
      ],
    ]);

    const step = exportStepDetail(board, models);
    expect(step).toContain("MANIFOLD_SOLID_BREP('steptest'");
    expect(step).toContain("MANIFOLD_SOLID_BREP('F.Cu'"); // track copper
    expect(step).toContain("MANIFOLD_SOLID_BREP('F.Silk'"); // stroked silk (line + text)
    expect(step).toContain("MANIFOLD_SOLID_BREP('U9'"); // the mesh solid
    expect(step).toContain("COLOUR_RGB");
    // The file carries the 3D viewer's colours (scene.ts): track copper under
    // the mask, top silk, and the model's own Kd untouched.
    expect(step).toContain("COLOUR_RGB('',0.608,0.286,0.463)");
    expect(step).toContain("COLOUR_RGB('',0.949,0.929,0.631)");
    expect(step).toContain("COLOUR_RGB('',0.1,0.2,0.3)");
    expect(step).toContain("STYLED_ITEM");
    expect(step).toContain(
      "MECHANICAL_DESIGN_GEOMETRIC_PRESENTATION_REPRESENTATION",
    );

    // Reference integrity: every #n reference must point at a defined entity.
    const defined = new Set(
      [...step.matchAll(/^#(\d+)=/gm)].map((m) => Number(m[1])),
    );
    const referenced = [...step.matchAll(/#(\d+)/g)].map((m) => Number(m[1]));
    for (const ref of referenced) expect(defined.has(ref)).toBe(true);
  });
});

describe("a footprint left empty (value DNP)", () => {
  it("has no body, where the same footprint fitted has one", async () => {
    const { componentBox } = await import("../src/step.js");
    const pad = (n: string, x: number) => ({ number: n, shape: "rect" as const, at: { x, y: 0 }, rotation: 0, size: { w: 0.5, h: 0.5 }, layer: "top" as const });
    const c = {
      refdes: "C1",
      lcsc: "",
      footprint: { name: "fp", lcsc: "", pads: [pad("1", -0.5), pad("2", 0.5)], silk: [], courtyard: [] },
      at: { x: 5, y: 5 },
      rotation: 0,
      side: "top" as const,
      fields: { value: "100nF" },
    };
    expect(componentBox(c)).not.toBeNull();
    expect(componentBox({ ...c, fields: { value: "DNP" } })).toBeNull();
  });
});
