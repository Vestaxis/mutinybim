/** @jest-environment node */
import { CLASS_POINT, DEFAULT_SETTINGS, ELEMENT_KIND_POINT, asElementId, asRevision, type BimElement, type ModelState } from "@permitzip/bim-kernel";
import { PackSet, contribute, definePack, withPackSet } from "@permitzip/bim-kernel/packs";
import { exportIfc, readIfcSource, readStep } from "../src";
import { ofType, num } from "./a13a-ifc-support";

// The pier sorts before its axis. The exporter has to read the owning kind,
// then write the axis first, without assuming anything about stored names.
const outline = [{ x: -500, y: 49_500 }, { x: 500, y: 49_500 }, { x: 500, y: 50_500 }, { x: -500, y: 50_500 }];
const pack = definePack({ id: "pathsample", name: "Surveyed corridor", version: "1.0.0", kernel: "^1.14.0" }, [
  contribute(CLASS_POINT, [
    { id: "pathsample.axis", label: "Axis", discipline: "structure", ifc: { entity: "IfcAlignment", predefinedType: "NOTDEFINED" }, recognize: { elementKinds: ["pathsample.axis"] } },
    { id: "pathsample.support", label: "Support", discipline: "structure", ifc: { entity: "IfcColumn", predefinedType: "PIERSTEM" }, recognize: { elementKinds: ["pathsample.support"] } },
    { id: "pathsample.cable", label: "Cable", discipline: "structure", ifc: { entity: "IfcTendon", predefinedType: "STRAND" }, recognize: { elementKinds: ["pathsample.cable"] } },
  ]),
  contribute(ELEMENT_KIND_POINT, [
    {
      kind: "pathsample.axis", classId: "pathsample.axis", label: "Axis",
      ifcAlignment: () => ({ alignment: { horizontal: [
        { kind: "line", startPoint: { x: 0, y: 0 }, startDirectionRad: Math.PI / 2, lengthMm: 100_000 },
      ] } }),
    },
    {
      kind: "pathsample.support", classId: "pathsample.support", label: "Support",
      ifcAlignment: () => ({ placement: { alignmentId: "z-axis", distanceAlongMm: 50_000 } }),
      solid: () => ({ form: "prism", category: "structure", role: "architecture", outline, z0: 0, z1: 4000 }),
    },
    {
      kind: "pathsample.cable", classId: "pathsample.cable", label: "Cable",
      ifcAttributes: (_el, entity) => entity === "IfcTendon" ? {
        NominalDiameter: 30, SteelGrade: "Test", CrossSectionArea: 300, TensionForce: 145_500,
      } : null,
      solid: () => ({ form: "swept_disk", category: "structure", role: "equipment",
        paths: [{ pointsMm: [{ x: 0, y: 0, z: 0 }, { x: 0, y: 1000, z: 0 }], radiusMm: 15 }] }),
    },
  ]),
]);

function sample() {
  const item = (id: string, kind: string) => ({
    id, kind, version: 1, authoredRev: {}, classId: kind, levelId: "base", mark: id,
  } as unknown as BimElement);
  const model: ModelState = {
    modelId: "station-test", revision: asRevision(1), settings: DEFAULT_SETTINGS, connections: [],
    elements: {
      base: { id: asElementId("base"), kind: "level", version: 1, authoredRev: {}, name: "Level 1", elevationMm: 0 },
      "a-pier": item("a-pier", "pathsample.support"),
      "z-axis": item("z-axis", "pathsample.axis"),
      cable: item("cable", "pathsample.cable"),
    },
  };
  return withPackSet(PackSet.create([pack]), () => exportIfc({
    model, project: { id: "station", name: "Station 50" }, timeStamp: "2026-12-19T00:00:00Z",
    facility: { kind: "bridge", predefinedType: "GIRDER" },
  }));
}

it("round-trips the pier at station 50 m north and uses stated net area independently of diameter", () => {
  const { text } = sample();
  const step = readStep(text);
  expect(ofType(step, "IFCLINEARPLACEMENT")).toHaveLength(1);
  const [cable] = ofType(step, "IFCTENDON");
  expect(num(cable, 10)).toBe(30);
  expect(num(cable, 11)).toBeCloseTo(0.0003, 10);
  expect(num(cable, 12)).toBe(145_500);
  const read = readIfcSource(text, { sourceId: "proof", label: "Proof", disciplines: ["structure"] });
  const pier = read.products.find(p => p.entity === "IfcColumn")!;
  expect(pier.placement?.origin.x).toBeCloseTo(0, 3);
  expect(pier.placement?.origin.y).toBeCloseTo(50_000, 3);
  expect(pier.geometry.bounds?.min.x).toBeCloseTo(-500, 3);
  expect(pier.geometry.bounds?.max.y).toBeCloseTo(50_500, 3);
  expect(pier.geometry.bounds?.max.z).toBeCloseTo(4000, 3);
});
