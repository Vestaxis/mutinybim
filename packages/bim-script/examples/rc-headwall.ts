import { defineScript, rc, units } from "@permitzip/bim-script";

export default defineScript({
  kind: "layout",
  reads: {
    levels: true,
    kinds: ["rc.concrete_structure", "rc.construction_joint", "rc.penetration", "rc.rebar_set"],
    calc: ["rc.steel_concrete_ratio", "rc.lap_length_check"],
  },
  parameters: {
    kickerShiftMm: { label: "Construction joint shift (mm)", type: "number", default: -50 },
    spigotDiameterMm: { label: "Updated spigot diameter (mm)", type: "number", default: 1000 },
  },
  run(ctx, p) {
    const hostId = rc.concreteStructure(ctx, {
      id: "hw-1",
      level: "Level 1",
      name: "Headwall Outlet",
      concreteGrade: "C35/45",
      nominalCover: units.mm(55),
      regions: [
        { id: "apron", name: "Apron slab", role: "apron_slab", minX: 0, maxX: 3400, minY: 0, maxY: 2800, baseZ: 0, topZ: 350 },
        { id: "front_toe", name: "Front cutoff toe", role: "cutoff_toe", minX: 3000, maxX: 3400, minY: 0, maxY: 2800, baseZ: -750, topZ: 0 },
        { id: "rear_toe", name: "Rear cutoff toe", role: "cutoff_toe", minX: 0, maxX: 450, minY: 0, maxY: 2800, baseZ: -750, topZ: 0 },
        { id: "back_wall", name: "Back headwall", role: "back_wall", minX: 0, maxX: 450, minY: 0, maxY: 2800, baseZ: 350, topZ: 2750 },
        { id: "left_wing", name: "Left wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 0, maxY: 400, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
        { id: "right_wing", name: "Right wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 2400, maxY: 2800, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
      ],
    });

    const cjId = rc.constructionJoint(ctx, {
      id: "hw-cj",
      level: "Level 1",
      hostId,
      name: "Wall-to-Apron C.J.",
      elevation: units.mm(550),
      baseSlabTopZ: units.mm(350),
    });

    const spigotId = rc.penetration(ctx, {
      id: "hw-spigot",
      level: "Level 1",
      hostId,
      regionId: "back_wall",
      name: "Outlet Spigot",
      shape: "circle",
      throughAxis: "x",
      centerU: units.mm(1400),
      centerZ: units.mm(1350),
      diameter: units.mm(800),
    });

    const bm01 = rc.rebarSet(ctx, {
      id: "bm01",
      level: "Level 1",
      hostId,
      barMark: "BM01",
      markRange: "a-j",
      shapeCode: "11",
      diameter: units.mm(16),
      layer: "T2",
      cover: units.mm(55),
      dims: { A: 700, B: 950 },
      dimsEnd: { A: 700, B: 900 },
      frame: { origin: { x: 600, y: 800, z: 250 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
      count: 21,
      spacing: units.mm(125),
    });

    const bm57 = rc.rebarSet(ctx, {
      id: "bm57",
      level: "Level 1",
      hostId,
      barMark: "BM57",
      shapeCode: "11",
      diameter: units.mm(16),
      layer: "FF2",
      cover: units.mm(55),
      dims: { A: 260, B: 180 },
      frame: { origin: { x: 95, y: 1120, z: 1840 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
      count: 6,
      spacing: units.mm(120),
    });

    // Apply greenline / redline modifications cleanly:
    rc.moveConstructionJoint(ctx, cjId, { deltaZ: units.mm(p.kickerShiftMm), note: "Move C.J. 50mm down -> 150mm kicker" });
    rc.updatePenetration(ctx, spigotId, { diameter: units.mm(p.spigotDiameterMm), note: "NCR-3 update spigot dimensions" });
    rc.invertRebarLayout(ctx, bm57, { inverted: true, originShift: { x: 0, y: 0, z: 320 }, note: "NCR-2 inverted inlet detail" });
    rc.moveRebarBars(ctx, bm01, [{ index: 18, delta: { x: 25, y: 0, z: 0 } }, { index: 19, delta: { x: 25, y: 0, z: 0 } }, { index: 20, delta: { x: 25, y: 0, z: 0 } }], "NCR-1 moved 3No. BM01");

    const bbs = rc.bbsSchedule(ctx, { hostId }) as { totalBarCount: number; totalMassKg: number };
    const summary = rc.structureSummary(ctx, hostId) as { netVolumeM3: number; kickerHeightMm: number };
    const ratio = rc.steelConcreteRatio(ctx, { steelMassKg: bbs.totalMassKg, concreteVolumeM3: summary.netVolumeM3 });
    ctx.report("RC Headwall Summary", { summary, bbs, ratio });
    ctx.label("Build RC headwall with 150mm kicker, resized spigot, and BBS takeoff");
  },
});
