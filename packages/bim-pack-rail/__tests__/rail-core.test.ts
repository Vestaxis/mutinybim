import { asElementId, asRevision, DEFAULT_SETTINGS, executeCommand, type Command, type Level, type ModelState } from "@permitzip/bim-kernel";
import { exportIfc, importIfc, readStep } from "@permitzip/bim-ifc";
import { PackSet, runPackLint, withPackSet } from "@permitzip/bim-pack";
import { BRIDGE_COMMAND, BRIDGE_PACK } from "@permitzip/bim-pack-bridge";
import {
  buildRailOleSchedule,
  buildRailSummary,
  buildRailTrackSchedule,
  RAIL_COMMAND,
  RAIL_LINT,
  RAIL_PACK,
} from "../src";

function makeBaseModel(): ModelState {
  const lv: Level = { id: asElementId("lv-rail"), kind: "level", version: 1, authoredRev: {}, name: "Trackbed", elevationMm: 0 };
  return {
    modelId: "rail-core-test",
    revision: asRevision(0),
    elements: { [lv.id]: lv },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

function exec(model: ModelState, cmd: Record<string, unknown>): ModelState {
  const res = executeCommand(model, cmd as unknown as Command);
  if (!res.ok) throw new Error(`Command ${(cmd as { type?: string }).type} failed: ${JSON.stringify(res)}`);
  return res.model;
}

describe("@permitzip/bim-pack-rail standalone pack", () => {
  const packSet = PackSet.create([BRIDGE_PACK, RAIL_PACK]);

  it("authors an electrified curved railway corridor with track, turnout, OLE masts/wires, ETCS balise, clearance envelope, QTO, and IfcRailway round-trip", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      model = exec(model, {
        type: BRIDGE_COMMAND.createAlignment,
        id: "al-rail-1",
        levelId: "lv-rail",
        name: "Up Main High-Speed Line",
        startStationMm: 5_000_000,
        railHeadDistanceMm: 1500,
        horizontal: [
          { kind: "circular_arc", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 200_000, startRadiusMm: 2_500_000, endRadiusMm: 2_500_000 },
        ],
        vertical: [
          { kind: "constant_gradient", startDistMm: 0, horizontalLengthMm: 200_000, startHeightMm: 0, startGradient: 0.005 },
        ],
        cant: [
          // Equilibrium cant at V=250 km/h, R=2500m is 11.8 * 62500 / 2500 = 295mm; with R=4000m? Wait: let's use V=160 km/h -> Deq=121mm, applied=90mm -> deficiency=31mm <= 110mm!
          { kind: "constant_cant", startDistMm: 0, horizontalLengthMm: 200_000, startCantLeftMm: 90, endCantLeftMm: 90, startCantRightMm: 0, endCantRightMm: 0 },
        ],
      });

      model = exec(model, {
        type: RAIL_COMMAND.createTrackCorridor,
        id: "trk-1",
        levelId: "lv-rail",
        name: "Up Main Ballasted Track",
        alignmentId: "al-rail-1",
        startDistanceMm: 0,
        endDistanceMm: 200_000,
        gaugeMm: 1435,
        railProfile: "UIC60",
        trackForm: "ballasted",
        designSpeedKmh: 160,
        maxCantDeficiencyMm: 110,
        meta: { assetId: "RL-UM-TRK-001", uniclassCode: "En_80_30", requireAssetData: true },
      });

      model = exec(model, {
        type: RAIL_COMMAND.placeTurnout,
        id: "to-1",
        levelId: "lv-rail",
        mark: "PTS-101A",
        turnoutType: "simple",
        hand: "right",
        frogRatio: "1:18.5",
        divergingRadiusMm: 1_200_000,
        lengthMm: 45_000,
        alignmentId: "al-rail-1",
        distanceAlongMm: 15_000,
        meta: { assetId: "RL-UM-TO-101", uniclassCode: "Pr_20_85_92", requireAssetData: true },
      });

      // OLE mast cleanly outside kinematic gauge (3200mm lateral offset)
      model = exec(model, {
        type: RAIL_COMMAND.placeOleStructure,
        id: "ole-m1",
        levelId: "lv-rail",
        mark: "OLE-05/01",
        structureType: "single_mast",
        voltageKv: 25,
        mastHeightMm: 7800,
        alignmentId: "al-rail-1",
        distanceAlongMm: 50_000,
        offsetLateralMm: 3200,
        meta: { assetId: "RL-UM-OLE-001", uniclassCode: "Ss_70_30_60", requireAssetData: true },
      });

      model = exec(model, {
        type: RAIL_COMMAND.createOleWireSpan,
        id: "ole-w1",
        levelId: "lv-rail",
        name: "25kV Wire Run 05",
        alignmentId: "al-rail-1",
        startDistanceMm: 0,
        endDistanceMm: 200_000,
        contactHeightMm: 5080,
        systemHeightMm: 1400,
        staggerMm: 200,
        mastSpacingMm: 50_000,
        meta: { assetId: "RL-UM-CAT-001", uniclassCode: "Pr_65_70_58", requireAssetData: true },
      });

      model = exec(model, {
        type: RAIL_COMMAND.placeSignalingAsset,
        id: "sig-bal-1",
        levelId: "lv-rail",
        mark: "BG-5010",
        category: "etcs_balise",
        alignmentId: "al-rail-1",
        distanceAlongMm: 100_000,
        offsetLateralMm: 0,
        meta: { assetId: "RL-UM-SIG-001", uniclassCode: "Pr_75_70_78", requireAssetData: true },
      });

      model = exec(model, {
        type: RAIL_COMMAND.createClearanceEnvelope,
        id: "env-gc",
        levelId: "lv-rail",
        name: "UIC GC Kinematic Gauge",
        alignmentId: "al-rail-1",
        startDistanceMm: 0,
        endDistanceMm: 200_000,
        gaugeStandard: "UIC_GC",
      });

      // Zero lint findings on valid corridor!
      const findings = runPackLint(model, packSet);
      expect(findings).toHaveLength(0);

      // QTO & Schedules
      const summary = buildRailSummary(model.elements);
      expect(summary.trackCorridorCount).toBe(1);
      expect(summary.totalTrackKm).toBeCloseTo(0.2, 3);
      expect(summary.totalRailSteelTonnes).toBeCloseTo(24.08, 1);
      expect(summary.totalSleepers).toBeGreaterThan(300);
      expect(summary.totalBallastM3).toBeGreaterThan(250);
      expect(summary.oleStructureCount).toBe(1);
      expect(summary.totalOleWireLengthM).toBeCloseTo(400, 1);
      expect(summary.turnoutCount).toBe(1);
      expect(summary.signalingAssetCount).toBe(1);
      expect(buildRailTrackSchedule(model.elements)).toHaveLength(1);
      expect(buildRailOleSchedule(model.elements)).toHaveLength(1);

      // IFC 4.3 IfcRailway + IfcLinearPlacement export & re-import round-trip!
      const exported = exportIfc({
        model,
        project: { id: "rail-proj", name: "High Speed Railway Corridor" },
        facility: { kind: "railway", predefinedType: "TRACKSTRUCTURE" },
        timeStamp: "2026-12-11T10:30:00Z",
      });
      const step = readStep(exported.text);
      const types = new Set([...step.entities.values()].map((e) => e.type));
      expect(types.has("IFCRAILWAY")).toBe(true);
      expect(types.has("IFCALIGNMENT")).toBe(true);
      expect(types.has("IFCRAIL")).toBe(true);
      expect(types.has("IFCELEMENTASSEMBLY")).toBe(true);
      expect(types.has("IFCLINEARPLACEMENT")).toBe(true);
      expect(types.has("IFCCABLESEGMENT")).toBe(true);
      expect(types.has("IFCSENSOR")).toBe(true);

      const reimported = importIfc(exported.text, {
        model: makeBaseModel(),
        sourceId: "rail-rt",
        label: "rail-rt",
        referenceId: "ref-rail-rt",
        sourceKey: "rail-rt",
        disciplines: ["civil", "electrical", "structural"],
      });
      expect(reimported.report.converted).toBeGreaterThanOrEqual(4);
    });
  });

  it("detects cross-discipline kinematic clearance clashes against a bridge pier, cant deficiency, OLE stagger violations, and missing Uniclass data", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      model = exec(model, {
        type: BRIDGE_COMMAND.createAlignment,
        id: "al-tight",
        levelId: "lv-rail",
        name: "Tight Curve Track",
        horizontal: [
          { kind: "circular_arc", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 100_000, startRadiusMm: 500_000, endRadiusMm: 500_000 },
        ],
        vertical: [
          { kind: "constant_gradient", startDistMm: 0, horizontalLengthMm: 100_000, startHeightMm: 0, startGradient: 0 },
        ],
        cant: [
          { kind: "constant_cant", startDistMm: 0, horizontalLengthMm: 100_000, startCantLeftMm: 60, endCantLeftMm: 60, startCantRightMm: 0, endCantRightMm: 0 },
        ],
      });

      // V=160 km/h on R=500m -> D_eq = 604mm, applied = 60mm -> cant deficiency = 544mm >> 110mm!
      model = exec(model, {
        type: RAIL_COMMAND.createTrackCorridor,
        id: "trk-fast",
        levelId: "lv-rail",
        name: "Overspeed Curve",
        alignmentId: "al-tight",
        startDistanceMm: 0,
        endDistanceMm: 100_000,
        designSpeedKmh: 160,
        maxCantDeficiencyMm: 110,
        meta: { uniclassCode: "INVALID", requireAssetData: true },
      });

      // OLE wire with excessive stagger (+/- 420mm > 300mm) and too-low contact wire (4200mm < 4700mm)
      model = exec(model, {
        type: RAIL_COMMAND.createOleWireSpan,
        id: "ole-bad",
        levelId: "lv-rail",
        name: "Out-of-envelope OLE",
        alignmentId: "al-tight",
        startDistanceMm: 0,
        endDistanceMm: 100_000,
        contactHeightMm: 4200,
        staggerMm: 420,
      });

      // Kinematic clearance envelope along track
      model = exec(model, {
        type: RAIL_COMMAND.createClearanceEnvelope,
        id: "env-clash",
        levelId: "lv-rail",
        name: "UIC GC Gauge",
        alignmentId: "al-tight",
        startDistanceMm: 0,
        endDistanceMm: 100_000,
      });

      // Overbridge pier intruding into kinematic gauge at s ~ 20m (y ~ 400mm; gauge half-width ~ 1870mm)
      model = exec(model, {
        type: BRIDGE_COMMAND.placeSubstructure,
        id: "pier-foul",
        levelId: "lv-rail",
        name: "Fouling Overbridge Pier",
        role: "pier",
        baseOutlineMm: [
          { x: 19_000, y: 1200 },
          { x: 21_000, y: 1200 },
          { x: 21_000, y: 2400 },
          { x: 19_000, y: 2400 },
        ],
        baseZMm: -500,
        topZMm: 6500,
      });

      const findings = runPackLint(model, packSet);
      const rules = new Set(findings.map((f) => f.rule));
      expect(rules.has(RAIL_LINT.kinematicClearance)).toBe(true);
      expect(rules.has(RAIL_LINT.cantDeficiency)).toBe(true);
      expect(rules.has(RAIL_LINT.oleStaggerHeight)).toBe(true);
      expect(rules.has(RAIL_LINT.uniclassAssetData)).toBe(true);
    });
  });
});
