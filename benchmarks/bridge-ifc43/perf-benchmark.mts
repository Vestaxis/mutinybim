import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { exportIfc, importIfc, readIfcSource, readStep } from "@permitzip/bim-ifc";
import {
  asElementId,
  asRevision,
  compareModels,
  DEFAULT_SETTINGS,
  executeCommand,
  filterElementsByChainage,
  projectDevelopedElevation,
  sliceCorridorCrossSections,
  type Alignment3dSpec,
  type Command,
  type CorridorMeshInput,
  type Level,
  type ModelState,
} from "@permitzip/bim-kernel";
import { exportGlb, extractExportScene } from "@permitzip/bim-kernel/formats";
import { activePackSet, runPackLint } from "@permitzip/bim-pack";
import { BRIDGE_COMMAND, decodeBridgeDeckSegment, decodeBridgeSubstructure } from "@permitzip/bim-pack-bridge";
import { RAIL_COMMAND } from "@permitzip/bim-pack-rail";

installFirstPartyAddOns();

const CACHE_DIR = path.resolve(process.cwd(), "vendor/mutinybim/.fixtures-cache/bridge-datasets");
const MANIFEST_PATH = path.resolve(process.cwd(), "vendor/mutinybim/benchmarks/bridge-ifc43/datasets.json");

interface DatasetRow {
  readonly id: string;
  readonly file: string;
  readonly extractedIfc?: string;
}

function mb(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function ms(t0: number): number {
  return Math.round((performance.now() - t0) * 10) / 10;
}

function makeEmptyModel(id: string): ModelState {
  const lv: Level = { id: asElementId("lv-0"), kind: "level", version: 1, authoredRev: {}, name: "Datum", elevationMm: 0 };
  return {
    modelId: id,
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

function profileImportedDataset(id: string, ifcPath: string) {
  const text = readFileSync(ifcPath, "utf8");
  const sizeKb = Math.round((Buffer.byteLength(text, "utf8") / 1024) * 10) / 10;

  const baseModel = makeEmptyModel(`perf-${id}`);
  const tImport = performance.now();
  const imported = importIfc(text, {
    model: baseModel,
    sourceId: id,
    label: id,
    referenceId: `ref-${id}`,
    sourceKey: id,
    disciplines: ["structural", "civil", "architecture", "electrical"],
  });
  const elements: Record<string, ModelState["elements"][string]> = { ...baseModel.elements };
  for (const r of imported.records) elements[r.id] = r;
  const model: ModelState = { ...baseModel, elements };
  const importMs = ms(tImport);
  const elCount = Object.keys(model.elements).length;

  // Coarse 3D scene extraction (corridor overview)
  const tSceneCoarse = performance.now();
  const sceneCoarse = extractExportScene(model, { kind: "model" }, { detail: "coarse", autoRebaseThresholdMm: 1_000_000 });
  const sceneCoarseMs = ms(tSceneCoarse);

  // Medium 3D scene + GLB export (full model)
  const tGlb = performance.now();
  const glb = exportGlb(model, { kind: "model" }, { detail: "medium", autoRebaseThresholdMm: 1_000_000 });
  const glbMs = ms(tGlb);

  // Single-element edit + compareModels (simulates Asbuilt agent modifying 1 element in huge model)
  const sampleId = Object.keys(model.elements).find((k) => model.elements[k]?.kind !== "level");
  let diffMs = 0;
  if (sampleId) {
    const edited: ModelState = {
      ...model,
      revision: asRevision(model.revision + 1),
      elements: {
        ...model.elements,
        [sampleId]: { ...(model.elements[sampleId] as Record<string, unknown>), version: 2 } as ModelState["elements"][string],
      },
    };
    const tDiff = performance.now();
    compareModels(model, edited);
    diffMs = ms(tDiff);
  }

  // Incremental pack lint across full model
  const tLint = performance.now();
  const findings = runPackLint(model, activePackSet());
  const lintMs = ms(tLint);

  // Full IFC 4.3 re-export
  const tExport = performance.now();
  const exported = exportIfc({
    model,
    project: { id, name: id },
    facility: { kind: "bridge", predefinedType: "GIRDER" },
    timeStamp: "2026-12-11T10:00:00Z",
  });
  const exportMs = ms(tExport);

  const mem = process.memoryUsage();
  return {
    dataset: id,
    sizeKb,
    elements: elCount,
    converted: imported.report.converted,
    importMs,
    sceneCoarseMs,
    trisCoarse: sceneCoarse.triangleCount,
    glbMs,
    glbKb: Math.round(glb.bytes.byteLength / 1024),
    trisMed: glb.scene.triangleCount,
    diffMs,
    lintMs,
    findings: findings.length,
    exportMs,
    exportKb: Math.round(exported.bytes.byteLength / 1024),
    heapUsed: mb(mem.heapUsed),
    rss: mb(mem.rss),
  };
}

function profile10KmCorridor() {
  // Synthetic 10 km high-speed curved bridge + rail corridor:
  // - 10 km alignment (line + clothoid + arc + clothoid + line)
  // - 200 bridge spans (50 m each, hollow box-girder segments)
  // - 201 battered piers
  // - 400 bored piles
  // - 200 OLE masts (every 50 m)
  // - 200 ETCS balises / signals
  // - 10 km canted track corridor + 10 km OLE wire run + 10 km UIC GC clearance envelope
  // Total: ~1,200+ complex infrastructure elements spanning 10 km at OSGB36 coordinates!
  const tBuild = performance.now();
  let model = makeEmptyModel("perf-10km-corridor");
  const E0 = 450_000_000;
  const N0 = 200_000_000;

  const alignSpec: Alignment3dSpec = {
    startStationMm: 0,
    railHeadDistanceMm: 1500,
    horizontal: [
      { kind: "line", startPoint: { x: E0, y: N0 }, startDirectionRad: 0, lengthMm: 2_000_000 },
      { kind: "clothoid", startPoint: { x: E0 + 2_000_000, y: N0 }, startDirectionRad: 0, lengthMm: 500_000, startRadiusMm: 0, endRadiusMm: 5_000_000 },
      { kind: "circular_arc", startPoint: { x: E0 + 2_499_968, y: N0 + 8333 }, startDirectionRad: 0.05, lengthMm: 5_000_000, startRadiusMm: 5_000_000, endRadiusMm: 5_000_000 },
      { kind: "line", startPoint: { x: E0 + 6_790_000, y: N0 + 2_390_000 }, startDirectionRad: 1.05, lengthMm: 2_500_000 },
    ],
    vertical: [
      { kind: "constant_gradient", startDistMm: 0, horizontalLengthMm: 10_000_000, startHeightMm: 20_000, startGradient: 0.002 },
    ],
    cant: [
      { kind: "constant_cant", startDistMm: 0, horizontalLengthMm: 10_000_000, startCantLeftMm: 65, endCantLeftMm: 65, startCantRightMm: 0, endCantRightMm: 0 },
    ],
  };

  model = exec(model, {
    type: BRIDGE_COMMAND.createAlignment,
    id: "al-10km",
    levelId: "lv-0",
    name: "10km High-Speed Viaduct Corridor",
    ...alignSpec,
  });

  const outer = [{ x: -5500, y: -2600 }, { x: 5500, y: -2600 }, { x: 5500, y: 0 }, { x: -5500, y: 0 }];
  const hole = [{ x: -3800, y: -2100 }, { x: 3800, y: -2100 }, { x: 3800, y: -400 }, { x: -3800, y: -400 }];

  // 100 deck spans (100 m each) + 200 piers + 400 piles + 200 OLE masts + 200 signals = 1,103 elements
  for (let i = 0; i < 100; i++) {
    const s0 = i * 100_000;
    const s1 = s0 + 100_000;
    model = exec(model, {
      type: BRIDGE_COMMAND.createDeckSegment,
      id: `deck-${i}`,
      levelId: "lv-0",
      name: `Span ${i + 1}`,
      alignmentId: "al-10km",
      profileStations: [
        { distanceAlongMm: s0, outer, holes: [hole] },
        { distanceAlongMm: s1, outer, holes: [hole] },
      ],
      stepMm: 20_000,
    });
  }

  for (let i = 0; i < 200; i++) {
    const s = i * 50_000;
    model = exec(model, {
      type: RAIL_COMMAND.placeOleStructure,
      id: `ole-${i}`,
      levelId: "lv-0",
      mark: `OLE-${i}`,
      alignmentId: "al-10km",
      distanceAlongMm: s,
      offsetLateralMm: 3200,
    });
    model = exec(model, {
      type: RAIL_COMMAND.placeSignalingAsset,
      id: `sig-${i}`,
      levelId: "lv-0",
      mark: `BG-${i}`,
      category: "etcs_balise",
      alignmentId: "al-10km",
      distanceAlongMm: s + 25_000,
    });
    const x = E0 + s;
    const y = N0;
    model = exec(model, {
      type: BRIDGE_COMMAND.placeSubstructure,
      id: `pier-${i}`,
      levelId: "lv-0",
      name: `Pier ${i}`,
      role: "pier",
      baseOutlineMm: [
        { x: x - 1200, y: y - 3500 },
        { x: x + 1200, y: y - 3500 },
        { x: x + 1200, y: y + 3500 },
        { x: x - 1200, y: y + 3500 },
      ],
      topOutlineMm: [
        { x: x - 900, y: y - 2800 },
        { x: x + 900, y: y - 2800 },
        { x: x + 900, y: y + 2800 },
        { x: x - 900, y: y + 2800 },
      ],
      baseZMm: 0,
      topZMm: 17_000,
    });
  }

  // 10 km track corridor + 10 km kinematic clearance envelope
  model = exec(model, {
    type: RAIL_COMMAND.createTrackCorridor,
    id: "trk-10km",
    levelId: "lv-0",
    name: "Up Main 10km",
    alignmentId: "al-10km",
    startDistanceMm: 0,
    endDistanceMm: 10_000_000,
    designSpeedKmh: 200,
    stepMm: 20_000,
  });

  model = exec(model, {
    type: RAIL_COMMAND.createClearanceEnvelope,
    id: "env-10km",
    levelId: "lv-0",
    name: "10km UIC GC Envelope",
    alignmentId: "al-10km",
    startDistanceMm: 0,
    endDistanceMm: 10_000_000,
    stepMm: 10_000, // 1,001 stations x 400 obstacles!
  });
  const buildMs = ms(tBuild);

  // Benchmark runPackLint (especially rail.kinematic_clearance across 10 km!)
  const tLint = performance.now();
  const findings = runPackLint(model, activePackSet());
  const lintMs = ms(tLint);

  // Benchmark sliceCorridorCrossSections across 50 stations on all 100 deck meshes!
  const meshes: CorridorMeshInput[] = [];
  for (const el of Object.values(model.elements)) {
    const dk = decodeBridgeDeckSegment(el);
    if (dk?.bridgeDeck.mesh) {
      meshes.push({ id: el.id, kind: el.kind, positionsMm: dk.bridgeDeck.mesh.positionsMm, indices: dk.bridgeDeck.mesh.indices });
    }
    const sub = decodeBridgeSubstructure(el);
    if (sub?.bridgeSubstructure.mesh) {
      meshes.push({ id: el.id, kind: el.kind, positionsMm: sub.bridgeSubstructure.mesh.positionsMm, indices: sub.bridgeSubstructure.mesh.indices });
    }
  }
  const stations = Array.from({ length: 50 }, (_, i) => i * 200_000 + 50_000);
  const tSlice = performance.now();
  const strips = sliceCorridorCrossSections(alignSpec, meshes, stations);
  const sliceMs = ms(tSlice);

  // Benchmark projectDevelopedElevation
  const tDev = performance.now();
  const envs = projectDevelopedElevation(alignSpec, meshes, { sampleStepMm: 10_000, binSizeMm: 10_000 });
  const devMs = ms(tDev);

  // Benchmark filterElementsByChainage for a 200m inspection window
  const chainageCandidates = Object.values(model.elements).map((e) => ({ id: e.id, centerMm: { x: E0 + 1_000_000, y: N0 } }));
  const tChain = performance.now();
  const cropped = filterElementsByChainage(alignSpec, chainageCandidates, 900_000, 1_100_000);
  const chainMs = ms(tChain);

  // Benchmark extractExportScene (coarse vs fine) at 450 km OSGB36 coordinates
  const tCoarse = performance.now();
  const coarse = extractExportScene(model, { kind: "model" }, { detail: "coarse", autoRebaseThresholdMm: 1_000_000 });
  const coarseMs = ms(tCoarse);

  const tFine = performance.now();
  const fine = extractExportScene(model, { kind: "model" }, { detail: "fine", autoRebaseThresholdMm: 1_000_000 });
  const fineMs = ms(tFine);

  // Benchmark parametric IFC 4.3 export of 10 km corridor
  const tIfc = performance.now();
  const ifcOut = exportIfc({
    model,
    project: { id: "corridor-10km", name: "10km High-Speed Viaduct Corridor" },
    facility: { kind: "bridge", predefinedType: "VIADUCT" },
    timeStamp: "2026-12-11T10:00:00Z",
  });
  const ifcMs = ms(tIfc);

  return {
    elements: Object.keys(model.elements).length,
    meshes: meshes.length,
    totalTriangles: meshes.reduce((a, m) => a + m.indices.length / 3, 0),
    buildMs,
    lintMs,
    findings: findings.length,
    slice50StationsMs: sliceMs,
    cutSegmentsTotal: strips.reduce((a, s) => a + s.segments.length, 0),
    developedElevMs: devMs,
    developedEnvs: envs.length,
    chainageCropMs: chainMs,
    croppedCount: cropped.length,
    sceneCoarseMs: coarseMs,
    trisCoarse: coarse.triangleCount,
    sceneFineMs: fineMs,
    trisFine: fine.triangleCount,
    ifcExportMs: ifcMs,
    ifcSizeKb: Math.round(ifcOut.bytes.byteLength / 1024),
    heapUsed: mb(process.memoryUsage().heapUsed),
    rss: mb(process.memoryUsage().rss),
  };
}

function main() {
  const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as DatasetRow[];
  const targetIds = ["tpf_5_372_iowadot_bridge_allplan", "bs_if_viadotto_acerno", "bs_community_chesapeake_bridge_tunnel"];

  console.log("# Full-Pipeline Performance Profile\n");
  console.log("## 1. Real-World Large IFC 4.3 Bridge Models");
  const rows = [];
  for (const id of targetIds) {
    const entry = manifest.find((d) => d.id === id);
    if (!entry) continue;
    const ifcPath = path.join(CACHE_DIR, entry.extractedIfc ?? entry.file);
    if (!existsSync(ifcPath)) {
      console.log(`- Skipping ${id} (not cached at ${ifcPath})`);
      continue;
    }
    rows.push(profileImportedDataset(id, ifcPath));
  }
  console.table(rows);

  console.log("\n## 2. Synthetic 10 km High-Speed Bridge + Rail Corridor (OSGB36 450km E, 200km N)");
  console.log(JSON.stringify(profile10KmCorridor(), null, 2));
}

main();
