/** @jest-environment node */
import {
  executeCommand,
  type Command,
  asElementId,
  asRevision,
  DEFAULT_SETTINGS,
  type Level,
  type ModelState,
} from "@permitzip/bim-kernel";
import { exportIfc, importIfc } from "@permitzip/bim-ifc";
import { PackSet, withPackSet } from "@permitzip/bim-pack";
import {
  RC_COMMAND,
  RC_PACK,
  REBAR_SHAPE_CODES,
  buildBbsSchedule,
  rebarSetRecord,
  summarizeRebarSet,
  type RebarSetSpec,
} from "../src";

const level: Level = { id: asElementId("lv"), kind: "level", version: 1, authoredRev: {}, name: "Level 1", elevationMm: 0 };
const base: ModelState = {
  modelId: "rc-layout",
  revision: asRevision(0),
  elements: { lv: level },
  connections: [],
  settings: DEFAULT_SETTINGS,
};
const packs = PackSet.create([RC_PACK]);
const project = { id: "rc", name: "RC" };
const origin = { x: 0, y: 0, z: 0 };
const spec: RebarSetSpec = {
  id: "bar",
  levelId: "lv",
  barMark: "M1",
  shapeCode: "51",
  diameterMm: 12,
  steelGrade: "B500B",
  barSurface: "TEXTURED",
  layer: "T2",
  coverMm: 40,
  count: 3,
  spacingMm: 180,
  dims: { A: 1800, B: 1200, C: 500, D: 400, E: 300, angleDeg: 62 },
  frame: {
    originMm: { x: 70, y: 80, z: 100 },
    uAxis: { ...origin, z: 1 },
    vAxis: { ...origin, x: 1 },
    distributionAxis: { ...origin, y: 1 },
  },
};
function read(text: string): ModelState {
  const { records } = importIfc(text, {
    model: base,
    sourceId: "m",
    label: "RC",
    referenceId: "link",
    sourceKey: "m",
    disciplines: ["structure"],
  });
  return { ...base, elements: { lv: level, ...Object.fromEntries(records.map((r) => [r.id, r])) } };
}
const write = (model: ModelState) => exportIfc({ model, project, timeStamp: "2026-12-01T00:00:00Z" }).text;

it.each(REBAR_SHAPE_CODES)("retains one uniform cut for three translated bars through two cycles of shape %s", (shapeCode) =>
  withPackSet(packs, () => {
    const custom = shapeCode === "99";
    const bar = rebarSetRecord({
      ...spec,
      shapeCode,
      diameterMm: custom ? 16 : 12,
      inverted: shapeCode !== "51" && !custom,
      dims: custom
        ? { closed: true, pointsMm: [origin, { ...origin, x: 1200 }, { x: 1200, y: 600, z: 30 }, { x: 0, y: 600, z: 30 }] }
        : spec.dims,
    });
    let model: ModelState = { ...base, elements: { lv: level, bar } };
    const expected = buildBbsSchedule(model.elements).rows[0]!;
    for (let cycle = 0; cycle < 2; cycle++) {
      model = read(write(model));
      const row = buildBbsSchedule(model.elements).rows[0]!;
      expect(row).toMatchObject({
        shapeCode,
        inverted: expected.inverted,
        bs8666CutLengthMm: expected.bs8666CutLengthMm,
        barCount: 3,
      });
      expect(row.cuts).toHaveLength(1);
      expect(row.cuts[0]!.lengthMm).toBeCloseTo(expected.cuts[0]!.lengthMm, 3);
    }
  }),
);

it("keeps a genuine step and lengths across a rounding boundary separate regardless of order", () => {
  const disk = (x: number) => ({ pointsMm: [origin, { ...origin, x }], radiusMm: 6 });
  const a = disk(1000),
    b = disk(1000 + 1.5e-12),
    c = disk(1000.000001);
  for (const paths of [
    [a, b, c],
    [c, b, a],
  ]) {
    const result = summarizeRebarSet(spec, paths);
    expect(result.uniformCutLengthMm).toBeNull();
    expect(result.cuts).toHaveLength(3);
    expect(result.cuts.map((r) => r.bs8666CutLengthMm).sort()).toEqual([1000, 1025, 1025]);
  }
});

it("withholds sets with a non-boolean inversion flag", () =>
  withPackSet(packs, () => {
    const text = write({ ...base, elements: { lv: level, bar: rebarSetRecord(spec) } });
    const bad = text.replace(/'rc.inverted',\$,IFCBOOLEAN\(\.F\.\)/, "'rc.inverted',$,IFCTEXT('yes')");
    expect(bad).not.toEqual(text);
    expect(buildBbsSchedule(read(bad).elements).rows).toHaveLength(0);
  }));

it("retains stepped suffixes, omissions, layer overrides and extra bars through a rename and two saves", () =>
  withPackSet(packs, () => {
    const bar = rebarSetRecord({
      ...spec,
      shapeCode: "00",
      dims: { A: 1200 },
      dimsEnd: { A: 2400 },
      count: 4,
      barOverrides: [
        { index: 1, layer: "B1" },
        { index: 2, omitted: true },
      ],
      extraBars: [{ id: "extra", layer: "NF1", offsetMm: { x: 50, y: 0, z: 100 } }],
    });
    const text = write({ ...base, elements: { lv: level, bar } });
    const model = read(text);
    const row = buildBbsSchedule(model.elements).rows[0]!;
    expect(row.cuts.map((c) => [c.label, c.layer, c.lengthMm])).toEqual([
      ["M1a", "T2", 1200],
      ["M1b", "B1", 1600],
      ["M1d", "T2", 2400],
      ["M1", "NF1", 1200],
    ]);
    const renamed = executeCommand(model, {
      type: RC_COMMAND.updateRebarSet,
      id: row.elementId,
      barMark: "M2",
      layer: "B2",
    } as unknown as Command);
    if (!renamed.ok) throw Error(renamed.error.message);
    expect(buildBbsSchedule(read(write(renamed.model)).elements).rows[0]!.cuts.map((c) => [c.label, c.layer])).toEqual([
      ["M2a", "B2"],
      ["M2b", "B1"],
      ["M2d", "B2"],
      ["M2", "NF1"],
    ]);
    for (const corrupt of [
      "123",
      "'bad'",
      "'[]'",
      "'[[1]]'",
      '\'[["a",null,1200],["b",null,1601],["d",null,2400],["",null,1200]]\'',
    ]) {
      const value = corrupt === "123" ? "IFCREAL(123.)" : "IFCTEXT(" + corrupt + ")";
      const altered = text.replace(/'rc.cut_layout_v1',\$,IFC\w+\('[^']*'\)/, "'rc.cut_layout_v1',$," + value);
      expect(altered).not.toEqual(text);
      expect(buildBbsSchedule(read(altered).elements).rows).toHaveLength(0);
    }
  }));
