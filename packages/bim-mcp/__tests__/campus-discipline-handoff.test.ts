/** @jest-environment node */
import { resolve } from "node:path";
import { createShowcaseDemoModel } from "@permitzip/bim-first-party/seed";
import { KIT_EXAMPLE_SOURCES, type CampusDisciplineHandoffResult } from "@permitzip/bim-script";
import { runScriptThroughCoreTools, type CoreToolRun } from "../src/examples";

const repoRoot = resolve(__dirname, "../../..");
const example = KIT_EXAMPLE_SOURCES["campus-discipline-handoff"]!;
function report(run: CoreToolRun): CampusDisciplineHandoffResult {
  if (!run.ok) throw new Error(JSON.stringify({ checked: run.checked, preview: run.preview, applied: run.applied }));
  return (run.preview?.report as readonly { readonly value: CampusDisciplineHandoffResult }[])[0]!.value;
}

test("scopes the real Showcase studio zone and hall routes without converting the yard or a tray into thermal inputs", async () => {
  const model = createShowcaseDemoModel("synthetic-showcase-discipline");
  const run = (source = example) => runScriptThroughCoreTools(model, source, { repoRoot, apply: true, acceptReports: true });
  const checked = await run();
  expect(report(checked)).toMatchObject({ state: "reviewed", source: { modelId: model.modelId, revision: model.revision }, scope: "selected_native_plan_anchors", buildings: [
    { buildingId: "data-hall", footprintId: "slab-dh-l1", levels: [{ id: "L1", storeyKey: "data-hall:L1" }],
      spaces: [{ id: "sp-214", state: "in_scope" }, { id: "sp-217", state: "in_scope" }],
      structure: [{ id: "col-dh-D2-DB", state: "in_scope" }], equipment: [{ id: "dc-cdu-1", state: "in_scope" }, { id: "dc-ups-a1", state: "in_scope" }],
      thermalBasis: "not_established", systems: [
        { systemId: "show-hall-supply", state: "partial", domain: "pipe", use: "native_route_only", members: [
          { id: "show-hall-supply-s1", state: "outside_footprint" }, { id: "show-hall-supply-s2", state: "in_scope" }] },
        { systemId: "show-hall-tray", state: "in_scope", domain: "profile", use: "coordination_only" },
      ] },
    { buildingId: "studio", footprintId: "slab-l1-main", levels: [{ id: "L1", storeyKey: "studio:L1" }, { id: "L2", storeyKey: "studio:L2" }],
      structure: [{ id: "col-l1-1", state: "in_scope" }], equipment: [{ id: "rtu-1", levelId: "L2", state: "in_scope" }],
      zones: [{ id: "zone-thermal-rtu1", state: "in_scope", servingEquipmentId: "rtu-1", spaceIds: ["sp-102", "sp-103", "sp-104", "sp-105"] }],
      thermalBasis: "named_zone_relationships", systems: [{ systemId: "sys-sa", state: "in_scope", domain: "duct" }] },
  ] });
  expect(checked.model).toEqual(model);
  expect(checked.applied).toBeNull();
  const wrongBuilding = example.replace('equipmentIds: ["rtu-1"]', 'equipmentIds: []').replace('"dc-cdu-1", "dc-ups-a1"', '"dc-cdu-1", "dc-ups-a1", "rtu-1"').replace('slabId: "slab-dh-l1", levelIds: ["L1"]', 'slabId: "slab-dh-l1", levelIds: ["L1", "L2"]');
  expect(report(await run(wrongBuilding))).toMatchObject({ state: "reviewed", buildings: [
    { equipment: [{ id: "dc-cdu-1" }, { id: "dc-ups-a1" }, { id: "rtu-1", state: "outside_footprint", levelId: "L2" }] },
    { zones: [{ id: "zone-thermal-rtu1", state: "dependency_not_checked" }], thermalBasis: "not_established" },
  ] });
  const wrongSystem = example.replaceAll('"sa-main-s3"', '"show-hall-supply-s3"');
  expect(report(await run(wrongSystem))).toMatchObject({ state: "reviewed", buildings: [ {}, { systems: [{ state: "partial", members: [
    { id: "show-hall-supply-s3", state: "other_system" }] }] }] });
  const stale = example.replace('datumLevelId: "L1",', 'datumLevelId: "L1", expected: { modelId: "synthetic-showcase-discipline", revision: 1 },');
  expect(report(await run(stale))).toMatchObject({ state: "not_checked", reason: expect.stringMatching(/saved campus changed/) });
  const hidden = example.replace('"rtu-1", "zone-thermal-rtu1", "sys-sa"', '"rtu-1", "sys-sa"');
  expect(report(await run(hidden))).toMatchObject({ state: "reviewed", buildings: [{}, { thermalBasis: "not_established", zones: [{ state: "unread" }] }] });
}, 120_000);
