/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reinforced Concrete & 3D Rebar Benchmark Runner (`benchmarks/rc-headwall/run.mts`).
 *
 * Scores MutinyBIM's RC & 3D rebar stack on a deterministic 0–100 composite scale
 * across 6 weighted axes:
 *   1. Public IFC4 / IFC4.3 / IFC2X3 Import Fidelity + web-ifc 0.0.81 Differential Oracle (25 pts)
 *   2. IFC 4.3 Export -> web-ifc 0.0.81 Tessellation -> Native Re-Import Round-Trip (20 pts)
 *   3. BS 8666 / ISO 3766 Math, Concrete Volume Parity & 30-Case Fault-Injection Matrix (20 pts)
 *   4. 4-Stage Headwall Greenline/Redline Edit Chain & Byte-Identical Determinism (15 pts)
 *   5. Headless 2D Plan & Section SVG->PNG Visual Proof + 3D GLB Integrity (10 pts)
 *   6. 5,000-Bar Spatial-Hash Performance & Incremental vs. Cold Lint Parity (10 pts)
 *
 * Usage:
 *   node node_modules/tsx/dist/cli.mjs benchmarks/rc-headwall/run.mts [--json <out.json>] [--render-dir <dir>] [--ci]
 *
 * Exit codes:
 *   0 = all checks passed (score === 100 or meets target with 0 failures)
 *   1 = one or more checks failed
 *   3 = setup error (missing datasets, bad flags, unreadable answers.json)
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import {
  DEFAULT_SETTINGS,
  asElementId,
  buildViewScene,
  canonicalJson,
  executeCommand,
  sceneToSvg,
  sweptDiskPathLengthMm,
  tessellateSweptDisk,
  withUpgradePolicy,
  type Command,
  type ModelState,
  type Revision,
  type SweptDiskPath,
} from "@permitzip/bim-kernel";
import { exportGlb } from "../../packages/bim-kernel/src/export/mesh-targets";
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { exportIfc, importIfc } from "@permitzip/bim-ifc";
import { DEFAULT_LINT_CONFIG, LintEngine } from "@permitzip/bim-lint";
import { PackSet, bindModelPacks, runPackLint, unbindModelPacks, withModelPacks, withPackSet } from "@permitzip/bim-pack";
import {
  RC_COMMAND,
  RC_LINT,
  RC_PACK,
  REBAR_SHAPE_CODES,
  buildBbsSchedule,
  buildConcreteStructureMesh,
  buildStructureSummary,
  computeConcreteVolumeSummary,
  expandRebarSetBars,
  expandRebarSetPaths,
  rebarSetsInModel,
  type ConcreteRegion,
  type ConcreteStructureSpec,
  type RebarSetSpec,
  type RebarShapeCode,
} from "@permitzip/bim-pack-rc";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CACHE_DIR = join(REPO_ROOT, ".fixtures-cache", "rc-datasets");

function setupFail(msg: string): never {
  console.error(`SETUP ERROR: ${msg}`);
  process.exit(3);
}

// Parse strict CLI flags
let jsonOut: string | undefined;
let renderDir: string | undefined;
let ci = false;
for (let i = 2; i < process.argv.length; i++) {
  const f = process.argv[i]!;
  if (f === "--ci") {
    ci = true;
  } else if (f === "--json") {
    jsonOut = process.argv[++i];
    if (!jsonOut || jsonOut.startsWith("--")) setupFail("--json needs a file path");
  } else if (f === "--render-dir") {
    renderDir = process.argv[++i];
    if (!renderDir || renderDir.startsWith("--")) setupFail("--render-dir needs a directory path");
  } else {
    setupFail(`unknown argument "${f}"`);
  }
}

interface AnswerCheck {
  readonly id: string;
  readonly axis: string;
  readonly weight: number;
  readonly title: string;
}

const answersDoc = JSON.parse(readFileSync(join(HERE, "answers.json"), "utf8")) as {
  tolerances: Record<string, number>;
  expected: Record<string, number>;
  checks: readonly AnswerCheck[];
};
const datasets = JSON.parse(readFileSync(join(HERE, "datasets.json"), "utf8")) as readonly {
  file: string;
  sha256: string;
  schema: string;
  counts: Record<string, number>;
}[];

installFirstPartyAddOns();
const PACK_SET = PackSet.create([RC_PACK]);

interface CheckResult {
  readonly id: string;
  readonly axis: string;
  readonly weight: number;
  readonly earned: number;
  readonly pass: boolean;
  readonly ms: number;
  readonly detail: string;
}

const results: CheckResult[] = [];

function record(id: string, pass: boolean, ms: number, detail: string, partialRatio?: number): void {
  const meta = answersDoc.checks.find((c) => c.id === id);
  if (!meta) setupFail(`Check ${id} not in answers.json`);
  const ratio = pass ? 1 : Math.max(0, Math.min(1, partialRatio ?? 0));
  const earned = Math.round(meta.weight * ratio * 100) / 100;
  results.push({ id, axis: meta.axis, weight: meta.weight, earned, pass, ms: Math.round(ms * 10) / 10, detail });
}

// --- Helpers -----------------------------------------------------------------

function emptyModel(modelId: string): ModelState {
  return {
    modelId,
    revision: 0 as Revision,
    elements: {
      L1: {
        id: asElementId("L1"),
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

function applyOk(model: ModelState, command: unknown): ModelState {
  const res = withModelPacks(model.modelId, () => withUpgradePolicy(() => true, () => executeCommand(model, command as Command)));
  if (!res.ok) throw new Error(`Command ${(command as { type: string }).type} failed: ${res.error.message}`);
  return res.model;
}

function baseHeadwallRegions(): ConcreteRegion[] {
  return [
    { id: "apron", name: "Apron slab", role: "apron_slab", minXMm: 0, maxXMm: 3400, minYMm: 0, maxYMm: 2800, baseZMm: 0, topZMm: 350 },
    { id: "front_toe", name: "Front cutoff toe", role: "cutoff_toe", minXMm: 3000, maxXMm: 3400, minYMm: 0, maxYMm: 2800, baseZMm: -750, topZMm: 0 },
    { id: "rear_toe", name: "Rear cutoff toe", role: "cutoff_toe", minXMm: 0, maxXMm: 450, minYMm: 0, maxYMm: 2800, baseZMm: -750, topZMm: 0 },
    { id: "back_wall", name: "Back headwall", role: "back_wall", minXMm: 0, maxXMm: 450, minYMm: 0, maxYMm: 2800, baseZMm: 350, topZMm: 2750 },
    { id: "left_wing", name: "Left wingwall", role: "wingwall", minXMm: 450, maxXMm: 3400, minYMm: 0, maxYMm: 400, baseZMm: 350, topZMm: 2750, topSlope: { axis: "x", startZMm: 2750, endZMm: 1250 } },
    { id: "right_wing", name: "Right wingwall", role: "wingwall", minXMm: 450, maxXMm: 3400, minYMm: 2400, maxYMm: 2800, baseZMm: 350, topZMm: 2750, topSlope: { axis: "x", startZMm: 2750, endZMm: 1250 } },
  ];
}

function buildBaselineHeadwall(modelId: string): ModelState {
  let m = emptyModel(modelId);
  m = applyOk(m, {
    type: RC_COMMAND.createConcreteStructure,
    id: "hw-1",
    levelId: "L1",
    name: "Headwall Outlet",
    concreteGrade: "C35/45",
    nominalCoverMm: 55,
    regions: baseHeadwallRegions(),
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeConstructionJoint,
    id: "hw-cj",
    levelId: "L1",
    hostId: "hw-1",
    label: "C.J.",
    elevationMm: 550,
    baseSlabTopZMm: 350,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placePenetration,
    id: "hw-spigot",
    levelId: "L1",
    hostId: "hw-1",
    regionId: "back_wall",
    name: "Outlet Spigot",
    shape: "circle",
    throughAxis: "x",
    centerUMm: 1400,
    centerZMm: 1350,
    diameterMm: 800,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm01",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM01",
    markRange: "a-j",
    shapeCode: "11",
    diameterMm: 16,
    layer: "T2",
    coverMm: 55,
    dims: { A: 700, B: 950 },
    frame: { originMm: { x: 600, y: 800, z: 250 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
    count: 14,
    spacingMm: 125,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm02",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM02",
    markRange: "a-j",
    shapeCode: "11",
    diameterMm: 16,
    layer: "B2",
    coverMm: 55,
    dims: { A: 550, B: 1120 },
    frame: { originMm: { x: 640, y: 800, z: 110 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
    count: 14,
    spacingMm: 125,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm04",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM04",
    shapeCode: "00",
    diameterMm: 16,
    layer: "T1",
    coverMm: 55,
    dims: { A: 2400 },
    frame: { originMm: { x: 3180, y: 200, z: 220 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } },
    count: 2,
    spacingMm: 125,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm11",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM11",
    shapeCode: "11",
    diameterMm: 16,
    layer: "B2",
    coverMm: 55,
    dims: { A: 550, B: 1120 },
    frame: { originMm: { x: 640, y: 2000, z: 110 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
    count: 16,
    spacingMm: 125,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm12",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM12",
    shapeCode: "11",
    diameterMm: 16,
    layer: "T2",
    coverMm: 55,
    dims: { A: 700, B: 950 },
    frame: { originMm: { x: 600, y: 2000, z: 250 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
    count: 16,
    spacingMm: 125,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm46",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM46",
    shapeCode: "21",
    diameterMm: 12,
    layer: "NF1",
    coverMm: 55,
    dims: { A: 260, B: 280, C: 260 },
    frame: { originMm: { x: 85, y: 1050, z: 1830 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
    count: 5,
    spacingMm: 150,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm56",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM56",
    shapeCode: "21",
    diameterMm: 16,
    layer: "FF1",
    coverMm: 55,
    dims: { A: 240, B: 260, C: 240 },
    frame: { originMm: { x: 95, y: 1100, z: 1840 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
    count: 5,
    spacingMm: 150,
  });
  m = applyOk(m, {
    type: RC_COMMAND.placeRebarSet,
    id: "bm57",
    levelId: "L1",
    hostId: "hw-1",
    barMark: "BM57",
    shapeCode: "11",
    diameterMm: 16,
    layer: "FF2",
    coverMm: 55,
    dims: { A: 260, B: 180 },
    frame: { originMm: { x: 95, y: 1150, z: 1840 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
    count: 5,
    spacingMm: 150,
  });
  return m;
}

function applyGreenlineEdits(base: ModelState): { afterCj: ModelState; afterNcr3: ModelState; afterNcr2: ModelState; finalModel: ModelState } {
  const afterCj = applyOk(base, { type: RC_COMMAND.moveConstructionJoint, id: "hw-cj", deltaZMm: -50, note: "Move CJ 50mm down -> 150mm kicker" });
  const afterNcr3 = applyOk(afterCj, { type: RC_COMMAND.updatePenetration, id: "hw-spigot", diameterMm: 1000, note: "NCR-3 update spigot dimensions" });
  let m = applyOk(afterNcr3, {
    type: RC_COMMAND.updateRebarSet,
    id: "bm46",
    frame: { originMm: { x: 85, y: 1000, z: 1930 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
    count: 7,
    spacingMm: 130,
    note: "NCR-2 modified for Ø1000 spigot",
  });
  m = applyOk(m, {
    type: RC_COMMAND.updateRebarSet,
    id: "bm56",
    frame: { originMm: { x: 95, y: 1020, z: 1940 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
    count: 6,
    spacingMm: 140,
    note: "NCR-2 modified for Ø1000 spigot",
  });
  const afterNcr2 = applyOk(m, {
    type: RC_COMMAND.invertRebarLayout,
    id: "bm57",
    inverted: true,
    originShiftMm: { x: 0, y: 0, z: 320 },
    note: "NCR-2 inverted inlet detail",
  });
  m = applyOk(afterNcr2, { type: RC_COMMAND.extendRebarSet, id: "bm01", count: 21, dimsEnd: { A: 700, B: 900 }, note: "NCR-1 full apron length" });
  m = applyOk(m, { type: RC_COMMAND.extendRebarSet, id: "bm02", count: 21, dimsEnd: { A: 550, B: 1040 }, note: "NCR-1 full apron length" });
  m = applyOk(m, { type: RC_COMMAND.extendRebarSet, id: "bm11", count: 21, dimsEnd: { A: 550, B: 1040 }, note: "NCR-1 quantity corrected to 21" });
  m = applyOk(m, { type: RC_COMMAND.extendRebarSet, id: "bm12", count: 21, dimsEnd: { A: 700, B: 900 }, note: "NCR-1 quantity corrected to 21" });
  m = applyOk(m, {
    type: RC_COMMAND.moveRebarBars,
    id: "bm01",
    moves: [{ index: 18, deltaMm: { x: 25, y: 0, z: 0 } }, { index: 19, deltaMm: { x: 25, y: 0, z: 0 } }, { index: 20, deltaMm: { x: 25, y: 0, z: 0 } }],
    note: "NCR-1 moved 3No. BM01",
  });
  m = applyOk(m, {
    type: RC_COMMAND.moveRebarBars,
    id: "bm02",
    moves: [{ index: 18, deltaMm: { x: 25, y: 0, z: 0 } }, { index: 19, deltaMm: { x: 25, y: 0, z: 0 } }, { index: 20, deltaMm: { x: 25, y: 0, z: 0 } }],
    note: "NCR-1 moved 3No. BM02",
  });
  m = applyOk(m, {
    type: RC_COMMAND.addRebarBars,
    id: "bm12",
    bars: [{ id: "ncr1-t2-lap", absoluteOriginMm: { x: 3220, y: 1860, z: 250 }, layer: "T2", dimsOverride: { A: 840, B: 900 } }],
    lapWithMark: "BM04",
    note: "NCR-1 added 1No. BM12 in T2 lapping with BM04",
  });
  const finalModel = applyOk(m, {
    type: RC_COMMAND.addRebarBars,
    id: "bm11",
    bars: [{ id: "ncr1-b2-lap", absoluteOriginMm: { x: 3260, y: 1860, z: 110 }, layer: "B2", dimsOverride: { A: 700, B: 1040 } }],
    lapWithMark: "BM04",
    note: "NCR-1 added 1No. BM11 in B2 lapping with BM04",
  });
  return { afterCj, afterNcr3, afterNcr2, finalModel };
}

interface BBox3 {
  minX: number; minY: number; minZ: number;
  maxX: number; maxY: number; maxZ: number;
}

function emptyBBox(): BBox3 {
  return { minX: Infinity, minY: Infinity, minZ: Infinity, maxX: -Infinity, maxY: -Infinity, maxZ: -Infinity };
}
function extendBBox(b: BBox3, x: number, y: number, z: number): void {
  if (x < b.minX) b.minX = x;
  if (y < b.minY) b.minY = y;
  if (z < b.minZ) b.minZ = z;
  if (x > b.maxX) b.maxX = x;
  if (y > b.maxY) b.maxY = y;
  if (z > b.maxZ) b.maxZ = z;
}
function maxBBoxDeltaMm(a: BBox3, b: BBox3): number {
  return Math.max(
    Math.abs(a.minX - b.minX), Math.abs(a.minY - b.minY), Math.abs(a.minZ - b.minZ),
    Math.abs(a.maxX - b.maxX), Math.abs(a.maxY - b.maxY), Math.abs(a.maxZ - b.maxZ),
  );
}

async function webIfcBarBounds(ifcText: string, filterType = "IFCREINFORCINGBAR"): Promise<{ readonly count: number; readonly union: BBox3; readonly byExpressId: Map<number, BBox3> }> {
  const WebIFC = await import("web-ifc");
  const api = new WebIFC.IfcAPI();
  await api.Init();
  const bytes = new Uint8Array(Buffer.from(ifcText, "utf8"));
  const modelID = api.OpenModel(bytes);
  const targetType = (WebIFC as unknown as Record<string, number>)[filterType];
  const ids = new Set<number>();
  if (targetType !== undefined) {
    const vec = api.GetLineIDsWithType(modelID, targetType);
    for (let i = 0; i < vec.size(); i++) ids.add(vec.get(i));
  }
  const union = emptyBBox();
  const byExpressId = new Map<number, BBox3>();
  api.StreamAllMeshes(modelID, (mesh) => {
    if (targetType !== undefined && !ids.has(mesh.expressID)) return;
    const bb = byExpressId.get(mesh.expressID) ?? emptyBBox();
    const geoms = mesh.geometries;
    for (let g = 0; g < geoms.size(); g++) {
      const placed = geoms.get(g);
      const geom = api.GetGeometry(modelID, placed.geometryExpressID);
      const verts = api.GetVertexArray(geom.GetVertexData(), geom.GetVertexDataSize());
      const m = placed.flatTransformation;
      for (let i = 0; i < verts.length; i += 6) {
        const lx = verts[i]!;
        const ly = verts[i + 1]!;
        const lz = verts[i + 2]!;
        // web-ifc flatTransformation outputs Three.js Y-up metres; convert back to IFC Z-up mm.
        const tx = m[0]! * lx + m[4]! * ly + m[8]! * lz + m[12]!;
        const ty = m[1]! * lx + m[5]! * ly + m[9]! * lz + m[13]!;
        const tz = m[2]! * lx + m[6]! * ly + m[10]! * lz + m[14]!;
        const ix = tx * 1000;
        const iy = -tz * 1000;
        const iz = ty * 1000;
        extendBBox(bb, ix, iy, iz);
        extendBBox(union, ix, iy, iz);
      }
      geom.delete();
    }
    if (Number.isFinite(bb.minX)) byExpressId.set(mesh.expressID, bb);
  });
  api.CloseModel(modelID);
  return { count: byExpressId.size, union, byExpressId };
}

function tessellatedUnionBounds(paths: readonly SweptDiskPath[]): BBox3 {
  if (paths.length === 0) return emptyBBox();
  const m = tessellateSweptDisk(paths, { radialSegments: 12, curveSegments: 8 });
  return {
    minX: m.boundsMm.min.x,
    minY: m.boundsMm.min.y,
    minZ: m.boundsMm.min.z,
    maxX: m.boundsMm.max.x,
    maxY: m.boundsMm.max.y,
    maxZ: m.boundsMm.max.z,
  };
}

function signedVolumeMm3(positions: Float64Array, indices: Uint32Array): number {
  let vol = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const ia = indices[i]! * 3;
    const ib = indices[i + 1]! * 3;
    const ic = indices[i + 2]! * 3;
    const ax = positions[ia]!, ay = positions[ia + 1]!, az = positions[ia + 2]!;
    const bx = positions[ib]!, by = positions[ib + 1]!, bz = positions[ib + 2]!;
    const cx = positions[ic]!, cy = positions[ic + 1]!, cz = positions[ic + 2]!;
    vol += (ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx)) / 6;
  }
  return vol;
}

function boundaryEdgeCount(indices: Uint32Array): number {
  const edges = new Map<string, number>();
  for (let i = 0; i < indices.length; i += 3) {
    const tri = [indices[i]!, indices[i + 1]!, indices[i + 2]!];
    for (let k = 0; k < 3; k++) {
      const a = tri[k]!;
      const b = tri[(k + 1) % 3]!;
      const key = a < b ? `${a}:${b}` : `${b}:${a}`;
      edges.set(key, (edges.get(key) ?? 0) + 1);
    }
  }
  let boundary = 0;
  for (const count of edges.values()) if (count !== 2) boundary++;
  return boundary;
}

// =============================================================================
// AXIS 1 (25 pts): Public IFC4 / IFC4.3 / IFC2X3 Import + web-ifc Oracle
// =============================================================================
async function runAxis1(): Promise<void> {
  // Check 1.1: All 16 public files exist, match SHA-256, and import with 0 crashes & 0 NaNs
  const t0 = performance.now();
  let importedOk = 0;
  let nanIssues = 0;
  const missing: string[] = [];
  const importModel = emptyModel("bench-import");
  bindModelPacks("bench-import", PACK_SET);
  const runImport = (text: string, key: string) =>
    withPackSet(PACK_SET, () => importIfc(text, { model: importModel, referenceId: key, sourceKey: key }));
  for (const ds of datasets) {
    const fp = join(CACHE_DIR, ds.file);
    if (!existsSync(fp)) {
      missing.push(ds.file);
      continue;
    }
    const text = readFileSync(fp, "utf8");
    const res = runImport(text, ds.file);
    const hasBad = res.records.some((r) => {
      const raw = r as unknown as { importedPaths?: readonly SweptDiskPath[] };
      return raw.importedPaths?.some((p) => p.pointsMm.some((pt) => !Number.isFinite(pt.x) || !Number.isFinite(pt.y) || !Number.isFinite(pt.z))) ?? false;
    });
    if (hasBad) nanIssues++;
    else importedOk++;
  }
  if (missing.length > 0) setupFail(`Missing cached public IFC datasets (${missing.join(", ")}). Run: node benchmarks/rc-headwall/fetch-datasets.mjs`);
  record(
    "public.corpus.import_all",
    importedOk === datasets.length && nanIssues === 0,
    performance.now() - t0,
    `${importedOk}/${datasets.length} public IFC files imported cleanly (${nanIssues} NaN issues)`,
    importedOk / datasets.length,
  );

  // Check 1.2: buildingSMART IFC4.3 reinforcing-assembly 34/34 bars vs web-ifc < 2.0 mm
  const t1 = performance.now();
  const bsText = readFileSync(join(CACHE_DIR, "bs_spec_reinforcing_assembly.ifc"), "utf8");
  const bsImp = runImport(bsText, "bs_spec_reinforcing_assembly.ifc");
  const bsPaths: SweptDiskPath[] = [];
  let bsBars = 0;
  for (const r of bsImp.records) {
    const raw = r as unknown as { kind?: string; importedPaths?: readonly SweptDiskPath[] };
    if (raw.kind === "rc.rebar_set" && raw.importedPaths) {
      bsBars++;
      bsPaths.push(...raw.importedPaths);
    }
  }
  const bsWeb = await webIfcBarBounds(bsText, "IFCREINFORCINGBAR");
  const bsMut = tessellatedUnionBounds(bsPaths);
  const bsDelta = maxBBoxDeltaMm(bsMut, bsWeb.union);
  const bsTol = answersDoc.tolerances.webIfcBboxMm!;
  record(
    "public.bs_spec.web_ifc_parity",
    bsBars === answersDoc.expected.bsSpecBarCount && bsWeb.count === answersDoc.expected.bsSpecBarCount && bsDelta < bsTol,
    performance.now() - t1,
    `bars=${bsBars}/34, web-ifc=${bsWeb.count}/34, max bbox delta=${bsDelta.toFixed(3)} mm (tol < ${bsTol} mm)`,
  );

  // Check 1.3: NCDOT Allplan concrete culvert 150 bars / 1,080 swept disks vs web-ifc < 2.0 mm
  const t2 = performance.now();
  const ncText = readFileSync(join(CACHE_DIR, "ncdot_concrete_culvert_allplan.ifc"), "utf8");
  const ncImp = runImport(ncText, "ncdot_concrete_culvert_allplan.ifc");
  unbindModelPacks("bench-import");
  const ncPaths: SweptDiskPath[] = [];
  let ncBarEls = 0;
  for (const r of ncImp.records) {
    const raw = r as unknown as { kind?: string; importedPaths?: readonly SweptDiskPath[] };
    if (raw.kind === "rc.rebar_set" && raw.importedPaths) {
      ncBarEls++;
      ncPaths.push(...raw.importedPaths);
    }
  }
  const ncWeb = await webIfcBarBounds(ncText, "IFCREINFORCINGBAR");
  const ncMut = tessellatedUnionBounds(ncPaths);
  const ncDelta = maxBBoxDeltaMm(ncMut, ncWeb.union);
  record(
    "public.ncdot_culvert.web_ifc_parity",
    ncBarEls === answersDoc.expected.ncdotBarCount && ncPaths.length === answersDoc.expected.ncdotSweptDiskCount && ncDelta < bsTol,
    performance.now() - t2,
    `barEls=${ncBarEls}/150, sweptDisks=${ncPaths.length}/1080, web-ifc meshes=${ncWeb.count}, max bbox delta=${ncDelta.toFixed(3)} mm (tol < ${bsTol} mm)`,
  );
}

// =============================================================================
// AXIS 2 (20 pts): IFC 4.3 Export -> web-ifc -> Native Re-Import Round-Trip
// =============================================================================
async function runAxis2(): Promise<void> {
  const modelId = "bench-rc-roundtrip";
  bindModelPacks(modelId, PACK_SET);
  try {
    const base = buildBaselineHeadwall(modelId);
    const { finalModel } = applyGreenlineEdits(base);
    const exported = withModelPacks(modelId, () => exportIfc({ model: finalModel, project: { id: "rc-bench", name: "RC Headwall Benchmark", number: "RC-01" }, timeStamp: "2026-12-10T00:00:00" }));

    // Check 2.1: web-ifc 0.0.81 tessellates exported IFCREINFORCINGBAR swept disks within < 1.0 mm
    const t0 = performance.now();
    const origPaths: SweptDiskPath[] = [];
    for (const set of rebarSetsInModel(finalModel.elements)) origPaths.push(...expandRebarSetPaths(set.spec));
    const origUnion = tessellatedUnionBounds(origPaths);
    const webOut = await webIfcBarBounds(exported.text, "IFCREINFORCINGBAR");
    const deltaMm = maxBBoxDeltaMm(origUnion, webOut.union);
    const expTol = answersDoc.tolerances.exportRoundTripBboxMm!;
    record(
      "roundtrip.export_web_ifc",
      webOut.count === 8 && deltaMm < expTol,
      performance.now() - t0,
      `exported 8 rebar sets (${origPaths.length} bars), web-ifc tessellated ${webOut.count}/8, max bbox delta=${deltaMm.toFixed(3)} mm (tol < ${expTol} mm)`,
    );

    // Check 2.2: Native MutinyBIM re-import preserves all rebar sets (< 0.1 mm length & < 0.01% mass)
    const t1 = performance.now();
    const reimp = withPackSet(PACK_SET, () => importIfc(exported.text, { model: emptyModel("bench-reimp"), referenceId: "hw-rt", sourceKey: "hw-rt" }));
    const origBbs = buildBbsSchedule(finalModel.elements, "hw-1");
    const reimpEls: Record<string, ModelState["elements"][string]> = {};
    for (const r of reimp.records) reimpEls[r.id] = r;
    const reimpBbs = buildBbsSchedule(reimpEls);
    const massPct = Math.abs(reimpBbs.totalMassKg - origBbs.totalMassKg) / Math.max(1e-6, origBbs.totalMassKg) * 100;
    const lenDeltaMm = Math.abs(reimpBbs.totalLengthM - origBbs.totalLengthM) * 1000;
    const avgPerBarMm = lenDeltaMm / Math.max(1, origBbs.totalBarCount);
    record(
      "roundtrip.reimport_bbs_parity",
      reimpBbs.totalBarCount === origBbs.totalBarCount && avgPerBarMm < answersDoc.tolerances.roundTripLengthMm! && massPct < answersDoc.tolerances.roundTripMassPct!,
      performance.now() - t1,
      `re-imported ${reimpBbs.totalBarCount}/${origBbs.totalBarCount} bars, avg length delta=${avgPerBarMm.toFixed(4)} mm, mass delta=${massPct.toFixed(5)}%`,
    );
  } finally {
    unbindModelPacks(modelId);
  }
}

// =============================================================================
// AXIS 3 (20 pts): BS 8666 Math, Concrete Volume & 30-Case Fault Injection
// =============================================================================
function runAxis3(): void {
  // Check 3.1: All 13 BS 8666 shapes + watertight concrete volume < 0.5%
  const t0 = performance.now();
  let shapeWatertightOk = 0;
  const sampleDims: Record<RebarShapeCode, RebarSetSpec["dims"]> = {
    "00": { A: 1200 }, "11": { A: 700, B: 900 }, "12": { A: 700, B: 400, C: 180 }, "13": { A: 600, B: 200 },
    "21": { A: 400, B: 500, C: 400 }, "25": { A: 400, B: 500, C: 150 }, "26": { A: 400, B: 300, C: 400, D: 180 },
    "31": { A: 200, B: 500, C: 400, D: 200 }, "32": { A: 220, B: 480, C: 360, D: 220 }, "33": { A: 240, B: 480, C: 360, D: 300 },
    "51": { A: 320, B: 450, C: 120 }, "63": { A: 400, B: 350, angleDeg: 45 }, "99": { pointsMm: [{ x: 0, y: 0, z: 0 }, { x: 400, y: 0, z: 0 }, { x: 400, y: 300, z: 150 }] },
  };
  for (const code of REBAR_SHAPE_CODES) {
    const spec: RebarSetSpec = {
      hostId: "hw-1",
      barMark: `S${code}`,
      shapeCode: code,
      diameterMm: 16,
      steelGrade: "B500B",
      barSurface: "TEXTURED",
      layer: "T1",
      coverMm: 55,
      dims: sampleDims[code],
      frame: { originMm: { x: 0, y: 0, z: 0 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 1, z: 0 }, distributionAxis: { x: 0, y: 0, z: 1 } },
      count: 1,
      spacingMm: 150,
    };
    const [bar] = expandRebarSetBars(spec);
    if (!bar) continue;
    const pathLen = sweptDiskPathLengthMm(bar.path);
    const mesh = tessellateSweptDisk([bar.path], { radialSegments: 10, curveSegments: 6 });
    const bEdges = boundaryEdgeCount(mesh.indices);
    const vol = signedVolumeMm3(mesh.positionsMm, mesh.indices);
    if (Math.abs(pathLen - bar.cutLengthMm) < answersDoc.tolerances.bs8666LengthMm! && bEdges === 0 && vol > 0) shapeWatertightOk++;
  }

  const hostSpec: ConcreteStructureSpec = { name: "Headwall", concreteGrade: "C35/45", nominalCoverMm: 55, regions: baseHeadwallRegions() };
  const pens = [{ hostId: "hw-1", regionId: "back_wall", name: "Spigot", shape: "circle" as const, throughAxis: "x" as const, centerUMm: 1400, centerZMm: 1350, diameterMm: 1000 }];
  const analytic = computeConcreteVolumeSummary(hostSpec, pens, { hostId: "hw-1", label: "C.J.", elevationMm: 500, baseSlabTopZMm: 350 });
  const mesh = buildConcreteStructureMesh(hostSpec, pens);
  const meshVolM3 = signedVolumeMm3(mesh.positionsMm, mesh.indices) / 1e9;
  const volDeltaPct = Math.abs(meshVolM3 - analytic.netVolumeM3) / analytic.netVolumeM3 * 100;
  const concreteBoundaryEdges = boundaryEdgeCount(mesh.indices);
  record(
    "math.bs8666_and_concrete_volume",
    shapeWatertightOk === REBAR_SHAPE_CODES.length && concreteBoundaryEdges === 0 && volDeltaPct < answersDoc.tolerances.concreteVolumePct!,
    performance.now() - t0,
    `${shapeWatertightOk}/${REBAR_SHAPE_CODES.length} BS 8666 shapes watertight & exact; concrete mesh=${meshVolM3.toFixed(4)} m³ vs analytic=${analytic.netVolumeM3.toFixed(4)} m³ (delta=${volDeltaPct.toFixed(3)}%, boundaryEdges=${concreteBoundaryEdges})`,
  );

  // Check 3.2: 30-case fault-injection precision & recall
  const t1 = performance.now();
  const modelId = "bench-rc-mutations";
  bindModelPacks(modelId, PACK_SET);
  try {
    const base = buildBaselineHeadwall(modelId);
    const cases: { id: string; rule: string | null; fn: (m: ModelState) => ModelState }[] = [
      { id: "clean-1", rule: null, fn: (m) => m },
      { id: "clean-2", rule: null, fn: (m) => applyOk(m, { type: RC_COMMAND.moveConstructionJoint, id: "hw-cj", deltaZMm: -50 }) },
      { id: "cov-1", rule: RC_LINT.minCover, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm02", frame: { originMm: { x: 640, y: 800, z: 45 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } } }) },
      { id: "cov-2", rule: RC_LINT.minCover, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm04", frame: { originMm: { x: 3180, y: 200, z: 315 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } } }) },
      { id: "cov-3", rule: RC_LINT.minCover, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", dims: { A: 765, B: 950 } }) },
      { id: "cov-4", rule: RC_LINT.minCover, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm46", frame: { originMm: { x: 30, y: 1050, z: 1830 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } } }) },
      { id: "cov-5", rule: RC_LINT.minCover, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", coverMm: 120 }) },
      { id: "out-1", rule: RC_LINT.barOutsideConcrete, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", dims: { A: 700, B: 2600 } }) },
      { id: "out-2", rule: RC_LINT.barOutsideConcrete, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm04", frame: { originMm: { x: 3180, y: 200, z: -800 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } } }) },
      { id: "out-3", rule: RC_LINT.barOutsideConcrete, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm46", frame: { originMm: { x: -40, y: 1050, z: 1830 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } } }) },
      { id: "out-4", rule: RC_LINT.barOutsideConcrete, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm04", frame: { originMm: { x: 3450, y: 200, z: 220 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } } }) },
      { id: "out-5", rule: RC_LINT.barOutsideConcrete, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm04", dims: { A: 2700 } }) },
      { id: "pen-1", rule: RC_LINT.penetrationClash, fn: (m) => applyOk(m, { type: RC_COMMAND.updatePenetration, id: "hw-spigot", diameterMm: 1000 }) },
      { id: "pen-2", rule: RC_LINT.penetrationClash, fn: (m) => applyOk(m, { type: RC_COMMAND.updatePenetration, id: "hw-spigot", centerZMm: 1470 }) },
      { id: "pen-3", rule: RC_LINT.penetrationClash, fn: (m) => applyOk(m, { type: RC_COMMAND.updatePenetration, id: "hw-spigot", centerUMm: 1350, diameterMm: 1000 }) },
      { id: "pen-4", rule: RC_LINT.penetrationClash, fn: (m) => applyOk(m, { type: RC_COMMAND.placePenetration, id: "hw-rect", levelId: "L1", hostId: "hw-1", regionId: "back_wall", name: "Rect", shape: "rectangle", throughAxis: "x", centerUMm: 1400, centerZMm: 1900, widthMm: 500, heightMm: 300 }) },
      { id: "pen-5", rule: RC_LINT.penetrationClash, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm46", frame: { originMm: { x: 85, y: 1050, z: 1680 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } } }) },
      { id: "bar-1", rule: RC_LINT.barClashCongestion, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", frame: { originMm: { x: 640, y: 800, z: 110 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } } }) },
      { id: "bar-2", rule: RC_LINT.barClashCongestion, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm02", frame: { originMm: { x: 600, y: 800, z: 110 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } } }) },
      { id: "bar-3", rule: RC_LINT.barClashCongestion, fn: (m) => applyOk(m, { type: RC_COMMAND.placeRebarSet, id: "hit", levelId: "L1", hostId: "hw-1", barMark: "BM99", shapeCode: "00", diameterMm: 16, layer: "T1", coverMm: 55, dims: { A: 500 }, frame: { originMm: { x: 2900, y: 800, z: 220 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } }, count: 1, spacingMm: 100 }) },
      { id: "bar-4", rule: RC_LINT.barClashCongestion, fn: (m) => applyOk(m, { type: RC_COMMAND.addRebarBars, id: "bm01", bars: [{ id: "hit2", absoluteOriginMm: { x: 640, y: 800, z: 110 } }] }) },
      { id: "bar-5", rule: RC_LINT.barClashCongestion, fn: (m) => applyOk(m, { type: RC_COMMAND.placeRebarSet, id: "tight", levelId: "L1", hostId: "hw-1", barMark: "BM98", shapeCode: "00", diameterMm: 16, layer: "T1", coverMm: 55, dims: { A: 2000 }, frame: { originMm: { x: 3190, y: 200, z: 220 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } }, count: 1, spacingMm: 100 }) },
      { id: "bnd-1", rule: RC_LINT.minBendRadius, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm46", bendRadiusMm: 18 }) },
      { id: "bnd-2", rule: RC_LINT.minBendRadius, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", bendRadiusMm: 25 }) },
      { id: "bnd-3", rule: RC_LINT.minBendRadius, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", diameterMm: 20, bendRadiusMm: 55 }) },
      { id: "bnd-4", rule: RC_LINT.minBendRadius, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", diameterMm: 25, bendRadiusMm: 70 }) },
      { id: "bnd-5", rule: RC_LINT.minBendRadius, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", diameterMm: 32, bendRadiusMm: 95 }) },
      { id: "lap-1", rule: RC_LINT.lapLength, fn: (m) => applyOk(m, { type: RC_COMMAND.moveConstructionJoint, id: "hw-cj", elevationMm: 900 }) },
      { id: "lap-2", rule: RC_LINT.lapLength, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", dims: { A: 700, B: 600 } }) },
      { id: "lap-3", rule: RC_LINT.lapLength, fn: (m) => applyOk(m, { type: RC_COMMAND.placeRebarSet, id: "laps", levelId: "L1", hostId: "hw-1", barMark: "BM88", shapeCode: "00", diameterMm: 16, layer: "T2", coverMm: 55, dims: { A: 400 }, frame: { originMm: { x: 3120, y: 1200, z: 220 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: -1, y: 0, z: 0 } }, count: 1, spacingMm: 100, lapWithMark: "BM04" }) },
      { id: "lap-4", rule: RC_LINT.lapLength, fn: (m) => applyOk(m, { type: RC_COMMAND.updateRebarSet, id: "bm01", diameterMm: 20, dims: { A: 700, B: 950 } }) },
      { id: "lap-5", rule: RC_LINT.lapLength, fn: (m) => applyOk(m, { type: RC_COMMAND.addRebarBars, id: "bm02", bars: [{ id: "slap", absoluteOriginMm: { x: 3120, y: 2000, z: 110 }, dimsOverride: { A: 400, B: 1120 } }], lapWithMark: "BM04" }) },
    ];
    let tp = 0, fp = 0, fn = 0;
    for (const c of cases) {
      const f = runPackLint(c.fn(base), PACK_SET);
      if (c.rule === null) { if (f.length > 0) fp++; }
      else if (f.some((x) => x.rule === c.rule)) tp++;
      else fn++;
    }
    const prec = tp / Math.max(1, tp + fp);
    const rec = tp / Math.max(1, tp + fn);
    record(
      "lint.fault_injection_30",
      cases.length >= 30 && prec === 1 && rec === 1,
      performance.now() - t1,
      `${cases.length} cases: TP=${tp}, FP=${fp}, FN=${fn} (precision=${(prec * 100).toFixed(1)}%, recall=${(rec * 100).toFixed(1)}%)`,
      (prec + rec) / 2,
    );
  } finally {
    unbindModelPacks(modelId);
  }
}

// =============================================================================
// AXIS 4 (15 pts): 4-Stage Greenline/Redline Edit Chain & Determinism
// =============================================================================
function runAxis4(): void {
  const modelId = "bench-rc-greenline";
  bindModelPacks(modelId, PACK_SET);
  try {
    const t0 = performance.now();
    const base = buildBaselineHeadwall(modelId);
    const baseLint = runPackLint(base, PACK_SET);
    const baseSum = buildStructureSummary(base.elements, "hw-1")!;
    const { afterCj, afterNcr3, afterNcr2, finalModel } = applyGreenlineEdits(base);

    const cjSum = buildStructureSummary(afterCj.elements, "hw-1")!;
    const ncr3Clashes = runPackLint(afterNcr3, PACK_SET).filter((f) => f.rule === RC_LINT.penetrationClash);
    const ncr2Clashes = runPackLint(afterNcr2, PACK_SET).filter((f) => f.rule === RC_LINT.penetrationClash);
    const finalErrors = runPackLint(finalModel, PACK_SET).filter((f) => f.severity === "error");
    const finalBbs = buildBbsSchedule(finalModel.elements, "hw-1");

    const chainOk =
      baseLint.length === 0 &&
      baseSum.kickerHeightMm === 200 &&
      cjSum.kickerHeightMm === 150 &&
      cjSum.lowerPourVolumeM3 < baseSum.lowerPourVolumeM3 &&
      ncr3Clashes.length >= 3 &&
      ncr2Clashes.length === 0 &&
      finalErrors.length === 0 &&
      finalBbs.rows.find((r) => r.barMark === "BM11")?.barCount === 22 &&
      finalBbs.rows.find((r) => r.barMark === "BM12")?.barCount === 22 &&
      finalBbs.rows.find((r) => r.barMark === "BM57")?.inverted === true;

    record(
      "greenline.four_stage_chain",
      chainOk,
      performance.now() - t0,
      `kicker ${baseSum.kickerHeightMm}->${cjSum.kickerHeightMm} mm, NCR-3 clashes=${ncr3Clashes.length}->NCR-2=${ncr2Clashes.length}, final errors=${finalErrors.length}, bars=${finalBbs.totalBarCount}, mass=${finalBbs.totalMassKg} kg`,
    );

    const t1 = performance.now();
    const run2 = applyGreenlineEdits(buildBaselineHeadwall(modelId)).finalModel;
    const json1 = canonicalJson(finalModel);
    const json2 = canonicalJson(run2);
    const ifc1 = withModelPacks(modelId, () => exportIfc({ model: finalModel, project: { id: "rc-bench", name: "RC", number: "01" }, timeStamp: "2026-12-10T00:00:00" }).text);
    const ifc2 = withModelPacks(modelId, () => exportIfc({ model: run2, project: { id: "rc-bench", name: "RC", number: "01" }, timeStamp: "2026-12-10T00:00:00" }).text);
    record(
      "greenline.replay_determinism",
      json1 === json2 && ifc1 === ifc2,
      performance.now() - t1,
      `canonicalJson match=${json1 === json2} (${json1.length} bytes), IFC match=${ifc1 === ifc2} (${ifc1.length} bytes)`,
    );
  } finally {
    unbindModelPacks(modelId);
  }
}

// =============================================================================
// AXIS 5 (10 pts): Headless 2D Plan & Section SVG->PNG + 3D GLB Visual Proof
// =============================================================================
async function runAxis5(): Promise<void> {
  const modelId = "bench-rc-visual";
  bindModelPacks(modelId, PACK_SET);
  try {
    const t0 = performance.now();
    const addViews = (m: ModelState): ModelState => {
      let cur = applyOk(m, {
        type: "create_view",
        viewId: "v-plan",
        name: "RC Headwall Plan",
        viewType: "floor_plan",
        crop: { min: { x: -500, y: -500 }, max: { x: 4000, y: 3300 } },
        props: { level: "Level 1", scale: 50 },
      });
      cur = applyOk(cur, {
        type: "create_view",
        viewId: "v-sec-long",
        name: "Section A-A (Longitudinal)",
        viewType: "section",
        crop: { min: { x: -200, y: -950 }, max: { x: 4400, y: 3150 } },
        props: {
          level: "Level 1",
          scale: 50,
          section: { start: { x: -400, y: 1400 }, end: { x: 3800, y: 1400 }, direction: 1, depthMm: 2000 },
        },
      });
      cur = applyOk(cur, {
        type: "create_view",
        viewId: "v-sec-trans",
        name: "Section B-B (Spigot Elevation)",
        viewType: "section",
        crop: { min: { x: -100, y: -950 }, max: { x: 3600, y: 3150 } },
        props: {
          level: "Level 1",
          scale: 50,
          section: { start: { x: 600, y: -300 }, end: { x: 600, y: 3100 }, direction: 1, depthMm: 1000 },
        },
      });
      return cur;
    };

    const before = addViews(buildBaselineHeadwall(modelId));
    const after = addViews(applyGreenlineEdits(buildBaselineHeadwall(modelId)).finalModel);

    const { Resvg } = await import("@resvg/resvg-js");
    if (renderDir) mkdirSync(renderDir, { recursive: true });

    const views = [
      { id: "v-plan", slug: "plan" },
      { id: "v-sec-long", slug: "section_longitudinal" },
      { id: "v-sec-trans", slug: "section_spigot" },
    ];
    let renderedCount = 0;
    let diffViews = 0;
    const summaryParts: string[] = [];

    for (const v of views) {
      const svgBefore = withModelPacks(modelId, () => sceneToSvg(buildViewScene(before, v.id).scene));
      const svgAfter = withModelPacks(modelId, () => sceneToSvg(buildViewScene(after, v.id).scene));
      const pngBefore = new Resvg(svgBefore, { fitTo: { mode: "width", value: 1200 }, background: "#ffffff" }).render();
      const pngAfter = new Resvg(svgAfter, { fitTo: { mode: "width", value: 1200 }, background: "#ffffff" }).render();
      const bufB = pngBefore.asPng();
      const bufA = pngAfter.asPng();
      const valid = bufB.length > 1000 && bufA.length > 1000 && pngBefore.width >= 800 && pngAfter.width >= 800;
      if (valid) renderedCount++;
      const hashB = createHash("sha256").update(bufB).digest("hex").slice(0, 8);
      const hashA = createHash("sha256").update(bufA).digest("hex").slice(0, 8);
      if (hashB !== hashA) diffViews++;
      summaryParts.push(`${v.slug}:${pngAfter.width}x${pngAfter.height}(${hashB}->${hashA})`);
      if (renderDir) {
        writeFileSync(join(renderDir, `${v.slug}_before.png`), bufB);
        writeFileSync(join(renderDir, `${v.slug}_after.png`), bufA);
        writeFileSync(join(renderDir, `${v.slug}_before.svg`), svgBefore);
        writeFileSync(join(renderDir, `${v.slug}_after.svg`), svgAfter);
      }
    }

    record(
      "visual.plan_section_png_diff",
      renderedCount === 3 && diffViews >= 2,
      performance.now() - t0,
      `rendered ${renderedCount}/3 view pairs, ${diffViews}/3 show pixel diffs (${summaryParts.join(", ")})`,
    );

    // Check 5.2: 3D GLB export integrity
    const t1 = performance.now();
    const glb = exportGlb(after, { kind: "model" }, { detail: "fine" });
    const magic = Buffer.from(glb.bytes.subarray(0, 4)).toString("ascii");
    const totalTris = glb.scene.triangleCount;
    const hasTranslucentConcrete = glb.scene.materials.some((m) => m.alphaMode === "BLEND" && m.baseColorFactor[3] < 0.8);
    const hasOpaqueRebar = glb.scene.materials.some((m) => m.alphaMode === "OPAQUE");
    if (renderDir) writeFileSync(join(renderDir, "headwall_after.glb"), glb.bytes);
    record(
      "visual.glb_export_integrity",
      magic === "glTF" && glb.bytes.length > 10_000 && totalTris > 1000 && hasTranslucentConcrete && hasOpaqueRebar,
      performance.now() - t1,
      `magic=${magic}, bytes=${glb.bytes.length}, nodes=${glb.scene.nodes.length}, tris=${totalTris}, translucentConcrete=${hasTranslucentConcrete}, opaqueRebar=${hasOpaqueRebar}`,
    );
  } finally {
    unbindModelPacks(modelId);
  }
}

// =============================================================================
// AXIS 6 (10 pts): 5,000-Bar Performance & Incremental vs. Cold Lint Parity
// =============================================================================
function runAxis6(): void {
  const modelId = "bench-rc-perf";
  bindModelPacks(modelId, PACK_SET);
  try {
    // Check 6.1: 5,000-bar RC cage lints under 1,200 ms
    let m = emptyModel(modelId);
    m = applyOk(m, {
      type: RC_COMMAND.createConcreteStructure,
      id: "mega",
      levelId: "L1",
      name: "5000-Bar Culvert Deck",
      concreteGrade: "C40/50",
      nominalCoverMm: 50,
      regions: [{ id: "deck", name: "Deck", role: "culvert_roof", minXMm: 0, maxXMm: 420_000, minYMm: 0, maxYMm: 12_000, baseZMm: 0, topZMm: 600 }],
    });
    for (let s = 0; s < 10; s++) {
      m = applyOk(m, {
        type: RC_COMMAND.placeRebarSet,
        id: `set-${s}`,
        levelId: "L1",
        hostId: "mega",
        barMark: `BM${10 + s}`,
        shapeCode: "00",
        diameterMm: 16,
        layer: s % 2 === 0 ? "T1" : "B1",
        coverMm: 50,
        dims: { A: 8000 },
        frame: {
          originMm: { x: 200 + s * 40_000, y: 2000, z: s % 2 === 0 ? 480 : 120 },
          uAxis: { x: 0, y: 1, z: 0 },
          vAxis: { x: 0, y: 0, z: 1 },
          distributionAxis: { x: 1, y: 0, z: 0 },
        },
        count: 500,
        spacingMm: 75,
      });
    }
    const bbs = buildBbsSchedule(m.elements, "mega");
    const t0 = performance.now();
    const findings = runPackLint(m, PACK_SET);
    const elapsedMs = performance.now() - t0;
    const budgetMs = answersDoc.tolerances.lint5000BarsMs!;
    record(
      "perf.5000_bars_spatial_hash",
      bbs.totalBarCount === 5000 && findings.length === 0 && elapsedMs < budgetMs,
      elapsedMs,
      `${bbs.totalBarCount} bars linted in ${elapsedMs.toFixed(1)} ms (budget < ${budgetMs} ms, findings=${findings.length})`,
    );

    // Check 6.2: Incremental vs. cold LintEngine parity across 100 randomized edits
    const t1 = performance.now();
    let cur = buildBaselineHeadwall(modelId);
    let seed = 0x51a7c0de;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };
    const incEngine = new LintEngine();
    withPackSet(PACK_SET, () => incEngine.build(cur));
    let mismatches = 0;
    for (let step = 0; step < 100; step++) {
      const r = rand();
      let cmd: unknown;
      if (r < 0.25) cmd = { type: RC_COMMAND.moveConstructionJoint, id: "hw-cj", elevationMm: 450 + Math.round(rand() * 300) };
      else if (r < 0.5) cmd = { type: RC_COMMAND.updatePenetration, id: "hw-spigot", diameterMm: 700 + Math.round(rand() * 380) };
      else if (r < 0.75) cmd = { type: RC_COMMAND.extendRebarSet, id: "bm01", count: 8 + Math.floor(rand() * 14) };
      else cmd = { type: RC_COMMAND.invertRebarLayout, id: "bm57", inverted: step % 2 === 0, originShiftMm: { x: 0, y: 0, z: step % 2 === 0 ? 320 : -320 } };
      const res = withModelPacks(modelId, () => withUpgradePolicy(() => true, () => executeCommand(cur, cmd as Command)));
      if (!res.ok) continue;
      cur = res.model;
      const touched = (res as unknown as { touchedElementIds?: readonly string[]; createdIds?: readonly string[]; updatedIds?: readonly string[] });
      const changedIds = touched.touchedElementIds ?? [...(touched.createdIds ?? []), ...(touched.updatedIds ?? [])];
      const incFindings = withPackSet(PACK_SET, () => {
        incEngine.advance(cur, changedIds.length > 0 ? changedIds : Object.keys(cur.elements));
        return incEngine.check({ config: DEFAULT_LINT_CONFIG }).map((f) => `${f.rule}:${f.id}:${f.severity}`).sort();
      });
      const coldFindings = runPackLint(cur, PACK_SET).map((f) => `${f.rule}:${f.id}:${f.severity}`).sort();
      if (JSON.stringify(incFindings) !== JSON.stringify(coldFindings)) mismatches++;
    }
    record(
      "perf.incremental_cold_parity",
      mismatches === 0,
      performance.now() - t1,
      `100 randomized stateful RC edits: ${mismatches} incremental-vs-cold lint mismatches`,
    );
  } finally {
    unbindModelPacks(modelId);
  }
}

// =============================================================================
// Run All Axes & Report Composite Score
// =============================================================================
async function main(): Promise<void> {
  const startAll = performance.now();
  await runAxis1();
  await runAxis2();
  runAxis3();
  runAxis4();
  await runAxis5();
  runAxis6();

  const totalEarned = Math.round(results.reduce((s, r) => s + r.earned, 0) * 100) / 100;
  const totalWeight = results.reduce((s, r) => s + r.weight, 0);
  const passed = results.filter((r) => r.pass).length;
  const failed = results.length - passed;
  const totalMs = Math.round(performance.now() - startAll);

  const report = {
    benchmark: "rc-headwall",
    score: totalEarned,
    maxScore: totalWeight,
    passed,
    failed,
    totalMs,
    checks: results,
  };

  if (jsonOut) {
    writeFileSync(jsonOut, JSON.stringify(report, null, 2) + "\n", "utf8");
  }

  for (const r of results) {
    const tag = r.pass ? "PASS" : "FAIL";
    const line = ci
      ? `[${tag}] ${r.id} (${r.earned}/${r.weight})`
      : `[${tag}] ${r.id.padEnd(36)} ${String(r.earned).padStart(5)}/${String(r.weight).padEnd(2)}  (${r.ms} ms)  ${r.detail}`;
    console.log(line);
  }
  console.log(`\nRC-HEADWALL COMPOSITE SCORE: ${totalEarned} / ${totalWeight} (${passed}/${results.length} passed, ${totalMs} ms)`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("BENCHMARK ERROR:", err);
  process.exit(3);
});
