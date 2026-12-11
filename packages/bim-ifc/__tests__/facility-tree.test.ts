import { asElementId, asRevision, DEFAULT_SETTINGS, type Level, type ModelState } from "@permitzip/bim-kernel";
import { exportIfc, readIfcSource, readStep } from "../src";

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
      project: { id: "hs2-viaduct", name: "Colne Valley Test Viaduct" },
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
