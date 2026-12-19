import { executeCommand, withUpgradePolicy, type ModelState } from "@permitzip/bim-kernel";
import { PackSet, runPackCalc, withPackSet } from "@permitzip/bim-pack";
import { measure } from "@permitzip/bim-units";
import { twoLevels } from "../../bim-kernel/__tests__/a13a-fixtures";
import { rc, RC_PACK, RC_PACK_READS, RC_CLASS_SOLIDS, RC_ELEMENT_KINDS, type RcScriptContext } from "../src";

const packs = PackSet.create([RC_PACK]);
const m = (x: number) => measure("length", x, "m");
const x = { x: 1, y: 0, z: 0 }, y = { x: 0, y: 1, z: 0 }, z = { x: 0, y: 0, z: 1 };
const regions = [{ id: "wall", name: "Wall", role: "back_wall", minX: 0, maxX: m(4), minY: 0, maxY: 400,
  baseZ: 0, topZ: m(3), topSlope: { axis: "x", startZ: 3000, endZ: 2500 } }] as const;

function fixture() {
  let model: ModelState = twoLevels("rc-script").head;
  const ctx: RcScriptContext = {
    model: { levels: () => [{ id: "L1", name: "Level 1" }] },
    edit(command) {
      const result = withUpgradePolicy(() => true, () => executeCommand(model, command));
      if (!result.ok) throw new Error(command.type + " " + result.error.message);
      model = result.model;
    },
    read: (id, args) => RC_PACK_READS.find(r => r.id === id)!.run(model, args),
    calc: request => runPackCalc(packs, request),
  };
  const hostId = rc.concreteStructure(ctx, { level: "level 1", name: "Test wall", nominalCover: m(0.04), regions, translucent: true });
  const joint = rc.constructionJoint(ctx, { hostId, regionIds: ["wall"], elevation: 650, baseSlabTopZ: 450 });
  const hole = rc.penetration(ctx, { hostId, regionId: "wall", name: "Pipe", shape: "circle",
    throughAxis: "y", centerU: 2000, centerZ: 1500, diameter: m(0.5) });
  const frame = { origin: { x: 200, y: 80, z: 100 }, uAxis: x, vAxis: z, distributionAxis: z };
  const bars = rc.rebarSet(ctx, { level: "L1", hostId, barMark: "B1", shapeCode: "00", diameter: 16,
    layer: "T2", cover: 40, dims: { A: m(3) }, frame, count: 2, spacing: 180 });
  return { ctx, hostId, joint, hole, bars, frame, head: () => model };
}

it("runs all RC helpers through registered commands, reads and calcs in model units", () => withPackSet(packs, () => {
  const { ctx, hostId, joint, hole, bars, frame } = fixture();
  expect(rc.bbsSchedule(ctx)).toMatchObject({ totalBarCount: 2, totalLengthM: 6 });
  rc.updateConcreteStructure(ctx, hostId, { nominalCover: 35, regions, translucent: false, concreteGrade: "C40/50" });
  rc.moveConstructionJoint(ctx, joint, { deltaZ: m(-0.05) });
  rc.updatePenetration(ctx, hole, { centerU: 2100, diameter: 600 });
  rc.updateRebarSet(ctx, bars, { frame, count: 3, diameter: 20, dims: { A: 2500 }, cover: 35, spacing: m(0.15) });
  rc.extendRebarSet(ctx, bars, { count: 4, spacing: 160, startOffset: 20, dimsEnd: { A: 2200 } });
  rc.moveRebarBars(ctx, bars, [{ index: 0, delta: { x: 10, y: 0, z: 0 }, layerOverride: "T1" }]);
  rc.addRebarBars(ctx, bars, { bars: [{ id: "extra", offset: { x: 0, y: 40, z: 20 }, layer: "T1", dimsOverride: { A: 1200 } }] });
  rc.invertRebarLayout(ctx, bars, { inverted: true, originShift: { x: 0, y: 10, z: 0 } });
  expect(rc.bbsSchedule(ctx, { hostId })).toMatchObject({ totalBarCount: 5, totalLengthM: 10.6 });
  expect(rc.structureSummary(ctx, hostId)).toMatchObject({ totalBarCount: 5 });
  expect(rc.steelConcreteRatio(ctx, { steelMassKg: 20, concreteVolumeM3: 2 })).toMatchObject({ ok: true });
  for (const [mm, pass] of [[639, false], [640, true], [641, true]] as const) {
    expect(rc.lapLengthCheck(ctx, { diameter: 16, multiplierD: 40, providedLap: m(mm / 1000) })).toMatchObject({ ok: true, run: { detail: { pass } } });
  }
  expect(() => rc.updateRebarSet(ctx, bars, { diameter: Infinity })).toThrow(/finite/);
  expect(() => rc.updateRebarSet(ctx, bars, { diameter: measure("area", 1, "m2") })).toThrow(/length/);
  expect(() => rc.constructionJoint(ctx, { hostId, elevation: 700, level: "absent" })).toThrow(/Unknown level/);
}));

it("projects the sloped wall, opening, bars and joint only in visible sections", () => withPackSet(packs, () => {
  const { head, hostId, joint, hole, bars } = fixture();
  const elements = head().elements;
  const plan = { elements, levelId: "L1", scale: 50, detail: "fine", lookingUp: false, drawing: "view", connectedTo: () => null } as const;
  const row = (id: string) => RC_ELEMENT_KINDS.find(r => r.kind === elements[id]!.kind)!;
  const section = (id: string, side = false, offset = 0) => row(id).sectionGraphics!(elements[id]!, {
    ...plan, floorMm: 0, cutStart: { x: 1000, y: offset }, axis: side ? y : x, look: side ? x : y, depthMm: 4000,
  })?.map(g => g.graphic);
  for (const id of [hostId, joint, hole, bars]) {
    const el = elements[id]!, kind = row(id);
    expect(kind.anchor!(el)).toBeTruthy();
    expect(kind.tagText!(el, elements)).toBeTruthy();
    expect(kind.shape!.points!(el)!.length).toBeGreaterThan(0);
    if (kind.planGraphics) expect(kind.planGraphics(el, plan)!.length).toBeGreaterThan(0);
  }
  expect(RC_CLASS_SOLIDS[0]!.solids(elements[hostId]!, { elements, floorMm: 0 })?.[0]?.look).toBe("translucent");
  expect(section(hostId)).toMatchObject([{ form: "polyline", pen: "cut", points: [
    { x: -1000, y: 0 }, { x: 3000, y: 0 }, { x: 3000, y: 2500 }, { x: -1000, y: 3000 },
  ] }]);
  expect(section(joint)).toMatchObject([{ form: "line" }, { form: "text" }]);
  expect(section(hole)).toMatchObject([{ form: "arc", radiusMm: 250 }]);
  expect(section(hole, true)).toMatchObject([{ form: "line" }, { form: "line" }]);
  expect(section(bars)).toMatchObject([{ form: "polyline" }, { form: "polyline" }]);
  expect(section(bars, true)).toMatchObject([{ form: "arc", radiusMm: 8 }, { form: "arc", radiusMm: 8 }]);
  for (const id of [hostId, joint, hole, bars]) for (const offset of [900, -4500]) expect(section(id, false, offset)).toEqual([]);
}));

it("retains a long rectangular tunnel intersecting a shallow cut and suppresses it just beyond the end", () => withPackSet(packs, () => {
  const { ctx, head, hostId } = fixture();
  const id = rc.penetration(ctx, { hostId, regionId: "wall", name: "Duct", shape: "rectangle",
    throughAxis: "x", centerU: 200, centerZ: 800, width: 100, height: 150 });
  const elements = head().elements, el = elements[id]!;
  const row = RC_ELEMENT_KINDS.find(r => r.kind === el.kind)!;
  const view = { elements, levelId: "L1", scale: 50, detail: "fine", lookingUp: false, drawing: "view", connectedTo: () => null } as const;
  expect(row.planGraphics!(el, view)).toHaveLength(3);
  const section = (start: number) => row.sectionGraphics!(el, {
    ...view, floorMm: 0, cutStart: { x: start, y: 0 }, axis: y, look: x, depthMm: 50,
  });
  expect(section(-51)).toEqual([]);
  expect(section(-50)).toMatchObject([{ depthMm: 50, graphic: { form: "rect", size: { x: 100, y: 150 } } }]);
  expect(section(3999)).toMatchObject([{ depthMm: 0 }]);
  expect(section(4001)).toEqual([]);
}));
