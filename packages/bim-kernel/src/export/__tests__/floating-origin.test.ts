import { asElementId, asRevision, DEFAULT_SETTINGS, executeCommand, type Command, type Level, type ModelState } from "../../index";
import { extractExportScene } from "../mesh-scene";
import { PackSet, withPackSet } from "@permitzip/bim-pack";
import { BRIDGE_COMMAND, BRIDGE_PACK } from "@permitzip/bim-pack-bridge";

function makeModel(): ModelState {
  const lv: Level = { id: asElementId("lv-0"), kind: "level", version: 1, authoredRev: {}, name: "Viaduct", elevationMm: 50_000 };
  return {
    modelId: "floating-origin-test",
    revision: asRevision(0),
    elements: { [lv.id]: lv },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

function exec(model: ModelState, cmd: Record<string, unknown>): ModelState {
  const res = executeCommand(model, cmd as unknown as Command);
  if (!res.ok) throw new Error(`Command failed: ${JSON.stringify(res)}`);
  return res.model;
}

describe("floating-origin 3D mesh rebasing and KindSolidContext LOD", () => {
  const packSet = PackSet.create([BRIDGE_PACK]);

  it("preserves sub-mm Float32Array precision at km-scale OSGB36/UTM coordinates (450km E, 200km N)", () => {
    withPackSet(packSet, () => {
      let model = makeModel();
      // Place a 2m x 1m pier at 450 km Easting, 200 km Northing, 50 m AOD — where raw Float32 ULP is 32 mm!
      const E = 450_000_000;
      const N = 200_000_000;
      model = exec(model, {
        type: BRIDGE_COMMAND.placeSubstructure,
        id: "pier-osgb",
        levelId: "lv-0",
        name: "OSGB36 Pier",
        role: "pier",
        baseOutlineMm: [
          { x: E - 1000.25, y: N - 500.5 },
          { x: E + 1000.25, y: N - 500.5 },
          { x: E + 1000.25, y: N + 500.5 },
          { x: E - 1000.25, y: N + 500.5 },
        ],
        baseZMm: 50_000,
        topZMm: 58_000,
      });

      const scene = extractExportScene(
        model,
        { kind: "model" },
        { autoRebaseThresholdMm: 1_000_000, detail: "fine" },
      );

      expect(scene.centered).toBe(true);
      expect(scene.facts.originMm).not.toBeNull();
      expect(Math.abs(scene.facts.originMm![0] - E)).toBeLessThan(1);
      expect(Math.abs(scene.facts.originMm![1] - N)).toBeLessThan(1);

      // Rebased node dimensions must stay exact to < 0.05 mm (not quantized to 32 mm!)
      expect(scene.boundsMm).not.toBeNull();
      const widthMm = scene.boundsMm!.max[0] - scene.boundsMm!.min[0];
      const depthMm = scene.boundsMm!.max[1] - scene.boundsMm!.min[1];
      const heightMm = scene.boundsMm!.max[2] - scene.boundsMm!.min[2];
      expect(widthMm).toBeCloseTo(2000.5, 2);
      expect(depthMm).toBeCloseTo(1001.0, 2);
      expect(heightMm).toBeCloseTo(8000.0, 2);
    });
  });

  it("omits fine tendons at coarse LOD while including them at fine LOD", () => {
    withPackSet(packSet, () => {
      let model = makeModel();
      model = exec(model, {
        type: BRIDGE_COMMAND.placeTendon,
        id: "pt-lod",
        levelId: "lv-0",
        mark: "T-LOD",
        paths: [
          {
            radiusMm: 40,
            pointsMm: [
              { x: 0, y: 0, z: 50_500 },
              { x: 20_000, y: 0, z: 50_000 },
            ],
          },
        ],
        nominalDiameterMm: 15.7,
        strandCount: 12,
      });

      const fine = extractExportScene(model, { kind: "model" }, { detail: "fine" });
      const coarse = extractExportScene(model, { kind: "model" }, { detail: "coarse" });

      expect(fine.nodes.some((n) => n.id === "pt-lod")).toBe(true);
      expect(coarse.nodes.some((n) => n.id === "pt-lod")).toBe(false);
    });
  });
});
