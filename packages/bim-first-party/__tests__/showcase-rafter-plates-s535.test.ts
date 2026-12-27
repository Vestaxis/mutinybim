/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
/** Showcase S-535: R-1 comes down through the plates on the stud under each end, R-2 rests between two studs, and nothing is reported until something moves. */
import { buildSheetSceneFor, sceneToSvg, sheetProof, type ModelState } from "@permitzip/bim-kernel";
import { withModelStatePacks } from "@permitzip/bim-kernel/packs";
import { DEFAULT_LINT_CONFIG, LintEngine } from "@permitzip/bim-lint";
import { structuralLoadPath } from "@permitzip/bim-pack-structural";
import { createShowcaseDemoModel } from "../src/seed";
import { RAFTER_PLATES_IDS, RAFTER_PLATES_SHEET } from "../src/seed/showcase-rafter-plates";

const model: ModelState = createShowcaseDemoModel("showcase-s535");
const mine = new Set<string>(Object.values(RAFTER_PLATES_IDS).flat());
const [first] = RAFTER_PLATES_IDS.rafters;

const findings = (m: ModelState) => withModelStatePacks(m, () => {
  const engine = new LintEngine();
  engine.build(m, []);
  return engine.check({ config: DEFAULT_LINT_CONFIG }).filter((f) => f.elementIds.some((id) => mine.has(id))).map((f) => `${f.rule}: ${f.message}`);
});

it("gives each rafter end to the stud the note names", () => {
  const path = structuralLoadPath(model);
  const studs = path.beams.filter((b) => (RAFTER_PLATES_IDS.rafters as readonly string[]).includes(b.id)).map((b) => [b.id, b.startColumnId, b.endColumnId]).sort();
  expect(studs).toEqual([
    ["s535-rafter-1", "s535-stud-low-1", "s535-stud-high-1"],
    ["s535-rafter-2", null, null],
  ]);
  expect(path.unsupportedBeamEnds.filter((u) => mine.has(u.beamId)).map((u) => [u.beamId, u.end])).toEqual([["s535-rafter-2", "start"], ["s535-rafter-2", "end"]]);
});

it("reports nothing as drawn, and both ends of a rafter raised off the plates", () => {
  expect(findings(model)).toEqual([]);
  const rafter = model.elements[first];
  if (rafter?.kind !== "beam" || rafter.placement?.kind !== "line") throw new Error("The rafter is missing");
  const placement = { ...rafter.placement, startOffsetMm: rafter.placement.startOffsetMm + 100, endOffsetMm: rafter.placement.endOffsetMm + 100 };
  const raised = findings({ ...model, elements: { ...model.elements, [first]: { ...rafter, placement } } });
  expect(raised).toHaveLength(2);
  for (const said of raised) expect(said).toMatch(/^struct\.bearing_length: S[LH]-2 is .+ from R-1 at its (start|end) but stops too low to carry it/);
});

it("names the plate and the stud where a stud is short, and the plate where one side of an end has no stud", () => {
  const short = ["s535-stud-low-1", "s535-stud-high-1"].map((id) => {
    const stud = model.elements[id];
    if (stud?.kind !== "column" || stud.height === undefined) throw new Error("The stud is missing");
    return [id, { ...stud, height: stud.height - 6.35 }] as const;
  });
  expect(findings({ ...model, elements: { ...model.elements, ...Object.fromEntries(short) } }).sort()).toEqual([
    "struct.bearing_length: SH-2 stops 0.25\" short of PH-1, the plate under R-1 at its end: it doesn't carry that end",
    "struct.bearing_length: SL-2 stops 0.25\" short of PL-1, the plate under R-1 at its start: it doesn't carry that end",
  ]);
  const { "s535-stud-low-3": _low, "s535-stud-high-3": _high, ...open } = model.elements;
  const said = findings({ ...model, elements: open });
  for (const [end, plate, stud] of [["start", "PL-2", "SL-3"], ["end", "PH-2", "SH-3"]]) expect(said).toContain(`struct.beam_end_unsupported: R-2's ${end} rests on ${plate}, which only ${stud} carries: nothing is under it on the other side within 4'-0\"`);
});

it("prints S-535 with its marks and no layout finding", () => {
  const page = sceneToSvg(buildSheetSceneFor(model, RAFTER_PLATES_SHEET, { projectName: "Showcase" }));
  for (const text of ["R-1", "R-2", "SL-2", "SH-2", "PL-2", "PH-2", "SECTION ALONG RAFTER R-1", "R-1 ON THE HIGH PLATES"]) expect(page).toContain(text);
  expect(sheetProof(model, RAFTER_PLATES_SHEET, { projectName: "Showcase" }).findings).toEqual([]);
});
