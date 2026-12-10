#!/usr/bin/env node
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Reproducibly fetches and SHA-256-verifies the open public IFC4 / IFC4.3 /
 * IFC2X3 reinforcement benchmark corpus into `.fixtures-cache/rc-datasets/`
 * (gitignored, never committed).
 *
 * Usage:
 *   node benchmarks/rc-headwall/fetch-datasets.mjs [--check]
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");
const CACHE_DIR = join(REPO_ROOT, ".fixtures-cache", "rc-datasets");
const MANIFEST_PATH = join(HERE, "datasets.json");
const checkOnly = process.argv.includes("--check");

const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));
if (!checkOnly) mkdirSync(CACHE_DIR, { recursive: true });

function sha256(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

let ok = 0;
let fetched = 0;
let failed = 0;

for (const entry of manifest) {
  const target = join(CACHE_DIR, entry.file);
  if (existsSync(target)) {
    const hash = sha256(readFileSync(target));
    if (hash === entry.sha256) {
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

  process.stdout.write(`Fetching ${entry.file} ... `);
  try {
    const res = await fetch(entry.url);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const hash = sha256(buf);
    if (hash !== entry.sha256) {
      throw new Error(`SHA-256 mismatch (expected ${entry.sha256}, got ${hash})`);
    }
    writeFileSync(target, buf);
    fetched++;
    ok++;
    console.log(`OK (${buf.length} bytes)`);
  } catch (err) {
    failed++;
    console.log(`FAILED: ${err instanceof Error ? err.message : String(err)}`);
  }
}

console.log(`RC public IFC corpus: ${ok}/${manifest.length} verified (${fetched} fetched, ${failed} failed).`);
process.exit(failed > 0 ? 1 : 0);
