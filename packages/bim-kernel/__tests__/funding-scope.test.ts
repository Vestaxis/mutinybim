/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
import { asRevision, canonicalJson, costReportDigest, DEFAULT_SETTINGS, fundingMapDigest, planCommit, reviewFundingScope, takeoffWithContributors,
  withUpgradePolicy, type CostReport, type FundingMap, type ModelState } from "../src";

function fixture() {
  const empty: ModelState = { modelId: "funding-model", revision: asRevision(0), elements: {}, connections: [], settings: DEFAULT_SETTINGS };
  const result = withUpgradePolicy(() => true, () => planCommit(empty, [], { command: { type: "batch_edits", commands: [
    { type: "create_level", levelId: "ground", name: "Ground", elevationMm: 0 },
    { type: "create_element", kind: "wall", elementId: "review-wall", levelId: "ground", placement: { kind: "line", start: { x: 0, y: 0 }, end: { x: 4000, y: 0 } }, size: { thicknessMm: 200, heightMm: 3000 } },
    { type: "create_element", kind: "wall", elementId: "other-wall", levelId: "ground", placement: { kind: "line", start: { x: 0, y: 500 }, end: { x: 2000, y: 500 } }, size: { thicknessMm: 200, heightMm: 3000 } },
  ] }, baseRevision: empty.revision, actor: { id: "local", kind: "human", name: "Local" }, idempotencyKey: "funding-walls" }, () => "2026-12-05T00:00:00Z"));
  if (!result.ok) throw new Error(result.error.message);
  const m = result.model, wall = m.elements["review-wall"]!;
  const measured = takeoffWithContributors(m.elements).find((row) => row.measure.kind === "length" && row.contributors.some((c) => c.elementId === wall.id));
  if (!measured) throw new Error("Missing test quantity");
  const estimate: CostReport = { id: "estimate", revision: "02", kind: "detail_estimate",
    scope: { projectId: "sample", scopeId: "package-A", basis: "direct", currency: "USD" }, lines: [
      { sourceLine: "Costs!19", line: "Wall", category: "Building", amount: { minor: 45000, currency: "USD" }, objectIds: [wall.id] },
      { sourceLine: "Costs!20", line: "Factory testing", category: "Procurement", amount: { minor: 12500, currency: "USD" } },
      { sourceLine: "Costs!21", line: "Unknown", category: "General", amount: { minor: 2000, currency: "USD" } },
    ] };
  const estimatePin = { report: estimate, digest: costReportDigest(estimate) };
  const evidence = { id: "review", revision: "02", digest: estimatePin.digest, sourceLine: "Decision!19" };
  const map: FundingMap = { format: "mutiny-funding-map/v1", estimateDigest: estimatePin.digest, model: { id: m.modelId, revision: m.revision }, assignments: [
    { sourceLine: "Costs!19", workBreakdown: ["Shell", "Walls"], fundingScope: "Example stream", eligibility: "declared_eligible", evidence,
      basis: { kind: "model", key: measured.key, objects: [{ id: wall.id, version: wall.version }] },
      boundary: { id: "boundary-1", axis: "x", coordinateMm: 1000, source: { ...evidence, sourceLine: "Plan!2" } } },
    { sourceLine: "Costs!20", workBreakdown: ["Workshop"], fundingScope: null, eligibility: "unreviewed", evidence: null, basis: { kind: "procurement", itemKey: "factory-test" } },
  ] };
  return { m, map, estimatePin, measured };
}
const pin = (map: FundingMap) => ({ map, digest: fundingMapDigest(map) });

test("pins exact quantity and estimate scopes with a boundary finding but no amount or eligibility inference", () => {
  const { m, map, estimatePin, measured } = fixture();
  const before = canonicalJson(m);
  const reviewed = reviewFundingScope(m, estimatePin, pin(map));
  expect(canonicalJson(m)).toBe(before);
  expect(reviewed.counts).toEqual({ unclassified: 1, procurementOnly: 1, splitReview: 1 });
  expect(reviewed.rows).toMatchObject([
    { sourceLine: "Costs!19", mode: "model", amount: { minor: 45000, currency: "USD" }, declared: { eligibility: "declared_eligible", workBreakdown: ["Shell", "Walls"] },
      quantity: { key: measured.key, kind: "length", unit: "m", value: 4, contributors: [{ id: "review-wall", value: 4 }] },
      boundary: { status: "split_review", crossingObjects: ["review-wall"], unavailableObjects: [] } },
    { sourceLine: "Costs!20", mode: "procurement", itemKey: "factory-test", quantity: null, boundary: null, declared: { eligibility: "unreviewed" } },
    { sourceLine: "Costs!21", mode: "unclassified", declared: null, quantity: null },
  ]);
  expect(measured.value).toBe(6);
  expect(reviewed.limitations.join(" ")).toContain("does not allot money");
  expect(reviewFundingScope(m, estimatePin, pin(map)).receiptId).toBe(reviewed.receiptId);
  const changed: FundingMap = { ...map, assignments: [{ ...map.assignments[0]!, boundary: { ...map.assignments[0]!.boundary!, coordinateMm: 6000 } }, map.assignments[1]!] };
  const changedReview = reviewFundingScope(m, estimatePin, pin(changed));
  expect(changedReview.rows[0]?.boundary?.status).toBe("no_crossing_in_bounds");
  expect(changedReview.rows[0]?.amount).toEqual(reviewed.rows[0]?.amount);
  expect(changedReview.receiptId).not.toBe(reviewed.receiptId);
});

test("rejects stale inputs, incompatible native identities, unsupported procurement substitutions and missing declarations", () => {
  const { m, map, estimatePin } = fixture();
  const [wall, purchase] = map.assignments;
  const newRow = (row: FundingMap["assignments"][number]) => ({ ...map, assignments: [row, purchase!] });
  expect(() => reviewFundingScope({ ...m, revision: asRevision(m.revision + 1) }, estimatePin, pin(map))).toThrow("exact saved model revision");
  expect(() => reviewFundingScope(m, estimatePin, { ...pin(map), map: { ...map, assignments: [purchase!] } })).toThrow("exact pin");
  expect(() => reviewFundingScope(m, { ...estimatePin, report: { ...estimatePin.report, revision: "other" } }, pin(map))).toThrow("pinned report");
  expect(() => reviewFundingScope(m, estimatePin, pin(newRow({ ...wall!, evidence: null })))).toThrow("explicit source evidence");
  expect(() => reviewFundingScope(m, estimatePin, pin(newRow({ ...wall!, boundary: undefined, basis: { kind: "procurement", itemKey: "fake" } })))).toThrow("cannot claim a native contributor");
  if (wall?.basis.kind !== "model") throw new Error("Missing native fixture");
  const native = wall.basis;
  expect(() => reviewFundingScope(m, estimatePin, pin(newRow({ ...wall, basis: { ...native, objects: [{ id: "review-wall", version: 4000 }] } })))).toThrow("saved version");
  expect(() => reviewFundingScope(m, estimatePin, pin(newRow({ ...wall, basis: { ...native, objects: [{ id: "other-wall", version: 0 }] } })))).toThrow("different native objects");
});

test("keeps the approved budget fixed while a pinned supplement changes only detailed declarations", () => {
  const { m, map, estimatePin } = fixture();
  const report: CostReport = { ...estimatePin.report, lines: estimatePin.report.lines.map((row) => ({
    ...row, line: "Work package", category: "Combined",
  })) };
  const estimate = { report, digest: costReportDigest(report) };
  const budget: CostReport = { id: "approved", revision: "fixed", kind: "approved_budget", scope: report.scope,
    lines: [{ line: "Work package", category: "Combined", sourceLine: "Budget!4", amount: { minor: 60000, currency: "USD" } },
      { line: "Reserve", category: "General", sourceLine: "Budget!6", amount: { minor: 1000, currency: "USD" } }] };
  const budgetPin = { report: budget, digest: costReportDigest(budget) };
  const before = canonicalJson({ budget, report, m });
  const a = { ...map, estimateDigest: estimate.digest };
  const old = reviewFundingScope(m, estimate, pin(a), budgetPin);
  const evidence = { id: "supplement", revision: "signed-03", digest: budgetPin.digest, sourceLine: "Changes!7" };
  const updated: FundingMap = { ...a, assignments: [a.assignments[0]!, { ...a.assignments[1]!, eligibility: "declared_ineligible", evidence }] };
  const next = reviewFundingScope(m, estimate, pin(updated), budgetPin);
  expect(next.receiptId).not.toBe(old.receiptId);
  expect(next.estimate).toEqual(old.estimate);
  expect(next.budgetComparison?.budget).toEqual(old.budgetComparison?.budget);
  expect(next.budgetComparison?.overall).toEqual({
    budget: { currency: "USD", minor: 61000 }, estimate: { currency: "USD", minor: 59500 }, difference: null,
    netStatus: "incomplete", missingLines: 1, materialLines: 1,
  });
  const mixed = next.budgetComparison?.lines.find((row) => row.category === "Combined");
  expect(mixed).toMatchObject({
    budget: { amount: { minor: 60000 } }, detailedAmount: { minor: 59500 }, difference: { minor: -500 },
    classifications: ["declared_eligible", "declared_ineligible", "unclassified"],
    detailRows: [{ sourceLine: "Costs!19", classification: "declared_eligible" },
      { sourceLine: "Costs!20", classification: "declared_ineligible" }, { sourceLine: "Costs!21", classification: "unclassified" }],
  });
  expect(old.declaredEstimateTotals.unreviewed.minor).toBe(12500);
  expect(next.declaredEstimateTotals.declared_ineligible.minor).toBe(12500);
  expect(Object.values(next.declaredEstimateTotals).reduce((sum, amount) => sum + amount.minor, 0)).toBe(59500);
  expect(next.rows[1]).toMatchObject({ mode: "procurement", quantity: null, boundary: null });
  expect(canonicalJson({ budget, report, m })).toBe(before);
  expect(() => reviewFundingScope(m, estimate, pin(a), { ...budgetPin, report: { ...budget, revision: "changed" } })).toThrow("pinned report");
  const otherScope = { ...budget, scope: { ...budget.scope, scopeId: "other" } };
  expect(() => reviewFundingScope(m, estimate, pin(a), { report: otherScope, digest: costReportDigest(otherScope) })).toThrow("different projects, scopes, or amount bases");
});
