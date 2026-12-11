/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * IFC 4.3 Bridge Corpus Import-Gap & Performance Audit (`benchmarks/bridge-ifc43/audit.mts`).
 *
 * Runs MutinyBIM's current pure-TypeScript IFC importer (`readStep`, `readIfcSource`,
 * and `importIfc`) against the pinned Tier 1–3 public IFC 4.3 bridge corpus to quantify:
 *   1. Spatial structure & alignment/placement coverage (IfcBridge, IfcAlignment, IfcLinearPlacement)
 *   2. Exact unread geometry representation forms (IfcSectionedSolidHorizontal, NURBS, BReps, etc.)
 *   3. Exact unmapped / proxied IFC bridge product classes (IfcBearing, IfcPile, IfcTendon, etc.)
 *   4. Pure-TS parse & import latency + heap usage from 3 KB up to 33 MB viaducts.
 *
 * Purely read-only benchmark; touches zero kernel or IFC source files so rebasing
 * onto upstream remains conflict-free.
 *
 * Usage:
 *   node node_modules/tsx/dist/cli.mjs benchmarks/bridge-ifc43/audit.mts [--tier 1|2|3] [--json <out.json>] [--md <out.md>]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { DEFAULT_SETTINGS, asRevision, type ModelState } from "@permitzip/bim-kernel";
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { entityCounts, importIfc, readIfcSource, readStep } from "@permitzip/bim-ifc";

interface DatasetEntry {
  readonly id: string;
  readonly tier: 1 | 2 | 3;
  readonly category: string;
  readonly file: string;
  readonly extractedIfc?: string;
  readonly zipEntry?: string;
  readonly url: string;
  readonly bytes: number;
  readonly extractedBytes?: number;
  readonly sha256: string;
  readonly schema: string;
  readonly hs2Capabilities: readonly string[];
  readonly license: string;
}

interface DatasetAuditResult {
  readonly id: string;
  readonly tier: 1 | 2 | 3;
  readonly category: string;
  readonly schema: string;
  readonly ifcBytes: number;
  readonly stepEntities: number;
  readonly timingsMs: {
    readonly readStep: number;
    readonly readIfcSource: number;
    readonly planImport: number;
    readonly total: number;
  };
  readonly heapDeltaMb: number;
  readonly keyInfraStepCounts: Record<string, number>;
  readonly storeysRead: number;
  readonly productsRead: number;
  readonly geometryBreakdown: {
    readonly withExtrusions: number;
    readonly withSweptDisks: number;
    readonly withBoundsOnly: number;
    readonly withUnreadGeometry: number;
    readonly withNoGeometry: number;
    readonly withMissingPlacement: number;
  };
  readonly unreadReasons: Record<string, number>;
  readonly unreadableObjects: number;
  readonly productEntities: Record<string, number>;
  readonly importPlan: {
    readonly records: number;
    readonly nativeConverted: number;
    readonly stayLinked: number;
    readonly linkedReasons: Record<string, number>;
    readonly summary?: string;
    readonly error?: string;
  };
}

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CACHE_DIR = join(REPO_ROOT, ".fixtures-cache", "bridge-datasets");
const MANIFEST_PATH = join(HERE, "datasets.json");

let tierFilter: number | null = null;
let jsonOut: string | undefined;
let mdOut: string | undefined;

for (let i = 2; i < process.argv.length; i++) {
  const arg = process.argv[i]!;
  if (arg === "--tier") {
    const raw = Number(process.argv[++i]);
    if (![1, 2, 3].includes(raw)) {
      console.error("--tier must be 1, 2, or 3");
      process.exit(3);
    }
    tierFilter = raw;
  } else if (arg === "--json") {
    jsonOut = process.argv[++i];
  } else if (arg === "--md") {
    mdOut = process.argv[++i];
  } else {
    console.error(`Unknown flag: ${arg}`);
    process.exit(3);
  }
}

const KEY_INFRA_STEP_TYPES = [
  "IFCBRIDGE",
  "IFCBRIDGEPART",
  "IFCFACILITY",
  "IFCFACILITYPART",
  "IFCRAILWAY",
  "IFCRAILWAYPART",
  "IFCALIGNMENT",
  "IFCALIGNMENTHORIZONTAL",
  "IFCALIGNMENTVERTICAL",
  "IFCALIGNMENTCANT",
  "IFCALIGNMENTSEGMENT",
  "IFCCLOTHOID",
  "IFCSPIRAL",
  "IFCTHIRDORDERPOLYNOMIALSPIRAL",
  "IFCCOSINESPIRAL",
  "IFCSINESPIRAL",
  "IFCLINEARPLACEMENT",
  "IFCAXIS2PLACEMENTLINEAR",
  "IFCPOSITIONINGELEMENT",
  "IFCSECTIONEDSOLIDHORIZONTAL",
  "IFCFIXEDREFERENCESWEPTAREASOLID",
  "IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID",
  "IFCSEGMENTEDREFERENCECURVE",
  "IFCGRADIENTCURVE",
  "IFCCOMPOSITECURVE",
  "IFCTRIANGULATEDFACESET",
  "IFCTRIANGULATEDIRREGULARNETWORK",
  "IFCPOLYGONALFACESET",
  "IFCADVANCEDBREP",
  "IFCFACETEDBREP",
  "IFCEXTRUDEDAREASOLID",
  "IFCEXTRUDEDAREASOLIDTAPERED",
  "IFCSWEPTDISKSOLID",
  "IFCREVOLVEDAREASOLID",
  "IFCBOOLEANCLIPPINGRESULT",
  "IFCBOOLEANRESULT",
  "IFCMAPCONVERSION",
  "IFCPROJECTEDCRS",
  "IFCRIGIDOPERATION",
  "IFCBEARING",
  "IFCPILE",
  "IFCCAISSONFOUNDATION",
  "IFCFOOTING",
  "IFCTENDON",
  "IFCTENDONCONDUIT",
  "IFCTENDONANCHOR",
  "IFCREINFORCINGBAR",
  "IFCREINFORCINGMESH",
  "IFCELEMENTASSEMBLY",
  "IFCDISCRETEACCESSORY",
  "IFCCOURSE",
  "IFCPAVEMENT",
  "IFCKERB",
  "IFCBOREHOLE",
  "IFCGEOTECHNICALSTRATUM",
  "IFCGEOGRAPHICELEMENT",
  "IFCEARTHWORKSCUT",
  "IFCEARTHWORKSFILL",
  "IFCBEAM",
  "IFCCOLUMN",
  "IFCSLAB",
  "IFCWALL",
  "IFCMEMBER",
  "IFCPLATE",
  "IFCRAILING",
] as const;

installFirstPartyAddOns();

const allEntries = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as DatasetEntry[];
const entries = tierFilter === null ? allEntries : allEntries.filter((e) => e.tier === tierFilter);

function increment(map: Record<string, number>, key: string, by = 1): void {
  map[key] = (map[key] ?? 0) + by;
}

function emptyModel(id: string): ModelState {
  return {
    modelId: id,
    revision: asRevision(0),
    elements: {},
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

const results: DatasetAuditResult[] = [];
const aggInfraStep: Record<string, number> = {};
const aggUnreadReasons: Record<string, number> = {};
const aggLinkedReasons: Record<string, number> = {};
const aggProductEntities: Record<string, number> = {};
const aggUnmappedEntities: Record<string, number> = {};

for (const entry of entries) {
  const ifcFilename = entry.extractedIfc ?? entry.file;
  const ifcPath = join(CACHE_DIR, ifcFilename);
  if (!existsSync(ifcPath)) {
    console.error(`Missing cached file ${ifcPath}. Run: node benchmarks/bridge-ifc43/fetch-datasets.mjs`);
    process.exit(3);
  }

  const text = readFileSync(ifcPath, "utf8");
  const heapBefore = process.memoryUsage().heapUsed;

  const t0 = performance.now();
  const step = readStep(text);
  const t1 = performance.now();

  const counts = entityCounts(step);
  const keyInfraStepCounts: Record<string, number> = {};
  for (const k of KEY_INFRA_STEP_TYPES) {
    const n = counts[k] ?? 0;
    if (n > 0) {
      keyInfraStepCounts[k] = n;
      increment(aggInfraStep, k, n);
    }
  }

  const readOpts = {
    sourceId: entry.id,
    label: entry.id,
    disciplines: ["civil", "structural"],
    collectObjectEvidence: true,
  };

  let source: ReturnType<typeof readIfcSource> | null = null;
  let readErr: string | undefined;
  const t2 = performance.now();
  try {
    source = readIfcSource(text, readOpts);
  } catch (err) {
    readErr = err instanceof Error ? err.message : String(err);
  }
  const t3 = performance.now();

  let planMs = 0;
  let records = 0;
  let nativeConverted = 0;
  let stayLinked = 0;
  let summaryText: string | undefined;
  let planErr = readErr;
  const linkedReasons: Record<string, number> = {};

  const geometryBreakdown = {
    withExtrusions: 0,
    withSweptDisks: 0,
    withBoundsOnly: 0,
    withUnreadGeometry: 0,
    withNoGeometry: 0,
    withMissingPlacement: 0,
  };
  const unreadReasons: Record<string, number> = {};
  const productEntities: Record<string, number> = {};

  if (source) {
    for (const p of source.products) {
      increment(productEntities, p.entity);
      increment(aggProductEntities, p.entity);
      if (!p.placement) geometryBreakdown.withMissingPlacement++;
      const hasExt = p.geometry.extrusions.length > 0;
      const hasDisk = (p.geometry.sweptDisks?.length ?? 0) > 0;
      const hasBounds = p.geometry.bounds !== null;
      if (hasExt) geometryBreakdown.withExtrusions++;
      else if (hasDisk) geometryBreakdown.withSweptDisks++;
      else if (p.geometry.unread) {
        geometryBreakdown.withUnreadGeometry++;
      } else if (hasBounds) {
        geometryBreakdown.withBoundsOnly++;
      } else {
        geometryBreakdown.withNoGeometry++;
      }
      if (p.geometry.unread) {
        const reason = p.geometry.unread.trim();
        increment(unreadReasons, reason);
        increment(aggUnreadReasons, reason);
      }
    }

    try {
      const plan = importIfc(text, {
        ...readOpts,
        model: emptyModel(`audit-${entry.id}`),
        referenceId: `ref-${entry.id}`,
        sourceKey: entry.id,
      });
      planMs = plan.planMs;
      records = plan.records.length;
      nativeConverted = plan.report.converted;
      stayLinked = plan.report.stayLinked;
      summaryText = plan.report.summary;
      for (const cls of plan.report.classes) {
        for (const l of cls.linked) {
          const key = `${cls.label}: ${l.reason}`;
          increment(linkedReasons, key, l.count);
          increment(aggLinkedReasons, l.reason, l.count);
          if (cls.classId === null) {
            increment(aggUnmappedEntities, cls.label, l.count);
          }
        }
      }
    } catch (err) {
      planErr = err instanceof Error ? err.message : String(err);
    }
  }

  const heapAfter = process.memoryUsage().heapUsed;
  const heapDeltaMb = round1(Math.max(0, heapAfter - heapBefore) / (1024 * 1024));
  const readStepMs = round1(t1 - t0);
  const readSourceMs = round1(t3 - t2);
  const planMsRounded = round1(planMs);

  results.push({
    id: entry.id,
    tier: entry.tier,
    category: entry.category,
    schema: entry.schema,
    ifcBytes: Buffer.byteLength(text, "utf8"),
    stepEntities: step.entities.size,
    timingsMs: {
      readStep: readStepMs,
      readIfcSource: readSourceMs,
      planImport: planMsRounded,
      total: round1(readStepMs + readSourceMs + planMsRounded),
    },
    heapDeltaMb,
    keyInfraStepCounts,
    storeysRead: source?.storeys.length ?? 0,
    productsRead: source?.products.length ?? 0,
    geometryBreakdown,
    unreadReasons,
    unreadableObjects: source?.unreadableObjects?.length ?? 0,
    productEntities,
    importPlan: {
      records,
      nativeConverted,
      stayLinked,
      linkedReasons,
      ...(summaryText ? { summary: summaryText } : {}),
      ...(planErr ? { error: planErr } : {}),
    },
  });
}

function topEntries(map: Record<string, number>, limit = 25): Array<[string, number]> {
  return Object.entries(map)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit);
}

const summary = {
  generatedAt: new Date().toISOString(),
  corpusCount: results.length,
  totals: {
    ifcBytes: results.reduce((s, r) => s + r.ifcBytes, 0),
    stepEntities: results.reduce((s, r) => s + r.stepEntities, 0),
    productsRead: results.reduce((s, r) => s + r.productsRead, 0),
    nativeConverted: results.reduce((s, r) => s + r.importPlan.nativeConverted, 0),
    stayLinked: results.reduce((s, r) => s + r.importPlan.stayLinked, 0),
    withExtrusions: results.reduce((s, r) => s + r.geometryBreakdown.withExtrusions, 0),
    withSweptDisks: results.reduce((s, r) => s + r.geometryBreakdown.withSweptDisks, 0),
    withBoundsOnly: results.reduce((s, r) => s + r.geometryBreakdown.withBoundsOnly, 0),
    withUnreadGeometry: results.reduce((s, r) => s + r.geometryBreakdown.withUnreadGeometry, 0),
    withNoGeometry: results.reduce((s, r) => s + r.geometryBreakdown.withNoGeometry, 0),
    withMissingPlacement: results.reduce((s, r) => s + r.geometryBreakdown.withMissingPlacement, 0),
  },
  topInfraStepEntities: Object.fromEntries(topEntries(aggInfraStep, 50)),
  topProductEntities: Object.fromEntries(topEntries(aggProductEntities, 40)),
  topUnmappedEntities: Object.fromEntries(topEntries(aggUnmappedEntities, 30)),
  topUnreadGeometryReasons: Object.fromEntries(topEntries(aggUnreadReasons, 30)),
  topLinkedReasons: Object.fromEntries(topEntries(aggLinkedReasons, 30)),
  datasets: results,
};

function renderMarkdown(): string {
  const lines: string[] = [];
  lines.push("# MutinyBIM IFC 4.3 Bridge Import-Gap & Performance Audit");
  lines.push("");
  lines.push("| Tier | Dataset | Size (KB) | STEP Entities | Products | Converted | Stay Linked | Unread Geom | No Placement | readStep (ms) | readSource (ms) | plan (ms) |");
  lines.push("|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");
  for (const r of results) {
    lines.push(
      `| T${r.tier} | \`${r.id}\` | ${round1(r.ifcBytes / 1024)} | ${r.stepEntities} | ${r.productsRead} | ${r.importPlan.nativeConverted} | ${r.importPlan.stayLinked} | ${r.geometryBreakdown.withUnreadGeometry} | ${r.geometryBreakdown.withMissingPlacement} | ${r.timingsMs.readStep} | ${r.timingsMs.readIfcSource} | ${r.timingsMs.planImport} |`,
    );
  }
  lines.push("");
  lines.push("## Top Unread Geometry Reasons");
  for (const [reason, count] of topEntries(aggUnreadReasons, 20)) {
    lines.push(`- **${count}×** \`${reason}\``);
  }
  lines.push("");
  lines.push("## Top Plan Stay-Linked Reasons");
  for (const [reason, count] of topEntries(aggLinkedReasons, 20)) {
    lines.push(`- **${count}×** ${reason}`);
  }
  lines.push("");
  lines.push("## Unmapped IFC Product Entities (No Registry Class)");
  for (const [entity, count] of topEntries(aggUnmappedEntities, 25)) {
    lines.push(`- **${count}×** \`${entity}\``);
  }
  lines.push("");
  lines.push("## Top Product Entities Across Bridge Corpus");
  for (const [entity, count] of topEntries(aggProductEntities, 25)) {
    lines.push(`- **${count}×** \`${entity}\``);
  }
  lines.push("");
  lines.push("## Key Infrastructure STEP Entities Present in Files");
  for (const [entity, count] of topEntries(aggInfraStep, 35)) {
    lines.push(`- **${count}×** \`${entity}\``);
  }
  return lines.join("\n") + "\n";
}

const md = renderMarkdown();
console.log(md);

if (jsonOut) {
  mkdirSync(dirname(resolve(jsonOut)), { recursive: true });
  writeFileSync(resolve(jsonOut), JSON.stringify(summary, null, 2) + "\n");
}
if (mdOut) {
  mkdirSync(dirname(resolve(mdOut)), { recursive: true });
  writeFileSync(resolve(mdOut), md);
}
