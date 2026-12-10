/**
 * @jest-environment node
 *
 * Phase 2 differential & round-trip tests for IFC 4.3 IfcSweptDiskSolid /
 * IfcSweptDiskSolidPolygonal and IfcReinforcingBar / IfcReinforcingMesh:
 * 1. MutinyBIM -> IFC 4.3 export -> independent `web-ifc` C++/WASM tessellation oracle
 * 2. MutinyBIM -> IFC 4.3 export -> `readIfcSource` round-trip (< 0.1 mm vertex parity)
 * 3. Public IFC4 / IFC4X3 corpus validation (buildingSMART spec, NCDOT Allplan culvert,
 *    IfcOpenShell fillet / composite-curve / mesh / segfault edge cases)
 * 4. Adversarial malformed STEP inputs (zero throws)
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import * as WebIFC from "web-ifc";
import {
  CLASS_POINT,
  ELEMENT_KIND_POINT,
  tessellateSweptDisk,
  type BimElement,
  type ModelState,
  type SweptDiskPath,
} from "@permitzip/bim-kernel";
import { bindModelPacks, contribute, definePack, PackSet, unbindModelPacks, withModelPacks } from "../../bim-kernel/src/packs";
import { twoLevels } from "../../bim-kernel/__tests__/a13a-fixtures";
import { exportIfc } from "../src/export";
import { GeometryReader, IDENTITY } from "../src/import/geometry";
import { readIfcSource } from "../src/import/read-products";
import { readStep } from "../src/read";

const CACHE_DIR = path.resolve(__dirname, "../../../.fixtures-cache/rc-datasets");

interface WebIfcBbox {
  min: [number, number, number];
  max: [number, number, number];
  triangles: number;
}

async function webIfcElementMeshes(ifcText: string, typeCode: number): Promise<Map<number, WebIfcBbox>> {
  const api = new WebIFC.IfcAPI();
  await api.Init();
  const modelId = api.OpenModel(new TextEncoder().encode(ifcText));
  const out = new Map<number, WebIfcBbox>();
  try {
    const ids = api.GetLineIDsWithType(modelId, typeCode);
    for (let i = 0; i < ids.size(); i++) {
      const expressId = ids.get(i);
      const flat = api.GetFlatMesh(modelId, expressId);
      let minX = Infinity;
      let minY = Infinity;
      let minZ = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      let maxZ = -Infinity;
      let triangles = 0;
      for (let g = 0; g < flat.geometries.size(); g++) {
        const placed = flat.geometries.get(g);
        const geom = api.GetGeometry(modelId, placed.geometryExpressID);
        const verts = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
        const idx = api.GetIndexArray(geom.GetIndexData(), geom.GetIndexDataSize());
        triangles += idx.length / 3;
        const m = placed.flatTransformation;
        for (let v = 0; v < verts.length; v += 6) {
          const lx = verts[v] ?? 0;
          const ly = verts[v + 1] ?? 0;
          const lz = verts[v + 2] ?? 0;
          // web-ifc outputs Three.js Y-up metres (vx, vy=ifc_z, vz=-ifc_y); convert back to IFC Z-up mm.
          const vx = ((m[0] ?? 1) * lx + (m[4] ?? 0) * ly + (m[8] ?? 0) * lz + (m[12] ?? 0)) * 1000;
          const vy = ((m[1] ?? 0) * lx + (m[5] ?? 1) * ly + (m[9] ?? 0) * lz + (m[13] ?? 0)) * 1000;
          const vz = ((m[2] ?? 0) * lx + (m[6] ?? 0) * ly + (m[10] ?? 1) * lz + (m[14] ?? 0)) * 1000;
          const wx = vx;
          const wy = -vz;
          const wz = vy;
          if (wx < minX) minX = wx;
          if (wy < minY) minY = wy;
          if (wz < minZ) minZ = wz;
          if (wx > maxX) maxX = wx;
          if (wy > maxY) maxY = wy;
          if (wz > maxZ) maxZ = wz;
        }
        geom.delete();
      }
      if (triangles > 0) {
        out.set(expressId, { min: [minX, minY, minZ], max: [maxX, maxY, maxZ], triangles });
      }
    }
  } finally {
    api.CloseModel(modelId);
  }
  return out;
}

const TEST_PATHS: readonly SweptDiskPath[] = [
  {
    pointsMm: [
      { x: 100, y: 200, z: 150 },
      { x: 1300, y: 200, z: 150 },
      { x: 1300, y: 200, z: 850 },
    ],
    radiusMm: 8,
    filletRadiusMm: 32,
  },
  {
    pointsMm: [
      { x: 100, y: 325, z: 150 },
      { x: 1300, y: 325, z: 150 },
      { x: 1300, y: 325, z: 850 },
    ],
    radiusMm: 8,
    filletRadiusMm: 32,
  },
];

const TEST_REBAR_PACK = definePack({ id: "zzrb", name: "ZZ swept disk IFC test", version: "1.0.0", kernel: "^1.14.0" }, [
  contribute(CLASS_POINT, [
    {
      id: "zzrb.bar_set",
      label: "Test reinforcing bar set",
      discipline: "structure",
      ifc: { entity: "IfcReinforcingBar", predefinedType: "MAIN" },
      recognize: { elementKinds: ["zzrb.bar_set"] },
    },
  ]),
  contribute(ELEMENT_KIND_POINT, [
    {
      kind: "zzrb.bar_set",
      label: "Test bar set",
      classId: "zzrb.bar_set",
      anchor: () => ({ x: 700, y: 262.5 }),
      solid: () => ({
        form: "swept_disk",
        paths: TEST_PATHS,
        radialSegments: 8,
        category: "structure",
        role: "equipment",
      }),
    },
  ]),
]);

afterEach(() => {
  unbindModelPacks("ifc-sd-model");
});

describe("IFC 4.3 IfcSweptDiskSolid(Polygonal) and reinforcing round-trip", () => {
  it("exports valid IFC4X3 IfcSweptDiskSolidPolygonal verified independently by web-ifc and round-trips to <0.1mm", async () => {
    bindModelPacks("ifc-sd-model", PackSet.create([TEST_REBAR_PACK]));
    const m = twoLevels("ifc-sd-model");
    const base = m.head as ModelState;
    const barEl = {
      id: "bar-1",
      kind: "zzrb.bar_set",
      version: 1,
      levelId: "L1",
      classId: "zzrb.bar_set",
      values: {
        mark: "BM01",
        "rc.diameter_mm": 16,
        "rc.cut_length_mm": 1886,
        "rc.steel_grade": "B500B",
        "rc.bar_surface": "TEXTURED",
      },
    } as unknown as BimElement;
    const model: ModelState = {
      ...base,
      elements: { ...base.elements, "bar-1": barEl },
    };

    const exported = withModelPacks("ifc-sd-model", () =>
      exportIfc({ model, project: { id: "ifc-sd-proj", name: "Swept Disk Test", number: "0001" }, timeStamp: "2026-12-10T00:00:00Z" }),
    );
    expect(exported.text).toContain("IFCREINFORCINGBAR(");
    expect(exported.text).toContain("IFCSWEPTDISKSOLID(");
    expect(exported.text).toContain("IFCARCINDEX(");
    expect(exported.text).toContain("'B500B'");
    expect(exported.text).toContain(".TEXTURED.");

    // 1. Independent C++/WASM web-ifc differential oracle: must parse & tessellate cleanly!
    const meshes = await webIfcElementMeshes(exported.text, WebIFC.IFCREINFORCINGBAR);
    expect(meshes.size).toBe(1);
    const [webBox] = [...meshes.values()];
    expect(webBox!.triangles).toBeGreaterThan(20);

    const expectedBounds = tessellateSweptDisk(TEST_PATHS, { radialSegments: 16 }).boundsMm!;
    // web-ifc independent C++ tessellation must match MutinyBIM's tessellated swept-disk bounds to < 1 mm!
    const maxDelta = Math.max(
      Math.abs(webBox!.min[0] - expectedBounds.min.x),
      Math.abs(webBox!.min[1] - expectedBounds.min.y),
      Math.abs(webBox!.min[2] - expectedBounds.min.z),
      Math.abs(webBox!.max[0] - expectedBounds.max.x),
      Math.abs(webBox!.max[1] - expectedBounds.max.y),
      Math.abs(webBox!.max[2] - expectedBounds.max.z),
    );
    expect(maxDelta).toBeLessThan(1.0);

    // 2. MutinyBIM IFC reader round-trip: exact arc-sampled vertices, radius, and own attributes!
    const source = readIfcSource(exported.text, { sourceId: "rt", label: "RT", disciplines: ["structure"] });
    const bar = source.products.find((p) => p.entity === "IfcReinforcingBar");
    expect(bar).toBeDefined();
    expect(bar!.geometry.unread).toBeNull();
    expect(bar!.geometry.sweptDisks).toHaveLength(2);
    expect(bar!.geometry.sweptDisks![0]!.radiusMm).toBeCloseTo(8, 2);
    expect(bar!.geometry.sweptDisks![0]!.pointsMm.length).toBeGreaterThanOrEqual(5);
    const firstBarPts = bar!.geometry.sweptDisks![0]!.pointsMm;
    expect(firstBarPts[0]!.x).toBeCloseTo(100, 1);
    expect(firstBarPts[firstBarPts.length - 1]!.z).toBeCloseTo(850, 1);
    expect(bar!.properties.IfcReinforcingBar?.NominalDiameter).toBeCloseTo(16, 2);
    expect(bar!.properties.IfcReinforcingBar?.BarLength).toBeCloseTo(1886, 2);
    expect(bar!.properties.IfcReinforcingBar?.SteelGrade).toBe("B500B");
    expect(bar!.properties.IfcReinforcingBar?.BarSurface).toBe("TEXTURED");
  });

  it("reads public buildingSMART IFC4X3 reinforcing assembly and stirrup with web-ifc geometric parity", async () => {
    const asmPath = path.join(CACHE_DIR, "bs_spec_reinforcing_assembly.ifc");
    const stirrupPath = path.join(CACHE_DIR, "bs_spec_reinforcing_stirrup.ifc");
    if (!existsSync(asmPath) || !existsSync(stirrupPath)) return;

    const asmText = readFileSync(asmPath, "utf8");
    const asmSource = readIfcSource(asmText, { sourceId: "bs-asm", label: "BS Assembly", disciplines: ["structure"] });
    const bars = asmSource.products.filter((p) => p.entity === "IfcReinforcingBar");
    expect(bars).toHaveLength(34);
    for (const bar of bars) {
      expect(bar.geometry.unread).toBeNull();
      expect(bar.geometry.sweptDisks?.length).toBe(1);
      expect(bar.geometry.sweptDisks![0]!.radiusMm).toBeCloseTo(6, 2);
      expect(bar.properties.IfcReinforcingBar?.NominalDiameter).toBeCloseTo(12, 2);
      expect(bar.properties.IfcReinforcingBar?.BarLength).toBeCloseTo(1150, 1);
      expect(bar.aggregateParentId).toBeDefined();
    }

    // Compare aggregate bounding box of all 34 bars against web-ifc independent tessellation!
    const webMeshes = await webIfcElementMeshes(asmText, WebIFC.IFCREINFORCINGBAR);
    expect(webMeshes.size).toBe(34);
    let ourMinX = Infinity, ourMaxX = -Infinity, ourMinY = Infinity, ourMaxY = -Infinity, ourMinZ = Infinity, ourMaxZ = -Infinity;
    for (const bar of bars) {
      const b = bar.geometry.bounds!;
      ourMinX = Math.min(ourMinX, b.min.x); ourMaxX = Math.max(ourMaxX, b.max.x);
      ourMinY = Math.min(ourMinY, b.min.y); ourMaxY = Math.max(ourMaxY, b.max.y);
      ourMinZ = Math.min(ourMinZ, b.min.z); ourMaxZ = Math.max(ourMaxZ, b.max.z);
    }
    let webMinX = Infinity, webMaxX = -Infinity, webMinY = Infinity, webMaxY = -Infinity, webMinZ = Infinity, webMaxZ = -Infinity;
    for (const wb of webMeshes.values()) {
      webMinX = Math.min(webMinX, wb.min[0]); webMaxX = Math.max(webMaxX, wb.max[0]);
      webMinY = Math.min(webMinY, wb.min[1]); webMaxY = Math.max(webMaxY, wb.max[1]);
      webMinZ = Math.min(webMinZ, wb.min[2]); webMaxZ = Math.max(webMaxZ, wb.max[2]);
    }
    expect(Math.abs(ourMinX - webMinX)).toBeLessThan(2.0);
    expect(Math.abs(ourMaxX - webMaxX)).toBeLessThan(2.0);
    expect(Math.abs(ourMinY - webMinY)).toBeLessThan(2.0);
    expect(Math.abs(ourMaxY - webMaxY)).toBeLessThan(2.0);
    expect(Math.abs(ourMinZ - webMinZ)).toBeLessThan(2.0);
    expect(Math.abs(ourMaxZ - webMaxZ)).toBeLessThan(2.0);
  });

  it("reads public NCDOT Allplan IFC4X3 concrete culvert (150 IfcReinforcingBars, 1080 IfcSweptDiskSolids) cleanly", () => {
    const culvertPath = path.join(CACHE_DIR, "ncdot_concrete_culvert_allplan.ifc");
    if (!existsSync(culvertPath)) return;

    const text = readFileSync(culvertPath, "utf8");
    const source = readIfcSource(text, { sourceId: "ncdot-culvert", label: "NCDOT Culvert", disciplines: ["structure"] });
    const bars = source.products.filter((p) => p.entity === "IfcReinforcingBar");
    expect(bars).toHaveLength(150);
    const totalDisks = bars.reduce((sum, b) => sum + (b.geometry.sweptDisks?.length ?? 0), 0);
    expect(totalDisks).toBeGreaterThanOrEqual(1080);
    for (const bar of bars) {
      expect(bar.geometry.unread).toBeNull();
      expect(bar.geometry.bounds).not.toBeNull();
      const d = bar.properties.IfcReinforcingBar?.NominalDiameter;
      if (typeof d === "number") {
        // NCDOT file is in metres (0.016 m -> 16 mm); verify metric scaling!
        expect(d).toBeGreaterThanOrEqual(8);
        expect(d).toBeLessThanOrEqual(45);
      }
    }
  });

  it("handles IfcOpenShell fillet, collinear, fillet-too-large, composite-curve mesh, and segfault edge cases without crashing", () => {
    const edgeFiles = [
      "ifcopenshell_2322_fillet.ifc",
      "ifcopenshell_2322_fillet_too_large.ifc",
      "ifcopenshell_2322_collinear.ifc",
      "ifcopenshell_726_segfault.ifc",
      "ifcopenshell_1001_segfault.ifc",
      "ifcopenshell_329_mesh.ifc",
      "ifcopenshell_reinforcing_bar_root.ifc",
    ];
    for (const name of edgeFiles) {
      const full = path.join(CACHE_DIR, name);
      if (!existsSync(full)) continue;
      const text = readFileSync(full, "utf8");
      const file = readStep(text);
      const geo = new GeometryReader(file, 1000);
      let foundDisks = 0;
      for (const e of file.entities.values()) {
        if (e.type === "IFCREINFORCINGBAR" || e.type === "IFCREINFORCINGMESH") {
          const shape = geo.readShape(e.args[6], IDENTITY);
          foundDisks += shape.sweptDisks.length;
          for (const d of shape.sweptDisks) {
            expect(Number.isFinite(d.radiusMm) && d.radiusMm > 0).toBe(true);
            for (const p of d.pointsMm) {
              expect(Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.z)).toBe(true);
            }
          }
        }
      }
      expect(foundDisks).toBeGreaterThan(0);
    }
  });

  it("survives adversarial malformed STEP swept-disk inputs with zero uncaught exceptions", () => {
    const badIfc = [
      "ISO-10303-21;",
      "HEADER;FILE_DESCRIPTION((''),'2;1');FILE_NAME('bad.ifc','',(''),(''),'','','');FILE_SCHEMA(('IFC4X3_ADD2'));ENDSEC;",
      "DATA;",
      "#1=IFCSWEPTDISKSOLID(#99999,-5.,$,$,$);",
      "#2=IFCSWEPTDISKSOLIDPOLYGONAL($,0.,$,$,$,999999.);",
      "#3=IFCSHAPEREPRESENTATION($,'Body','AdvancedSweptSolid',(#1,#2));",
      "#4=IFCPRODUCTDEFINITIONSHAPE($,$,(#3));",
      "ENDSEC;END-ISO-10303-21;",
    ].join("\n");
    const file = readStep(badIfc);
    const geo = new GeometryReader(file, 1);
    const shape = geo.readShape({ kind: "ref", id: 4 }, IDENTITY);
    expect(shape.sweptDisks).toHaveLength(0);
    expect(shape.unread).not.toBeNull();
  });
});
