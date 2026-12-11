#!/usr/bin/env node
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reproducibly fetches, SHA-256-verifies, and unpacks the open public IFC 4.3
 * bridge, alignment, geotechnical, and multi-span viaduct benchmark corpus into
 * `.fixtures-cache/bridge-datasets/` (gitignored, never committed).
 *
 * Usage:
 *   node benchmarks/bridge-ifc43/fetch-datasets.mjs [--check] [--tier 1|2|3]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CACHE_DIR = join(REPO_ROOT, ".fixtures-cache", "bridge-datasets");
const MANIFEST_PATH = join(HERE, "datasets.json");

const checkOnly = process.argv.includes("--check");
let tierFilter = null;
const tierIdx = process.argv.indexOf("--tier");
if (tierIdx >= 0) {
  const raw = Number(process.argv[tierIdx + 1]);
  if (![1, 2, 3].includes(raw)) {
    console.error("--tier must be 1, 2, or 3");
    process.exit(3);
  }
  tierFilter = raw;
}

const allEntries = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
const manifest = tierFilter === null ? allEntries : allEntries.filter((e) => e.tier === tierFilter);
if (!checkOnly) mkdirSync(CACHE_DIR, { recursive: true });

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function ensureExtracted(entry, archivePath) {
  if (!entry.extractedIfc || !entry.zipEntry) return;
  const extractedPath = join(CACHE_DIR, entry.extractedIfc);
  if (existsSync(extractedPath) && (!entry.extractedBytes || readFileSync(extractedPath).length === entry.extractedBytes)) {
    return;
  }
  const extracted = execFileSync("unzip", ["-p", archivePath, entry.zipEntry], {
    maxBuffer: 256 * 1024 * 1024,
  });
  writeFileSync(extractedPath, extracted);
}

let ok = 0;
let fetched = 0;
let failed = 0;

for (const entry of manifest) {
  const target = join(CACHE_DIR, entry.file);
  if (existsSync(target)) {
    const hash = sha256(readFileSync(target));
    if (hash === entry.sha256) {
      if (entry.extractedIfc) {
        const extractedPath = join(CACHE_DIR, entry.extractedIfc);
        if (!existsSync(extractedPath)) {
          if (checkOnly) {
            console.error(`Missing extracted IFC for ${entry.id}: ${entry.extractedIfc}`);
            failed++;
            continue;
          }
          ensureExtracted(entry, target);
        }
      }
      ok++;
      continue;
    }
    if (checkOnly) {
      console.error(`SHA-256 mismatch for ${entry.file}: expected ${entry.sha256}, got ${hash}`);
      failed++;
      continue;
    }
  } else if (checkOnly) {
    console.error(`Missing cached dataset: ${entry.file}`);
    failed++;
    continue;
  }

  process.stdout.write(`Fetching [T${entry.tier}] ${entry.file} ... `);
  try {
    const res = await fetch(entry.url, { headers: { "user-agent": "mutinybim-bridge-corpus/1.0" } });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = sha256(buf);
    if (hash !== entry.sha256) {
      throw new Error(`SHA-256 mismatch (expected ${entry.sha256}, got ${hash})`);
    }
    writeFileSync(target, buf);
    ensureExtracted(entry, target);
    fetched++;
    ok++;
    console.log(`OK (${buf.length} bytes)`);
  } catch (err) {
    failed++;
    console.log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log(`Bridge IFC 4.3 corpus: ${ok}/${manifest.length} verified (${fetched} fetched, ${failed} failed).`);
process.exit(failed > 0 ? 1 : 0);
