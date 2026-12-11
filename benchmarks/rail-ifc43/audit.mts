import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { performance } from "node:perf_hooks";
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { entityCounts, importIfc, readIfcSource, readStep } from "@permitzip/bim-ifc";
import { asElementId, asRevision, DEFAULT_SETTINGS, type Level, type ModelState } from "@permitzip/bim-kernel";

installFirstPartyAddOns();

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, "datasets.json");
const CACHE_DIR = path.resolve(HERE, "../../.fixtures-cache/rail-datasets");

interface Dataset {
  readonly id: string;
  readonly tier: number;
  readonly file: string;
  readonly extractedIfc?: string;
}

function makeModel(id: string): ModelState {
  const lv: Level = { id: asElementId("lv-0"), kind: "level", version: 1, authoredRev: {}, name: "Rail Datum", elevationMm: 0 };
  return { modelId: id, revision: asRevision(0), elements: { [lv.id]: lv }, connections: [], settings: DEFAULT_SETTINGS };
}

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8")) as Dataset[];
const stayReasons = new Map<string, number>();
const unmappedEntities = new Map<string, number>();
const unreadReasons = new Map<string, number>();
const stepEntityTotals = new Map<string, number>();

let totalProducts = 0;
let totalConverted = 0;
let totalNoPlacement = 0;

console.log("# MutinyBIM IFC 4.3 Railway Import-Gap & Performance Audit\n");
console.log("| Tier | Dataset | Size (KB) | STEP Entities | Products | Converted | Stay Linked | Unread Geom | No Placement | readStep (ms) | readSource (ms) | plan (ms) |");
console.log("|---:|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|");

for (const ds of manifest) {
  const p = path.join(CACHE_DIR, ds.extractedIfc ?? ds.file);
  if (!existsSync(p)) continue;
  const text = readFileSync(p, "utf8");
  const sizeKb = Math.round((Buffer.byteLength(text, "utf8") / 1024) * 10) / 10;

  const t0 = performance.now();
  const step = readStep(text);
  const readStepMs = Math.round((performance.now() - t0) * 10) / 10;

  const counts = entityCounts(step);
  for (const [k, v] of Object.entries(counts)) {
    stepEntityTotals.set(k, (stepEntityTotals.get(k) ?? 0) + v);
  }

  const t1 = performance.now();
  const src = readIfcSource(text, { sourceId: ds.id, label: ds.id, disciplines: ["civil", "electrical", "structural", "architecture"] });
  const readSourceMs = Math.round((performance.now() - t1) * 10) / 10;

  let unread = 0;
  let noPlace = 0;
  for (const prod of src.products) {
    if (!prod.placement) noPlace++;
    if (prod.geometry.unread) {
      unread++;
      unreadReasons.set(prod.geometry.unread, (unreadReasons.get(prod.geometry.unread) ?? 0) + 1);
    }
  }

  const res = importIfc(text, {
    model: makeModel(ds.id),
    sourceId: ds.id,
    label: ds.id,
    referenceId: `ref-${ds.id}`,
    sourceKey: ds.id,
    disciplines: ["civil", "electrical", "structural", "architecture"],
  });

  totalProducts += src.products.length;
  totalConverted += res.report.converted;
  totalNoPlacement += noPlace;

  for (const cls of res.report.classes) {
    for (const st of cls.linked) {
      stayReasons.set(st.reason, (stayReasons.get(st.reason) ?? 0) + st.count);
      if (cls.classId === null) {
        unmappedEntities.set(cls.label, (unmappedEntities.get(cls.label) ?? 0) + st.count);
      }
    }
  }

  console.log(
    `| T${ds.tier} | \`${ds.id}\` | ${sizeKb} | ${step.entities.size} | ${src.products.length} | ${res.report.converted} | ${res.report.stayLinked} | ${unread} | ${noPlace} | ${readStepMs} | ${readSourceMs} | ${Math.round(res.planMs * 10) / 10} |`,
  );
}

const pct = totalProducts > 0 ? ((totalConverted / totalProducts) * 100).toFixed(1) : "0.0";
console.log(`\n**Totals:** ${totalConverted} / ${totalProducts} products converted (**${pct}%**), ${totalNoPlacement} missing placements.\n`);

console.log("## Top Unread Geometry Reasons");
for (const [k, v] of [...unreadReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`- **${v}×** \`${k}\``);
}

console.log("\n## Top Plan Stay-Linked Reasons");
for (const [k, v] of [...stayReasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12)) {
  console.log(`- **${v}×** ${k}`);
}

console.log("\n## Unmapped IFC Product Entities (No Registry Class)");
for (const [k, v] of [...unmappedEntities.entries()].sort((a, b) => b[1] - a[1]).slice(0, 20)) {
  console.log(`- **${v}×** \`${k}\``);
}
