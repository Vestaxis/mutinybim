#!/usr/bin/env node
/**
 * SPDX-License-Identifier: Apache-2.0
 *
 * Real Source-Code Mutation Testing Runner (Layer 4) for `@permitzip/bim-pack-rc`
 * and `@permitzip/bim-ifc`.
 *
 * Applies 12 surgical source-code mutations one at a time, runs the targeted
 * Jest test suite, restores the exact original file unconditionally in
 * `finally`, and asserts >= 90% mutant kill rate.
 *
 * Usage:
 *   node benchmarks/rc-headwall/mutation-test.mjs
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, "../..");

const MUTANTS = [
  {
    id: "M01-mandrel-small-dia",
    file: "packages/bim-pack-rc/src/shapes.ts",
    target: "return diameterMm <= 16 ? 2 * diameterMm : 3.5 * diameterMm;",
    replace: "return diameterMm <= 16 ? 1 * diameterMm : 3.5 * diameterMm;",
    tests: ["packages/bim-pack-rc/__tests__/rc-core.test.ts", "packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M02-mass-formula-corrupt",
    file: "packages/bim-pack-rc/src/shapes.ts",
    target: "return areaM2 * (lengthMm / 1000) * STEEL_DENSITY_KG_PER_M3;",
    replace: "return areaM2 * (lengthMm / 1000) * 6500;",
    tests: ["packages/bim-pack-rc/__tests__/rc-core.test.ts"],
  },
  {
    id: "M03-bs8666-rounding-step",
    file: "packages/bim-pack-rc/src/shapes.ts",
    target: "return Math.ceil(exactLengthMm / 25) * 25;",
    replace: "return Math.ceil(exactLengthMm / 50) * 50;",
    tests: ["packages/bim-pack-rc/__tests__/rc-core.test.ts"],
  },
  {
    id: "M04-concrete-void-deduction",
    file: "packages/bim-pack-rc/src/concrete.ts",
    target: "const net = Math.max(0, gross - voids);",
    replace: "const net = gross;",
    tests: ["packages/bim-pack-rc/__tests__/rc-core.test.ts"],
  },
  {
    id: "M05-lint-cover-threshold",
    file: "packages/bim-pack-rc/src/checks.ts",
    target: "if (worstPt && worstCover < reqCover - 1.0) {",
    replace: "if (worstPt && worstCover < reqCover - 90.0) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M06-lint-outside-concrete",
    file: "packages/bim-pack-rc/src/checks.ts",
    target: "if (!res.inside && !res.clashingPenetrationId) {",
    replace: "if (false && !res.inside && !res.clashingPenetrationId) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M07-lint-penetration-clash",
    file: "packages/bim-pack-rc/src/checks.ts",
    target: "if (res.clashingPenetrationId || clearToPen < reqCover - 1.0) {",
    replace: "if (false && res.clashingPenetrationId) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M08-lint-bend-radius",
    file: "packages/bim-pack-rc/src/checks.ts",
    target: "if (dec.spec.bendRadiusMm < minR - 0.1) {",
    replace: "if (dec.spec.bendRadiusMm < 1) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M09-lint-lap-40d",
    file: "packages/bim-pack-rc/src/checks.ts",
    target: "const reqLapMm = Math.max(40 * dec.spec.diameterMm, 300);",
    replace: "const reqLapMm = 50;",
    tests: ["packages/bim-pack-rc/__tests__/rc-mutations.test.ts"],
  },
  {
    id: "M10-cmd-cj-bounds-refusal",
    file: "packages/bim-pack-rc/src/commands.ts",
    target: "if (joint.elevationMm < joint.baseSlabTopZMm) {",
    replace: "if (joint.elevationMm < -1e9) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-commands-lint-bbs.test.ts"],
  },
  {
    id: "M11-cmd-spigot-bounds-refusal",
    file: "packages/bim-pack-rc/src/commands.ts",
    target: "if (pen.centerUMm - hw <= u0 + 10 || pen.centerUMm + hw >= u1 - 10 || pen.centerZMm - hh <= z0 + 10 || pen.centerZMm + hh >= z1 - 10) {",
    replace: "if (false) {",
    tests: ["packages/bim-pack-rc/__tests__/rc-commands-lint-bbs.test.ts"],
  },
  {
    id: "M12-ifc-swept-disk-radius",
    file: "packages/bim-ifc/src/import/geometry.ts",
    target: "const radiusMm = rawRadius !== null && rawRadius > 0 ? rawRadius * this.scale * frameScale : 0;",
    replace: "const radiusMm = rawRadius !== null && rawRadius > 0 ? rawRadius * this.scale * frameScale * 2 : 0;",
    tests: ["packages/bim-ifc/__tests__/swept-disk-reinforcing.test.ts"],
  },
];

let killed = 0;
let survived = 0;
const details = [];

for (const m of MUTANTS) {
  const fullPath = join(REPO_ROOT, m.file);
  const original = readFileSync(fullPath, "utf8");
  if (!original.includes(m.target)) {
    console.error(`SETUP ERROR: Mutant ${m.id} target not found in ${m.file}`);
    process.exit(3);
  }
  const mutated = original.replace(m.target, m.replace);
  writeFileSync(fullPath, mutated, "utf8");
  try {
    let status = "SURVIVED";
    try {
      execFileSync("npx", ["jest", ...m.tests, "--no-cache", "--silent"], {
        cwd: REPO_ROOT,
        stdio: "pipe",
        timeout: 60_000,
      });
      survived++;
    } catch {
      status = "KILLED";
      killed++;
    }
    details.push({ id: m.id, file: m.file, status });
    console.log(`[${status}] ${m.id} (${m.file})`);
  } finally {
    writeFileSync(fullPath, original, "utf8");
  }
}

const total = killed + survived;
const killRate = total > 0 ? killed / total : 0;
console.log(`\nSource Mutation Testing: ${killed}/${total} killed (${(killRate * 100).toFixed(1)}%)`);
process.exit(killRate >= 0.9 ? 0 : 1);
