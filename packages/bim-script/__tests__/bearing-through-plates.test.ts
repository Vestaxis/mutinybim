/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
/**
 * Wood framing: what carries a rafter on a stud wall's plates, and a brace cut between two trusses. The gravity load
 * path and the bearing checks must give one answer, and a member that truly stops short is still an error.
 */
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { DEFAULT_SETTINGS, executeCommand, withUpgradePolicy, type Command, type ModelState, type Revision } from "@permitzip/bim-kernel";
import { structuralLoadPath } from "@permitzip/bim-pack-structural";
import { building, checks, defineScript, equipment, parts, runScript, sliceModel, units, type ClashReport, type ScriptContext } from "@permitzip/bim-script";
import { serverProtocol } from "@permitzip/bim-sync";

installFirstPartyAddOns();
const { ft, in: inch, mm } = units;
/** Top of the upper plate, inches. */
const PLATE_TOP = 96;
/** A 2x12 on a 4:12 slope, measured straight down. */
const RAFTER = 11.25 / Math.cos(Math.atan(1 / 3));
const wood = { "material.id": "wood" };

interface Levels { readonly l1: string; readonly l2: string }

async function frame(build: (ctx: ScriptContext, l: Levels) => void) {
  const script = defineScript({
    kind: "layout", parameters: {}, reads: { all: true },
    run(ctx) {
      const l1 = building.level(ctx, { name: "Level 1", elevation: ft(0) });
      const l2 = building.level(ctx, { name: "Plate", elevation: inch(PLATE_TOP) });
      build(ctx, { l1, l2 });
      ctx.report("structure", checks.clashReport(ctx, { types: ["structure"], detail: "full", maxFindings: 100 }));
    },
  });
  let model: ModelState = { modelId: "plates", revision: 0 as Revision, elements: {}, connections: [], settings: DEFAULT_SETTINGS };
  const slice = sliceModel(model, script.manifest.reads, [], serverProtocol().features);
  const output = await withUpgradePolicy(() => true, () => runScript(script, { slice, values: {}, scriptHash: "sha256:plates" }));
  if (output.kind !== "edits") throw new Error("The script made no edits");
  withUpgradePolicy(() => true, () => {
    for (const cmd of output.batches as readonly Command[]) {
      const done = executeCommand(model, cmd);
      if (!done.ok) throw new Error(done.error.message);
      model = done.model;
    }
  });
  const marks = new Map(Object.values(model.elements).map((el) => [el.id as string, String((el as { values?: { mark?: unknown } }).values?.mark ?? el.id)]));
  const found = output.report?.find((r) => r.label === "structure")?.value as ClashReport;
  const path = structuralLoadPath(model);
  return {
    /** The notes on a plate: ends on it that are between studs. */
    notes: (mark: string) => (found.findings ?? []).filter((f) => f.severity === "info" && f.message.includes(mark)).map((f) => f.message),
    /** What the checks say of a mark's start, as "severity rule: message". */
    says: (mark: string) => (found.findings ?? []).filter((f) => f.message.includes(mark) && f.message.includes("start")).map((f) => `${f.severity} ${f.rule}: ${f.message}`),
    /** The mark of the column the load path gives a beam's start to. */
    carriedBy: (mark: string) => {
      const beam = path.beams.find((b) => marks.get(b.id) === mark);
      if (!beam) throw new Error(`no ${mark}`);
      return beam.startColumnId === null ? null : marks.get(beam.startColumnId);
    },
  };
}

/** 2x4 studs 12 in. on centre along x, centred on y = 1.75 in., under `plates` 2x4 plates to `PLATE_TOP`. */
function studWall(ctx: ScriptContext, l: Levels, plates = 2, studTop = PLATE_TOP - 3, groups?: readonly string[], removed = -1): void {
  const valuesFor = (group?: string) => group ? { ...wood, "struct.separation_group": group } : wood;
  for (let i = 0; i < 7; i++) {
    building.column(ctx, { level: l.l1, at: { x: inch(i * 12), y: inch(1.75) }, width: inch(1.5), depth: inch(3.5), height: inch(studTop), columnMaterial: "wood", mark: `ST-${i}`, values: valuesFor(groups?.[2]) });
  }
  for (let k = 0; k < plates; k++) {
    const plate = building.beam(ctx, { level: l.l2, from: { x: inch(-1), y: inch(1.75) }, to: { x: inch(73), y: inch(1.75) }, width: inch(3.5), depth: inch(1.5), baseOffset: inch(-1.5 * k), mark: `PL-${k}`, values: valuesFor(groups?.[k]) });
    if (k === removed) ctx.edit({ type: "set_element_phases", ids: [plate], phaseCreated: "phase-existing", phaseDemolished: "phase-new" });
  }
}

/** A member over stud ST-3, from `y` (the wall's outer face is y = 0) into the room, its underside `gap` above the plate at its start. */
function over(ctx: ScriptContext, l: Levels, mark: string, y: number, gap: number, opts: { slope?: number; width?: number; depth?: number; group?: string } = {}): void {
  const { slope = 0, width = 1.5, depth = RAFTER } = opts;
  building.beam(ctx, { level: l.l2, from: { x: inch(36), y: inch(y) }, to: { x: inch(36), y: inch(y + 120) }, width: inch(width), depth: inch(depth), startOffset: inch(depth + gap), endOffset: inch(depth + gap + slope * 120), mark, values: opts.group ? { ...wood, "struct.separation_group": opts.group } : wood });
}

/**
 * LVL-1 over ST-3 through 38 mm plates, with the space (mm) under the LVL, under each plate in turn and so above the
 * stud. Below zero, they overlap. The plate `without` isn't built; the one `separate` belongs to another structure.
 */
const stacked = (spaces: readonly number[], opts: { without?: number; separate?: number } = {}) =>
  frame((ctx, l) => {
    let z = 0;
    spaces.slice(0, -1).forEach((space, k) => {
      z -= space;
      const values = { ...wood, "struct.separation_group": k === opts.separate ? "B" : "A" };
      if (k !== opts.without) building.beam(ctx, { level: l.l2, from: { x: inch(-1), y: inch(1.75) }, to: { x: inch(73), y: inch(1.75) }, width: inch(3.5), depth: mm(38), baseOffset: mm(z), mark: `PL-${k}`, values });
      z -= 38;
    });
    const height = mm(PLATE_TOP * 25.4 + z - (spaces.at(-1) ?? 0));
    building.column(ctx, { level: l.l1, at: { x: inch(36), y: inch(1.75) }, width: inch(1.5), depth: inch(3.5), height, columnMaterial: "wood", mark: "ST-3", values: { ...wood, "struct.separation_group": "A" } });
    over(ctx, l, "LVL-1", -1.25, 0, { width: 3.5, depth: 11.875, group: "A" });
  });

/** Two trusses as parts classed as structure: a 1.5 in. thick web at each end of a 22.5 in. brace. */
function trussWebs(ctx: ScriptContext, l: Levels): void {
  const web = parts.part("Truss web", { type: "2 x 4", category: "generic", hosting: "free" });
  web.box({ length: inch(1.5), width: inch(3.5), height: inch(PLATE_TOP + 12) });
  ctx.edit({ type: "save_part_types", label: "Truss web", types: [{ typeId: "test.web", definition: web.build() }] });
  const placed = ([["TR-1", -0.75], ["TR-2", 23.25]] as const).map(([mark, x]) => equipment.place(ctx, { level: l.l1, type: "test.web", at: { x: inch(x), y: inch(0) }, mark }).id);
  equipment.setClass(ctx, { parts: placed, classId: "struct.framing_part" });
}

describe("a rafter or beam on a stud wall's plates", () => {
  it("is carried through both plates by the stud under it when its slope lifts its end off the plate", async () => {
    // The slope runs down into the room: 1 3/4 in. clear at the end, touching at the plate's inner edge.
    const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l); over(ctx, l, "RF-1", -1.75, 1.75, { slope: -1 / 3 }); });
    expect(says("RF-1")).toEqual([]);
    expect(carriedBy("RF-1")).toBe("ST-3");
  });

  it("is carried the same way when it is level and runs a little past the plate", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l); over(ctx, l, "LVL-1", -1.25, 0, { width: 3.5, depth: 11.875 }); });
    expect(says("LVL-1")).toEqual([]);
    expect(carriedBy("LVL-1")).toBe("ST-3");
  });

  it.each([
    ["all in A", ["A", "A", "A"], -1, "ST-3"],
    ["both plates separate", ["B", "B", "A"], -1, null],
    ["upper plate separate", ["B", "A", "A"], -1, null],
    ["lower plate separate", ["A", "B", "A"], -1, null],
    ["unmarked upper plate above a separate plate", ["", "B", "A"], -1, null],
    ["stud separate", ["A", "A", "B"], -1, null],
    ["lower plate demolished", ["A", "A", "A"], 1, null],
  ] as const)("counts only supports that stand together: %s", async (_, groups, removed, expected) => {
    const { says, carriedBy } = await frame((ctx, l) => {
      studWall(ctx, l, 2, PLATE_TOP - 3, groups, removed);
      over(ctx, l, "LVL-1", -1.25, 0, { width: 3.5, depth: 11.875, group: "A" });
    });
    expect(carriedBy("LVL-1")).toBe(expected);
    if (expected) expect(says("LVL-1")).toEqual([]);
    else expect(says("LVL-1").join(" ")).not.toContain("the load path counts it");
  });

  it.each([
    ["sizes rounded to whole millimetres", [0.4, 0, 0.3]],
    ["a stud 0.06 mm short", [0, 0, 0.06]],
    ["a stud 1 mm short", [0, 0, 1]],
    ["plates 0.06 mm apart", [0, 0.06, 0]],
    ["plates 1 mm apart", [0, 1, 0]],
    ["1 mm at every step", [1, 1, 1]],
    ["small overlaps", [-0.4, -0.06, -3]],
    ["a gap over an overlap", [0.3, 1, -1]],
    ["twenty plates, each 2.5 mm above the next", Array.from({ length: 21 }, () => 2.5)],
  ])("still lands on the stud with %s", async (_, spaces) => {
    const { says, carriedBy } = await stacked(spaces);
    expect(carriedBy("LVL-1")).toBe("ST-3");
    expect(says("LVL-1")).toEqual([]);
  });

  it.each([
    ["above the stud", [0, 0, 6.35], "ST-3 stops 0.25\" short of PL-1"],
    ["between the plates", [0, 6.35, 0], "PL-1 stops 0.25\" short of PL-0"],
  ])("reports a real 1/4 in. gap %s, and gives the stud no load", async (_, spaces, gap) => {
    const { says, carriedBy } = await stacked(spaces);
    expect(carriedBy("LVL-1")).toBeNull();
    expect(says("LVL-1")).toEqual([`error struct.bearing_length: ${gap}, the plate under LVL-1 at its start: it doesn't carry that end`]);
  });

  it("still counts a beam end 1/4 in. above its plate: the checks read up to seat_gap_in (1 in.) there as a bearing pad", async () => {
    const { says, carriedBy } = await stacked([6.35, 0, 0]);
    expect(carriedBy("LVL-1")).toBe("ST-3");
    expect(says("LVL-1")).toEqual([]);
  });

  it.each(["without", "separate"] as const)("can't make up a whole plate from small gaps: twenty plates %s one", async (how) => {
    const { says, carriedBy } = await stacked(Array.from({ length: 21 }, () => 2.5), { [how]: 10 });
    expect(carriedBy("LVL-1")).toBeNull();
    expect(says("LVL-1")).toHaveLength(1);
  });

  it.each([0, 1, 6.35])("doesn't reach past a separate plate %s mm below it to the plate under that", async (space) => {
    const { says, carriedBy } = await stacked([space, 0, 0], { separate: 0 });
    expect(carriedBy("LVL-1")).toBeNull();
    expect(says("LVL-1")).toEqual([expect.stringContaining("stops too low to carry it: the load path gives it no load")]);
  });

  it("isn't carried when the plates go before the stud is built, though the beam stands with each", async () => {
    const { says, carriedBy } = await frame((ctx, l) => {
      studWall(ctx, l);
      over(ctx, l, "LVL-1", -1.25, 0, { width: 3.5, depth: 11.875 });
      const ids = (mark: RegExp) => [...ctx.model.ofKind("beam"), ...ctx.model.ofKind("column")].filter((el) => mark.test(String(el.values?.mark))).map((el) => el.id);
      building.setPhases(ctx, ids(/^LVL/), { created: "phase-existing" });
      building.setPhases(ctx, ids(/^PL/), { created: "phase-existing", demolished: "phase-new" });
      building.setPhases(ctx, ids(/^ST/), { created: "phase-new" });
    });
    expect(carriedBy("LVL-1")).toBeNull();
    expect(says("LVL-1")).toEqual(["warning struct.beam_end_unsupported: LVL-1's start rests on PL-0, but nothing carries PL-0 within 4'-0\" of it"]);
  });

  it("keeps the stud as the support of an end that sits squarely on the plate", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l); over(ctx, l, "RF-1", 0, 0, { slope: 1 / 3 }); });
    expect(says("RF-1")).toEqual([]);
    expect(carriedBy("RF-1")).toBe("ST-3");
  });

  it("is still an error, naming the plate, when it clears the plate all the way across", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l); over(ctx, l, "RF-1", 0, 1.5); });
    expect(says("RF-1")).toEqual(['error struct.bearing_length: RF-1 stops 1.5" short of PL-0 at its start: the load path counts it, but nothing carries it']);
    expect(carriedBy("RF-1")).toBe("ST-3");
  });

  it("is still an error, and gets no support, when it clears the plate by more than the load path allows", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l); over(ctx, l, "RF-1", 0, 4); });
    expect(says("RF-1")).toEqual([expect.stringMatching(/^error struct\.bearing_length: ST-3 is 7" from RF-1 at its start but stops too low to carry it: the load path gives it no load$/)]);
    expect(carriedBy("RF-1")).toBeNull();
  });

  it("is still an error when nothing fills the gap down to the stud", async () => {
    for (const [plates, studTop, words] of [[0, PLATE_TOP - 3, /^error struct\.bearing_length: ST-3 is .+ from RF-1 at its start but stops too low to carry it/], [2, PLATE_TOP - 6, /^error struct\.bearing_length: ST-3 stops 3" short of PL-1, the plate under RF-1 at its start/]] as const) {
      const { says, carriedBy } = await frame((ctx, l) => { studWall(ctx, l, plates, studTop); over(ctx, l, "RF-1", -1.75, 1.75, { slope: -1 / 3 }); });
      expect(says("RF-1")).toEqual([expect.stringMatching(words)]);
      expect(carriedBy("RF-1")).toBeNull();
    }
  });
});

/** Double 2x4 plates, unless said otherwise, on studs centred at `studs` (inches), each `[x, inches short of the plate, separation group]`. */
function plateOn(ctx: ScriptContext, l: Levels, studs: readonly (readonly [number, number?, string?])[], plates = 2): void {
  for (let k = 0; k < plates; k++) building.beam(ctx, { level: l.l2, from: { x: inch(-1), y: inch(1.75) }, to: { x: inch(121), y: inch(1.75) }, width: inch(3.5), depth: inch(1.5), baseOffset: inch(-1.5 * k), mark: `PL-${k}`, values: wood });
  for (const [x, short = 0, group] of studs) building.column(ctx, { level: l.l1, at: { x: inch(x), y: inch(1.75) }, width: inch(1.5), depth: inch(3.5), height: inch(PLATE_TOP - 1.5 * plates - short), columnMaterial: "wood", mark: `ST-${x}`, values: group ? { ...wood, "struct.separation_group": group } : wood });
}

/** S-535's two ends: squarely on the plate, and past it with the slope lifting it to the plate's inner edge. */
const ENDS = [["squarely on the plate", 0, 0, 1 / 3], ["lifted by its slope", -1.75, 1.75, -1 / 3]] as const;

describe.each(ENDS)("what carries the plate under a rafter end %s", (_, y, gap, slope) => {
  const rafter = (ctx: ScriptContext, l: Levels) => over(ctx, l, "RF-1", y, gap, { slope });

  it("reports nothing between two studs of an ordinary wall, and gives neither the load", async () => {
    const { says, notes, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[28], [44]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual([]);
    expect(notes("PL-0")).toEqual([]);
    expect(carriedBy("RF-1")).toBeNull();
  });

  it("warns when the left stud is demolished before the right stud stands", async () => {
    const { says, notes } = await frame((ctx, l) => {
      plateOn(ctx, l, [[28], [44]]);
      rafter(ctx, l);
      building.setPhases(ctx, ctx.model.ofKind("beam").map((beam) => beam.id), { created: "phase-existing" });
      for (const stud of ctx.model.ofKind("column")) {
        building.setPhases(ctx, [stud.id], stud.values?.mark === "ST-28" ? { created: "phase-existing", demolished: "phase-new" } : { created: "phase-new" });
      }
    });
    expect(says("RF-1")).toEqual([expect.stringContaining("warning struct.beam_end_unsupported")]);
    expect(notes("PL-0")).toEqual([]);
  });

  it("does not use a neutral plate to pair studs in separate structures", async () => {
    const { says } = await frame((ctx, l) => { plateOn(ctx, l, [[28, 0, "A"], [44, 0, "B"]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual([expect.stringContaining("warning struct.beam_end_unsupported")]);
  });

  it("keeps the warning when two nearby studs leave the load path unresolved", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[33, 0, "A"], [39, 0, "B"]]); rafter(ctx, l); });
    expect(carriedBy("RF-1")).toBeNull();
    expect(says("RF-1")).toEqual([expect.stringContaining("warning struct.beam_end_unsupported")]);
  });

  it("still counts a stud just beside the end when the stud on the other side is another structure's", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[33, 0, "A"], [44, 0, "B"]]); rafter(ctx, l); });
    expect(carriedBy("RF-1")).toBe("ST-33");
    expect(says("RF-1")).toEqual([]);
  });

  it("measures the compatible pair even with a nearer stud in another structure", async () => {
    const { says, notes } = await frame((ctx, l) => { plateOn(ctx, l, [[20, 0, "A"], [28, 0, "B"], [44, 0, "A"]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual([]);
    expect(notes("PL-0")).toEqual([expect.stringContaining("between supports up to 2'-0\" apart")]);
  });

  it("names the plate and the stud when that stud is 1/4 in. short, though its neighbours carry the plate", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[24], [36, 0.25], [48]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual(["error struct.bearing_length: ST-36 stops 0.25\" short of PL-1, the plate under RF-1 at its start: it doesn't carry that end"]);
    expect(carriedBy("RF-1")).toBeNull();
  });

  it("names the plate and the one stud that carries it when the other side is open", async () => {
    const { says } = await frame((ctx, l) => { plateOn(ctx, l, [[24]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual(["warning struct.beam_end_unsupported: RF-1's start rests on PL-0, which only ST-24 carries: nothing is under it on the other side within 4'-0\""]);
  });

  it("keeps the open-side warning when a nearby stud stands past the end of the plate", async () => {
    // The plate starts at -1 in. A 1.5 in stud centred at -3 in leaves 1.25 in of air.
    const { says, notes } = await frame((ctx, l) => { plateOn(ctx, l, [[-3], [48]]); rafter(ctx, l); });
    expect(says("RF-1")).toEqual(["warning struct.beam_end_unsupported: RF-1's start rests on PL-0, which only ST-48 carries: nothing is under it on the other side within 4'-0\""]);
    expect(notes("PL-0")).toEqual([]);
  });

  it("still counts a stud just beside the end at the end of a wall", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[33]]); rafter(ctx, l); });
    expect(carriedBy("RF-1")).toBe("ST-33");
    expect(says("RF-1")).toEqual([]);
  });

  it("says so when nothing carries the plate, and doesn't take the next rafter for a support", async () => {
    const { says } = await frame((ctx, l) => {
      plateOn(ctx, l, []);
      rafter(ctx, l);
      for (const x of [24, 48]) building.beam(ctx, { level: l.l2, from: { x: inch(x), y: inch(y) }, to: { x: inch(x), y: inch(y + 120) }, width: inch(1.5), depth: inch(RAFTER), startOffset: inch(RAFTER + gap), endOffset: inch(RAFTER + gap + slope * 120), mark: `N-${x}`, values: wood });
    });
    expect(says("RF-1")).toEqual(["warning struct.beam_end_unsupported: RF-1's start rests on PL-0, but nothing carries PL-0 within 4'-0\" of it"]);
  });

  it("counts a wall under the plate", async () => {
    const { says } = await frame((ctx, l) => {
      plateOn(ctx, l, []);
      building.walls(ctx, { level: l.l1, points: [{ x: inch(-1), y: inch(1.75) }, { x: inch(121), y: inch(1.75) }], thickness: inch(3.5), height: inch(PLATE_TOP - 3) });
      rafter(ctx, l);
    });
    expect(says("RF-1")).toEqual([]);
  });

  it.each([
    ["studs 24 in. apart", 2, [[24], [48]], "2'-0\" apart. Plate"],
    ["a single plate", 1, [[28], [44]], "1'-4\" apart, on one plate. Plate"],
  ] as const)("leaves one note for the engineer, and no warning, with %s", async (_name, plates, studs, words) => {
    const { says, notes } = await frame((ctx, l) => { plateOn(ctx, l, studs, plates); rafter(ctx, l); });
    expect(says("RF-1")).toEqual([]);
    expect(notes("PL-0")).toEqual([`1 beam end rests on PL-0 between supports up to ${words} bending isn't checked`]);
  });
});

it("warns when the stud just beside the end goes as the one on the other side is built", async () => {
  const { says } = await frame((ctx, l) => {
    plateOn(ctx, l, [[33], [44]]);
    over(ctx, l, "RF-1", 0, 0, { slope: 1 / 3 });
    building.setPhases(ctx, ctx.model.ofKind("beam").map((beam) => beam.id), { created: "phase-existing" });
    for (const stud of ctx.model.ofKind("column")) building.setPhases(ctx, [stud.id], stud.values?.mark === "ST-33" ? { created: "phase-existing", demolished: "phase-new" } : { created: "phase-new" });
  });
  expect(says("RF-1")).toEqual([expect.stringContaining("no pair of supports stands together")]);
});

it("reports a gap over the stud of a single plate, which the load path still counts", async () => {
  const { says, carriedBy } = await frame((ctx, l) => { plateOn(ctx, l, [[24], [36, 0.25], [48]], 1); over(ctx, l, "RF-1", 0, 0); });
  expect(carriedBy("RF-1")).toBe("ST-36");
  expect(says("RF-1")).toEqual(["error struct.bearing_length: ST-36 stops 0.25\" short of PL-0, the plate under RF-1 at its start: the load path counts it, but nothing carries the plate there"]);
});

describe("a 2x4 brace between two trusses, over a low wall's stud", () => {
  const brace = (ctx: ScriptContext, l: Levels) => building.beam(ctx, { level: l.l2, from: { x: inch(0), y: inch(0) }, to: { x: inch(22.5), y: inch(0) }, width: inch(1.5), depth: inch(3.5), mark: "BR-1", values: wood });
  const stud = (ctx: ScriptContext, l: Levels, below: number) => building.column(ctx, { level: l.l1, at: { x: inch(1), y: inch(0) }, width: inch(1.5), depth: inch(3.5), height: inch(PLATE_TOP - 3.5 - below), columnMaterial: "wood", mark: "ST-1", values: wood });

  it("isn't given to a stud a foot and more below it", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { stud(ctx, l, 16.5); brace(ctx, l); });
    expect(carriedBy("BR-1")).toBeNull();
    expect(says("BR-1")).toEqual(["warning struct.beam_end_unsupported: BR-1 has no verified support at its start. Check for a missing seat, connection or cantilever."]);
  });

  it.each([16.5, 6])("names the truss it is nailed to, not the stud %s in. below it", async (below) => {
    const { says, carriedBy } = await frame((ctx, l) => { stud(ctx, l, below); trussWebs(ctx, l); brace(ctx, l); });
    expect(carriedBy("BR-1")).toBeNull();
    expect(says("BR-1")).toEqual(["warning struct.beam_end_unsupported: BR-1 has no verified support at its start. Candidate part TR-1 is at its end face. Verify the connection and load path."]);
  });

  it("is still an error when it stops short of a post that was meant for it", async () => {
    const { says, carriedBy } = await frame((ctx, l) => { stud(ctx, l, 6); brace(ctx, l); });
    expect(carriedBy("BR-1")).toBeNull();
    expect(says("BR-1")).toEqual(['error struct.bearing_length: ST-1 is 6" from BR-1 at its start but stops too low to carry it: the load path gives it no load']);
  });
});

describe("a beam framed into a deeper girder over a column", () => {
  it("is carried through the girder by the column under it, as before", async () => {
    const { carriedBy } = await frame((ctx, l) => {
      building.column(ctx, { level: l.l1, at: { x: inch(0), y: inch(0) }, width: inch(5.5), depth: inch(5.5), height: inch(PLATE_TOP - 18), columnMaterial: "wood", mark: "PO-1", values: wood });
      building.beam(ctx, { level: l.l2, from: { x: inch(-60), y: inch(0) }, to: { x: inch(60), y: inch(0) }, width: inch(5.5), depth: inch(18), mark: "GI-1", values: wood });
      building.beam(ctx, { level: l.l2, from: { x: inch(0), y: inch(0) }, to: { x: inch(0), y: inch(120) }, width: inch(3.5), depth: inch(9.5), mark: "BM-1", values: wood });
    });
    expect(carriedBy("BM-1")).toBe("PO-1");
  });

  it.each([[10, "PO-1"], [40, null]] as const)("goes by a precast girder's own width: an end %s in. from its centerline", async (y, column) => {
    const { carriedBy } = await frame((ctx, l) => {
      building.column(ctx, { level: l.l1, at: { x: inch(0), y: inch(0) }, width: inch(12), depth: inch(12), height: inch(PLATE_TOP - 24), columnMaterial: "concrete", mark: "PO-1" });
      building.beam(ctx, { level: l.l2, from: { x: inch(-60), y: inch(0) }, to: { x: inch(60), y: inch(0) }, section: "RB36/24", mark: "GI-1" });
      building.beam(ctx, { level: l.l2, from: { x: inch(0), y: inch(y) }, to: { x: inch(0), y: inch(y + 120) }, width: inch(3.5), depth: inch(9.5), mark: "BM-1", values: wood });
    });
    expect(carriedBy("BM-1")).toBe(column);
  });

  it("is found through a stack of thirty beams crossing at one point, each a little deeper than the last", async () => {
    // Followed along every path instead of once each, this is 2^30 paths.
    const { carriedBy } = await frame((ctx, l) => {
      building.column(ctx, { level: l.l1, at: { x: inch(0), y: inch(0) }, width: inch(5.5), depth: inch(5.5), height: inch(PLATE_TOP - 40), columnMaterial: "wood", mark: "PO-1", values: wood });
      for (let i = 0; i < 30; i++) {
        const [x, y] = [60 * Math.cos((i * Math.PI) / 30), 60 * Math.sin((i * Math.PI) / 30)];
        building.beam(ctx, { level: l.l2, from: { x: inch(-x), y: inch(-y) }, to: { x: inch(x), y: inch(y) }, width: inch(3.5), depth: inch(11 + i), mark: `X-${i}`, values: wood });
      }
      building.beam(ctx, { level: l.l2, from: { x: inch(0), y: inch(0) }, to: { x: inch(0), y: inch(120) }, width: inch(3.5), depth: inch(9.5), mark: "BM-1", values: wood });
    });
    expect(carriedBy("BM-1")).toBe("PO-1");
  }, 60_000);
});
