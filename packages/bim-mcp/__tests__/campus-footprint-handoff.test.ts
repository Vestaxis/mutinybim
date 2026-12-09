/** @jest-environment node */
import { resolve } from "node:path";
import { createShowcaseDemoModel } from "@permitzip/bim-first-party/seed";
import { asRevision, DEFAULT_SETTINGS, executeCommand, type Command, type ModelState } from "@permitzip/bim-kernel";
import { KIT_EXAMPLE_SOURCES, type CampusFootprintReviewResult } from "@permitzip/bim-script";
import { runScriptThroughCoreTools, type CoreToolRun } from "../src/examples";

const repoRoot = resolve(__dirname, "../../..");
const example = KIT_EXAMPLE_SOURCES["campus-footprint-handoff"]!;
function report(run: CoreToolRun) {
  if (!run.ok) throw new Error(JSON.stringify({ checked: run.checked, preview: run.preview, applied: run.applied }));
  return (run.preview?.report as readonly { readonly value: unknown }[])[0]!.value;
}
const apply = (model: ModelState, command: Command): ModelState => {
  const result = executeCommand(model, command);
  if (!result.ok) throw new Error(result.error.message);
  return { ...result.model, revision: asRevision(model.revision + 1) };
};

test("reuses actual Showcase studio and hall footprints on a clean shared datum without editing the flagship", async () => {
  const source = createShowcaseDemoModel("synthetic-showcase-campus");
  const read = await runScriptThroughCoreTools(source, example, { repoRoot, apply: true, acceptReports: true });
  const handoff = report(read) as CampusFootprintReviewResult;
  expect(handoff).toMatchObject({ state: "reviewed", source: { modelId: source.modelId, revision: source.revision }, datumLevelId: "L1",
    elevation: { kind: "length", value: 0 }, footprints: [
      { buildingId: "data-hall", slabId: "slab-dh-l1", nativeLevelId: "L1", buildingStoreyKey: "data-hall:L1" },
      { buildingId: "studio", slabId: "slab-l1-main", nativeLevelId: "L1", buildingStoreyKey: "studio:L1" },
    ] });
  if (handoff.state !== "reviewed") throw new Error(handoff.reason);
  expect(read.model).toEqual(source);
  const target: ModelState = { modelId: "campus-scaffold", revision: asRevision(0), elements: {}, connections: [], settings: DEFAULT_SETTINGS };
  const datum = apply(target, { type: "create_level", levelId: "level-1", name: "Campus shared datum", elevationMm: 125 });
  function input(footprints = handoff.state === "reviewed" ? handoff.footprints : []) {
    return example.replace('const footprints: readonly CampusFootprint[] = [];',
      `const footprints: readonly CampusFootprint[] = ${JSON.stringify(footprints.map(({ buildingId, buildingType, bounds, thickness }) => ({ buildingId, buildingType, bounds, thickness })))};`);
  }
  const scenario = input();
  const options = { repoRoot, apply: true, acceptReports: true };
  const plan = await runScriptThroughCoreTools(datum, scenario, options);
  expect(report(plan)).toMatchObject({ state: "reviewed", snapshot: { modelId: datum.modelId, revision: datum.revision } });
  expect(plan.model).toEqual(datum);
  const run = (saved: ModelState, source = scenario, revision = saved.revision, targetModel = saved.modelId) =>
    runScriptThroughCoreTools(saved, source, { ...options, values: { target_model: targetModel, target_revision: String(revision) } });
  const landed = await run(datum);
  expect(report(landed)).toMatchObject({ state: "staged", buildings: [
    { buildingId: "data-hall", levelId: "campus-data-hall-l1", slabId: "campus-data-hall-slab" },
    { buildingId: "studio", levelId: "campus-studio-l1", slabId: "campus-studio-slab" },
  ] });
  expect(landed.applied).toMatchObject({ status: "saved" });
  for (const { buildingId, slabId } of handoff.footprints) {
    const levelId = `campus-${buildingId}-l1`;
    const old = source.elements[slabId];
    if (old?.kind !== "slab") throw new Error("Missing footprint source");
    expect(landed.model.elements[levelId]).toMatchObject({ kind: "level", elevationMm: 125, buildingStory: true });
    expect(landed.model.elements[`campus-${buildingId}-slab`]).toMatchObject({ kind: "slab", outline: old.outline,
      thickness: old.thickness, placement: { kind: "area", levelId } });
  }
  expect(landed.model.elements["level-1"]).toEqual(datum.elements["level-1"]);
  expect(Object.keys(landed.model.elements)).toHaveLength(5);
  expect(landed.model.connections).toEqual(datum.connections);
  const repeated = await run(landed.model, input([...handoff.footprints].reverse()));
  expect(report(repeated)).toMatchObject({ state: "already_present" });
  expect(repeated.model).toEqual(landed.model);
  expect(repeated.applied).toBeNull();
  const stale = await run(landed.model, scenario, datum.revision);
  expect(report(stale)).toMatchObject({ state: "refused", reason: expect.stringMatching(/saved target changed/) });
  const crossed = await run(datum, input(handoff.footprints.map((row) => ({ ...row, bounds: handoff.footprints[0]!.bounds }))));
  expect(report(crossed)).toMatchObject({ state: "refused", reason: expect.stringMatching(/no plan overlap/) });
  const retitled = await run(landed.model, input(handoff.footprints.map((row, i) => i === 0 ? { ...row, buildingType: "Synthetic records warehouse" } : row)));
  expect(report(retitled)).toMatchObject({ state: "already_present", buildings: [{ buildingType: "Synthetic records warehouse" }, { buildingType: "Design studio" }] });
  const changed = await run(landed.model, input(handoff.footprints.map((row, i) => i === 0 ? { ...row, thickness: { kind: "length", value: 0.30 } } : row)));
  expect(report(changed)).toMatchObject({ state: "refused", ids: ["campus-data-hall-l1", "campus-data-hall-slab"] });
  expect(changed.model).toEqual(landed.model);
}, 120_000);
