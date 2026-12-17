import { asElementId, asRevision, DEFAULT_SETTINGS, type Level, type ModelState } from "@permitzip/bim-kernel";
import { exportIfc, exportIfc4Architecture, Ifc4ArchitectureRefusal, readIfcSource, readStep } from "../src";

function makeBridgeModel(): ModelState {
  const substructure: Level = {
    id: asElementId("lv-sub"),
    kind: "level",
    version: 1,
    authoredRev: {},
    name: "Bridge Substructure",
    elevationMm: 0,
  };
  const deck: Level = {
    id: asElementId("lv-deck"),
    kind: "level",
    version: 1,
    authoredRev: {},
    name: "Bridge Deck",
    elevationMm: 8500,
  };
  return {
    modelId: "bridge-facility-test",
    revision: asRevision(1),
    elements: {
      [substructure.id]: substructure,
      [deck.id]: deck,
    },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

describe("IFC 4.3 facility spatial hierarchy (IfcBridge / IfcBridgePart)", () => {
  it("exports IfcBridge and IfcBridgePart with IFC4X3_ADD2 UsageType + PredefinedType order and re-imports as storeys", () => {
    const model = makeBridgeModel();
    const res = exportIfc({
      model,
      project: { id: "sample-viaduct", name: "Sample Test Viaduct" },
      facility: {
        kind: "bridge",
        predefinedType: "GIRDER",
        parts: [
          { levelId: "lv-sub", predefinedType: "SUBSTRUCTURE", usageType: "LATERAL" },
          { levelId: "lv-deck", predefinedType: "DECK", usageType: "VERTICAL" },
        ],
      },
      timeStamp: "2026-12-11T09:00:00Z",
    });

    const step = readStep(res.text);
    const bridges = [...step.entities.values()].filter((e) => e.type === "IFCBRIDGE");
    const bridgeParts = [...step.entities.values()].filter((e) => e.type === "IFCBRIDGEPART");
    const buildings = [...step.entities.values()].filter((e) => e.type === "IFCBUILDING");
    const storeys = [...step.entities.values()].filter((e) => e.type === "IFCBUILDINGSTOREY");

    expect(bridges).toHaveLength(1);
    expect(buildings).toHaveLength(0);
    expect(storeys).toHaveLength(0);
    expect(bridgeParts).toHaveLength(2);

    // IFC4X3_ADD2 arg order: UsageType at [9], PredefinedType at [10]
    const deckPart = bridgeParts.find((p) => p.args[2]?.kind === "string" && p.args[2].value === "Bridge Deck");
    expect(deckPart?.args[9]).toEqual({ kind: "enum", value: "VERTICAL" });
    expect(deckPart?.args[10]).toEqual({ kind: "enum", value: "DECK" });

    // Round-trip via readIfcSource recovers both bridge parts as spatial levels with elevations
    const read = readIfcSource(res.text, {
      sourceId: "bridge-rt",
      label: "bridge-rt",
      disciplines: ["structural", "civil"],
    });
    expect(read.storeys.map((s) => ({ name: s.name, z: s.elevationMm }))).toEqual([
      { name: "Bridge Substructure", z: 0 },
      { name: "Bridge Deck", z: 8500 },
    ]);
  });

  it("keeps default building exports unchanged (IfcBuilding + IfcBuildingStorey)", () => {
    const model = makeBridgeModel();
    const res = exportIfc({
      model,
      project: { id: "bldg-default", name: "Standard Building" },
      timeStamp: "2026-12-11T09:00:00Z",
    });
    const step = readStep(res.text);
    expect([...step.entities.values()].filter((e) => e.type === "IFCBUILDING")).toHaveLength(1);
    expect([...step.entities.values()].filter((e) => e.type === "IFCBUILDINGSTOREY")).toHaveLength(2);
    expect([...step.entities.values()].filter((e) => e.type === "IFCBRIDGE")).toHaveLength(0);
  });
});

describe("IFC4X3_ADD2 facility schema boundaries", () => {
  const opts = { model: makeBridgeModel(), timeStamp: "2026-12-11T09:00:00Z", project: { id: "facility-check", name: "Facility" } };
  it.each([
    ["facility", "IFCFACILITY", "IFCFACILITYPARTCOMMON", "SEGMENT"],
    ["bridge", "IFCBRIDGE", "IFCBRIDGEPART", "PYLON"],
    ["road", "IFCROAD", "IFCROADPART", "CARRIAGEWAY"],
    ["railway", "IFCRAILWAY", "IFCRAILWAYPART", "TRACK"],
    ["marine", "IFCMARINEFACILITY", "IFCMARINEPART", "BERTHINGSTRUCTURE"],
  ] as const)("writes concrete %s parts and reads them back as levels", (kind, root, part, type) => {
    const result = exportIfc({ ...opts, facility: { kind, parts: [{ levelId: "lv-deck", predefinedType: type }] } });
    const entities = [...readStep(result.text).entities.values()];
    expect(entities.filter((e) => e.type === root)).toHaveLength(1);
    expect(entities.some((e) => e.type === "IFCFACILITYPART")).toBe(false);
    const parts = entities.filter((e) => e.type === part);
    expect(parts).toHaveLength(2);
    expect(parts.some((e) => e.args[10]?.kind === "enum" && e.args[10].value === type)).toBe(true);
    const read = readIfcSource(result.text, { sourceId: "facility-parts", label: "parts", disciplines: ["civil"] });
    expect(read.storeys.map((s) => s.facilityKind)).toEqual([part, part]);
  });

  it("keeps a user-defined classification in ObjectType instead of inventing a railway enum", () => {
    const result = exportIfc({ ...opts, facility: { kind: "railway", predefinedType: "USERDEFINED", objectType: "TRACKSTRUCTURE" } });
    const rail = [...readStep(result.text).entities.values()].find((e) => e.type === "IFCRAILWAY");
    expect(rail?.args[4]).toEqual({ kind: "string", value: "TRACKSTRUCTURE" });
    expect(rail?.args[9]).toEqual({ kind: "enum", value: "USERDEFINED" });
  });

  it("refuses unbound or duplicate overrides before writing any storey", () => {
    expect(() => exportIfc({ ...opts, facility: { kind: "road", parts: [{ levelId: "absent" }] } })).toThrow(/Unknown facility level/);
    const part = { levelId: "lv-deck" };
    expect(() => exportIfc({ ...opts, facility: { kind: "road", parts: [part, part] } })).toThrow(/Duplicate facility part/);
  });

  it("refuses unsupported facility targets and enum values", () => {
    expect(() => exportIfc4Architecture({ ...opts, facility: { kind: "bridge" } })).toThrow(Ifc4ArchitectureRefusal);
    expect(() => exportIfc({ ...opts, facility: { kind: "tunnel" } })).toThrow(/IFC4X3_ADD2.*IfcTunnel/);
    expect(() => exportIfc({ ...opts, facility: { kind: "railway", predefinedType: "TRACKSTRUCTURE" } })).toThrow(/TRACKSTRUCTURE/);
    expect(() => exportIfc({ ...opts, facility: { kind: "railway", predefinedType: "USERDEFINED" } })).toThrow(/ObjectType/);
    expect(() => exportIfc({ ...opts, facility: { kind: "bridge", parts: [{ levelId: "lv-deck", predefinedType: "PYLON_HEAD" }] } })).toThrow(/PYLON_HEAD/);
  });
});
