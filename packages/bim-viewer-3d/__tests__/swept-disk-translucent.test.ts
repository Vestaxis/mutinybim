/**
 * @jest-environment node
 *
 * Verifies that `KindSolidShape` form `"swept_disk"` and `SOLID_LOOKS` `"translucent"`
 * flow cleanly through 3D viewer solid generation (`elementSolids`) and binary GLB export.
 */
import { CLASS_POINT, CLASS_SOLIDS_POINT, type ClassSolidPart, type ModelState } from "@permitzip/bim-kernel";
import { exportGlb } from "@permitzip/bim-kernel/formats";
import { bindModelPacks, contribute, definePack, PackSet, unbindModelPacks } from "../../bim-kernel/src/packs";
import { twoLevels } from "../../bim-kernel/__tests__/a13a-fixtures";
import { elementSolids } from "../src/native-geometry";

const SWEPT_PACK = definePack({ id: "zzsd", name: "ZZ swept disk and translucent test", version: "1.0.0", kernel: "^1.14.0" }, [
  contribute(CLASS_POINT, [{ id: "zzsd.host", label: "Translucent host with swept core", discipline: "structure" }]),
  contribute(CLASS_SOLIDS_POINT, [
    {
      classId: "zzsd.host",
      label: "Translucent envelope and swept-disk rods",
      solids(el, ctx) {
        if (el.kind !== "component") return null;
        return [
          {
            look: "translucent",
            shape: {
              form: "prism",
              outline: [
                { x: 0, y: 0 },
                { x: 1000, y: 0 },
                { x: 1000, y: 500 },
                { x: 0, y: 500 },
              ],
              z0: ctx.floorMm,
              z1: ctx.floorMm + 600,
              category: "structure",
              role: "architecture",
            },
          },
          {
            look: "solid",
            shape: {
              form: "swept_disk",
              paths: [
                {
                  pointsMm: [
                    { x: 100, y: 100, z: ctx.floorMm + 100 },
                    { x: 900, y: 100, z: ctx.floorMm + 100 },
                    { x: 900, y: 100, z: ctx.floorMm + 500 },
                  ],
                  radiusMm: 8,
                  filletRadiusMm: 32,
                },
              ],
              radialSegments: 8,
              category: "structure",
              role: "equipment",
            },
          },
        ] satisfies ClassSolidPart[];
      },
    },
  ]),
]);

afterEach(() => {
  unbindModelPacks("sd-model");
});

describe("swept_disk and translucent look in 3D viewer and GLB export", () => {
  it("emits translucent envelope solid and swept-disk mesh solid and exports valid binary GLB", () => {
    const packSet = PackSet.create([SWEPT_PACK]);
    bindModelPacks("sd-model", packSet);
    const m = twoLevels("sd-model");
    m.ok({
      type: "create_element",
      elementId: "c1",
      kind: "component",
      category: "footing",
      levelId: "L1",
      placement: { kind: "point", position: { x: 500, y: 250 }, rotationDeg: 0 },
      size: { widthMm: 1000, depthMm: 500 },
    });
    m.ok({ type: "set_element_class", elementIds: ["c1"], classId: "zzsd.host" });
    const model = m.head as ModelState;
    const el = model.elements.c1!;

    const solids = elementSolids(el, undefined, model);
    expect(solids.map((s) => s.group).sort()).toEqual(["equipment", "translucent"]);
    const rod = solids.find((s) => s.group === "equipment")!;
    expect(rod.shape).toBe("mesh");
    expect(rod.mesh?.positions.length).toBeGreaterThan(24);
    expect(rod.mesh?.indices.length).toBeGreaterThan(24);

    const glb = exportGlb(model, { kind: "model" }, { detail: "fine" });
    expect(glb.bytes.byteLength).toBeGreaterThan(200);
    // Magic bytes "glTF"
    expect(String.fromCharCode(glb.bytes[0]!, glb.bytes[1]!, glb.bytes[2]!, glb.bytes[3]!)).toBe("glTF");
    expect(glb.scene.triangleCount).toBeGreaterThan(40);
  });
});
