/**
 * @jest-environment node
 *
 * Phase 5: End-to-end `@permitzip/bim-script` (`rc.*`) kit test covering:
 * - Reference discovery (`searchReference`, `KIT_RECIPES`, `KIT_EXAMPLES`)
 * - Script static lint (`lintScript`, `kitUseWarnings`)
 * - Full execution (`runScript` + `checkScriptOutput`) of the `rc-headwall`
 *   example and multi-stage greenline/redline workflow
 */
import { DEFAULT_SETTINGS, type ModelState, type Revision } from "@permitzip/bim-kernel";
import { PackSet, bindModelPacks, runPackLint, unbindModelPacks, withPackSet } from "@permitzip/bim-pack";
import { RC_PACK, buildBbsSchedule, buildStructureSummary } from "@permitzip/bim-pack-rc";
import { PROTOCOL_FEATURES } from "@permitzip/bim-sync";
import {
  KIT_EXAMPLE_SOURCES,
  KIT_RECIPES,
  checkScriptOutput,
  defineScript,
  kitExample,
  kitUseWarnings,
  lintScript,
  rc,
  runScript,
  searchReference,
  sliceModel,
  units,
} from "../src";

function makeBaseModel(modelId: string): ModelState {
  return {
    modelId,
    revision: 0 as Revision,
    elements: {
      L1: {
        id: "L1" as ModelState["elements"][string]["id"],
        kind: "level",
        version: 1,
        authoredRev: {},
        name: "Level 1",
        elevationMm: 0,
      } as ModelState["elements"][string],
    },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

describe("rc.* bim-script kit end-to-end", () => {
  it("registers rc-headwall example, recipe, and kit search entries cleanly", () => {
    expect(KIT_EXAMPLE_SOURCES["rc-headwall"]).toBeTruthy();
    expect(kitExample("rc-headwall")?.title).toMatch(/headwall/i);
    expect(KIT_RECIPES.some((r) => r.task === "rc")).toBe(true);
    const hits = searchReference("rebar kicker bbs");
    expect(hits.length).toBeGreaterThan(0);

    const src = KIT_EXAMPLE_SOURCES["rc-headwall"]!;
    expect(lintScript(src)).toEqual([]);
    expect(kitUseWarnings(src)).toEqual([]);
  });

  it("executes full headwall creation + greenline edits through runScript and checkScriptOutput", async () => {
    const modelId = "script-rc-headwall-e2e";
    const set = PackSet.create([RC_PACK]);
    bindModelPacks(modelId, set);
    try {
      const base = makeBaseModel(modelId);
      const features = Object.values(PROTOCOL_FEATURES);

      const script = defineScript({
        kind: "layout",
        reads: {
          levels: true,
          kinds: ["rc.concrete_structure", "rc.construction_joint", "rc.penetration", "rc.rebar_set"],
          calc: ["rc.steel_concrete_ratio", "rc.lap_length_check"],
        },
        parameters: {},
        run(ctx) {
          const hostId = rc.concreteStructure(ctx, {
            id: "hw-1",
            level: "L1",
            name: "Headwall Outlet",
            concreteGrade: "C35/45",
            nominalCover: units.mm(55),
            regions: [
              { id: "apron", name: "Apron slab", role: "apron_slab", minX: 0, maxX: 3400, minY: 0, maxY: 2800, baseZ: 0, topZ: 350 },
              { id: "back_wall", name: "Back headwall", role: "back_wall", minX: 0, maxX: 450, minY: 0, maxY: 2800, baseZ: 350, topZ: 2750 },
              { id: "left_wing", name: "Left wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 0, maxY: 400, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
              { id: "right_wing", name: "Right wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 2400, maxY: 2800, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
            ],
          });

          const cjId = rc.constructionJoint(ctx, {
            id: "hw-cj",
            level: "L1",
            hostId,
            name: "Kicker C.J.",
            elevation: units.mm(550),
            baseSlabTopZ: units.mm(350),
          });
          const spigotId = rc.penetration(ctx, {
            id: "hw-spigot",
            level: "L1",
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
            level: "L1",
            hostId,
            barMark: "BM01",
            markRange: "a-j",
            shapeCode: "11",
            diameter: units.mm(16),
            layer: "T2",
            cover: units.mm(55),
            dims: { A: 700, B: 950 },
            frame: { origin: { x: 600, y: 800, z: 250 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
            count: 14,
            spacing: units.mm(125),
          });
          const bm57 = rc.rebarSet(ctx, {
            id: "bm57",
            level: "L1",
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

          // Greenline + Redline modifications using typed units:
          rc.moveConstructionJoint(ctx, cjId, { deltaZ: units.mm(-50), note: "Move CJ 50mm down -> 150mm kicker" });
          rc.updatePenetration(ctx, spigotId, { diameter: units.mm(1000), note: "NCR-3 update spigot" });
          rc.invertRebarLayout(ctx, bm57, { inverted: true, originShift: { x: 0, y: 0, z: 320 }, note: "NCR-2 inverted detail" });
          rc.extendRebarSet(ctx, bm01, { count: 21, dimsEnd: { A: 700, B: 900 }, note: "NCR-1 extended to 21 bars" });
          rc.moveRebarBars(ctx, bm01, [{ index: 18, delta: { x: 25, y: 0, z: 0 } }, { index: 19, delta: { x: 25, y: 0, z: 0 } }, { index: 20, delta: { x: 25, y: 0, z: 0 } }], "NCR-1 moved 3No. BM01");

          const summary = rc.structureSummary(ctx, hostId) as { kickerHeightMm: number; netVolumeM3: number };
          const bbs = rc.bbsSchedule(ctx, { hostId }) as { totalBarCount: number; totalMassKg: number };
          const ratio = rc.steelConcreteRatio(ctx, { steelMassKg: bbs.totalMassKg, concreteVolumeM3: summary.netVolumeM3 });
          const lap = rc.lapLengthCheck(ctx, { diameter: units.mm(16), providedLap: units.mm(650) });
          ctx.report("Headwall", { summary, bbs, ratio, lap });
          ctx.label("Build RC headwall with greenline edits");
        },
      });

      const slice = sliceModel(base, script.manifest.reads, [], features);
      const out = await runScript(script, { slice, scriptHash: "rc-headwall-e2e", values: {}, packs: set });
      expect(out.kind).toBe("edits");
      if (out.kind !== "edits") return;

      let after: ModelState | null = null;
      const checked = withPackSet(set, () =>
        checkScriptOutput(base, out, {
          features,
          onAfterEdits: (m) => {
            after = m;
          },
        }),
      );
      expect(checked.ok).toBe(true);
      expect(after).not.toBeNull();
      if (!after) return;
      expect(runPackLint(after, set).filter((f) => f.severity === "error")).toEqual([]);

      const summary = buildStructureSummary((after as ModelState).elements, "hw-1")!;
      expect(summary.kickerHeightMm).toBe(150);
      expect(summary.voidVolumeM3).toBeCloseTo(Math.PI * 0.5 * 0.5 * 0.45, 2);

      const bbs = buildBbsSchedule((after as ModelState).elements, "hw-1");
      expect(bbs.totalBarCount).toBe(27); // 21 BM01 + 6 BM57
      expect(bbs.rows.find((r) => r.barMark === "BM57")?.inverted).toBe(true);
    } finally {
      unbindModelPacks(modelId);
    }
  });
});
