import { z } from "zod";
import { performanceCurveIssues, performanceCurveSchema, type PerformanceCurve } from "../performance/curves";

/**
 * Composable ordered internal sections / sub-components on a part type
 * (`parts:sections_1`). Trade-neutral kernel primitive supporting ordered
 * flow/assembly chains, per-section performance curves, operating schedule
 * references, and sub-component BOM takeoff rollups across every discipline.
 */

export const PARTS_SECTIONS_FEATURE = "parts:sections_1";

const sectionParamValueSchema = z.union([z.number().finite(), z.string().max(400), z.boolean()]);

export const partSectionCurveRefSchema = z.union([
  performanceCurveSchema,
  z.string().trim().min(1).max(120),
]);

export type PartSectionCurveRef = PerformanceCurve | string;

export const partSectionSchema = z
  .object({
    /** Stable section id within this part type (e.g. `"intake"`, `"stage_1"`, `"fan"`). */
    id: z.string().trim().min(1).max(64),
    /** Human-readable section name shown in schedules and BOM rollups. */
    name: z.string().trim().min(1).max(120),
    /** Trade-neutral or add-on-qualified functional role id (e.g. `"damper"`, `"filter"`, `"heat_exchanger"`, `"coil"`, `"blower"`, `"pump"`, `"main_section"`). */
    role: z.string().trim().min(1).max(64),
    /** Optional explicit ordering index along the internal flow or assembly path (defaults to array index). */
    order: z.number().int().min(0).max(1000).optional(),
    /** Optional reference to a sub-component part type id in the model or library. */
    partTypeId: z.string().trim().min(1).max(120).optional(),
    /** Component quantity per parent part instance (default `1`). */
    quantity: z.number().int().min(1).max(1000).optional(),
    /** Optional connector ids on the parent part type that bind to this section (e.g. external fluid/power ports). */
    connectorIds: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
    /** Optional classification code (e.g. UniFormat / MasterFormat) for BOM takeoff rollup. */
    classification: z.string().trim().min(1).max(80).optional(),
    /** Optional typed parameters owned by this section (e.g. rated capacity, efficiency, pressure drop). */
    params: z.record(z.string().trim().min(1).max(64), sectionParamValueSchema).optional(),
    /** Optional inline performance curves or library curve keys keyed by metric name. */
    curves: z.record(z.string().trim().min(1).max(64), partSectionCurveRefSchema).optional(),
    /** Optional operating schedule key referencing a library or model schedule. */
    scheduleKey: z.string().trim().min(1).max(120).optional(),
  })
  .strict();

export type PartSection = z.infer<typeof partSectionSchema>;

export interface PartSectionIssue {
  readonly field: string;
  readonly message: string;
}

export interface PartSectionBomLine {
  readonly sectionId: string;
  readonly name: string;
  readonly role: string;
  readonly quantity: number;
  readonly classification?: string;
  readonly partTypeId?: string;
}

/** Returns sections sorted deterministically by explicit `order` (tie-broken by original array index). */
export function orderedPartSections(
  sections: readonly PartSection[] | undefined,
): readonly PartSection[] {
  if (!sections || sections.length === 0) return [];
  return sections
    .map((section, idx) => ({ section, idx }))
    .sort((a, b) => {
      const oa = a.section.order ?? a.idx;
      const ob = b.section.order ?? b.idx;
      return oa !== ob ? oa - ob : a.idx - b.idx;
    })
    .map((entry) => entry.section);
}

/** Validates composable sections, connector references, and inline performance curves on a part type. */
export function partSectionIssues(
  sections: readonly PartSection[] | undefined,
  knownConnectorIds: ReadonlySet<string>,
  topLevelCurves?: Readonly<Record<string, PartSectionCurveRef>>,
): PartSectionIssue[] {
  const issues: PartSectionIssue[] = [];
  if (topLevelCurves) {
    for (const [key, ref] of Object.entries(topLevelCurves)) {
      if (typeof ref !== "string") {
        for (const msg of performanceCurveIssues(ref)) {
          issues.push({ field: `curves.${key}`, message: msg });
        }
      }
    }
  }
  if (!sections || sections.length === 0) return issues;
  const ids = new Set<string>();
  for (const s of sections) {
    if (ids.has(s.id)) {
      issues.push({ field: `sections.${s.id}`, message: `Section "${s.id}" is defined twice.` });
    }
    ids.add(s.id);
    for (const cid of s.connectorIds ?? []) {
      if (!knownConnectorIds.has(cid)) {
        issues.push({
          field: `sections.${s.id}.connectorIds`,
          message: `Section "${s.id}" references unknown connector "${cid}".`,
        });
      }
    }
    if (s.curves) {
      for (const [key, ref] of Object.entries(s.curves)) {
        if (typeof ref !== "string") {
          for (const msg of performanceCurveIssues(ref)) {
            issues.push({ field: `sections.${s.id}.curves.${key}`, message: msg });
          }
        }
      }
    }
  }
  return issues;
}

/** Projects a parent part type's ordered sub-components into BOM takeoff lines for one instance. */
export function partSectionBomLines(
  sections: readonly PartSection[] | undefined,
): readonly PartSectionBomLine[] {
  return orderedPartSections(sections).map((s) => ({
    sectionId: s.id,
    name: s.name,
    role: s.role,
    quantity: s.quantity ?? 1,
    ...(s.classification ? { classification: s.classification } : {}),
    ...(s.partTypeId ? { partTypeId: s.partTypeId } : {}),
  }));
}
