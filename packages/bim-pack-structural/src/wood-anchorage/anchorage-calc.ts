// SPDX-License-Identifier: Apache-2.0
import { defineCalc, type CalcOutput } from "@permitzip/bim-pack/runtime";
import { z } from "zod";
import { fmt, passes, ratio, round, type CalcIssue, type CalcStep, type CalcValue, type Check } from "../aci-concrete";
import {
  anchorFuta, anchorInteraction, breakoutShear, breakoutTension, effectiveEmbedment, HEF_LIMIT_IN, PHI_CONCRETE, PHI_STEEL_SHEAR, PHI_STEEL_TENSION, pryoutFactor, pulloutHeaded, sideFaceBasic, sideFaceCorner, type AnchorConcrete,
} from "../aci-anchors";
import { measure, say, type Words } from "../calc-words";
import { methodCite, type PadMethodId } from "../pad-assembly-basis";
import { refusedOutput } from "../wood-connection/connection-calc";

/**
 * `struct.wood_anchorage`: the cast-in anchors under wood framing, by ACI
 * 318-19 Chapter 17: sill bolts, a hold-down's rod, a post base.
 *
 * It uses the equations, and the record of what each was read in, that
 * `struct.pad_footing_assembly` has. One rule is added, a shear along an edge
 * (17.7.2.1(c)): secondary sources only. A mode nobody has checked is named
 * and the result is incomplete: a hooked bolt's pullout, seismic design in
 * SDC C to F (17.10), anchors installed after the pour, brittle steel.
 *
 * Loads are strength level. An ASD load is never turned into one.
 */

export const WOOD_ANCHORAGE_CALC_ID = "struct.wood_anchorage";
/** The editions the anchor rules are implemented for. */
export const WOOD_ANCHORAGE_RULES = [{ family: "aci318" as const, edition: "2019", rule: WOOD_ANCHORAGE_CALC_ID }];

const needed = (what: string) => ({ error: `State ${what}` });
const inches = (what: string, max: number) => z.number(needed(`${what}, in inches`)).finite().positive().max(max);
const words = (what: string) => z.string(needed(what)).trim().min(3).max(300);
const both = (what: string) => z.tuple([inches(`the distance from the outermost anchor to each ${what} edge of the concrete`, 1_200), inches(`the distance to the other ${what} edge`, 1_200)]).readonly();
const line = z.strictObject({ count: z.number().int().min(1).max(200), spacing_in: inches("the spacing between anchors", 240).optional() });
const force = z.number().finite().min(0).max(1_000_000).default(0);

export const anchorageShape = {
  concrete: z.strictObject({
    fc_psi: z.number(needed("the concrete's f'c")).finite().min(2_500).max(10_000),
    /** Lightweight factor, 1.0 for normal weight. */
    lambda: z.number(needed("lambda: 1.0 for normal weight concrete")).finite().min(0.6).max(1),
    cracked: z.boolean(needed("whether the concrete at the anchors is taken as cracked")),
    /** Its depth along the anchor. */
    thickness_in: inches("the concrete's depth along the anchor", 240),
    /** `along` is the wall's length for a sill, `across` its width. */
    edges_in: z.strictObject({ along: both("along"), across: both("across") }, needed("edges_in: { along: [a, b], across: [a, b] }, from the outermost anchors")),
    cover_in: inches("the specified cover", 12), aggregate_in: inches("the largest aggregate size", 3),
    source: words("the source of the concrete's properties"),
  }),
  anchors: z.strictObject({
    type: z.enum(["cast_in_headed", "cast_in_hooked", "post_installed"], needed("the anchor type: cast_in_headed, cast_in_hooked or post_installed")),
    diameter_in: inches("the anchor's diameter", 4), embedment_in: inches("the effective embedment hef", 120),
    /** Of one anchor: the tensile stress area and, for a head or nut, the bearing area Abrg. */
    stress_area_in2: inches("the tensile stress area, in square inches", 12), bearing_area_in2: inches("the head's bearing area", 100).optional(),
    fya_psi: z.number(needed("the anchor steel's fya")).finite().min(20_000).max(150_000), futa_psi: z.number(needed("the anchor steel's futa")).finite().min(40_000).max(200_000),
    ductile: z.boolean(needed("whether the steel is a ductile element (ACI 318 2.3)")), torqued: z.boolean(needed("whether the anchors are torqued")),
    along: line.default({ count: 1 }), across: line.default({ count: 1 }),
    /** How many take shear: fewer than all where the holes are oversized. */
    in_shear: z.number(needed("how many of the anchors take shear")).int().min(1).max(200),
    grout_pad: z.boolean().default(false),
    source: words("the source of the anchors' properties"),
  }),
  /** Seismic Design Category, with its source. */
  seismic: z.strictObject({ sdc: z.enum(["A", "B", "C", "D", "E", "F"]), source: words("the source of the Seismic Design Category") }, needed("seismic: { sdc, source }")),
  /** Whether the load acts at the middle of the anchors. */
  concentric: z.boolean(needed("whether the load acts at the middle of the anchor group")),
};
export const anchorDemandSchema = z.strictObject({
  name: z.string().trim().min(1).max(120), kind: z.enum(["gravity", "wind", "seismic"], needed("the kind of load: gravity, wind or seismic")),
  tension_lb: force, along_lb: force, across_lb: force, source: words("where the load comes from"),
});
export type AnchorDemand = z.output<typeof anchorDemandSchema>;

export const woodAnchorageInputSchema = z.strictObject({
  mark: z.string().trim().min(1).max(80).optional(),
  aci: z.strictObject({ edition: z.string().trim().min(1).max(20), source_reference: words("the source of the ACI 318 Code of Record") }, needed("aci: the ACI 318 edition and source of the project's Code of Record")),
  ...anchorageShape,
  load_level: z.literal("strength", { error: "ACI 318 anchors are designed for strength-level loads (load_level: \"strength\"). An ASD load is not converted" }),
  /** On the whole group. */
  demands: z.array(anchorDemandSchema).min(1, "Give the anchors a load").max(60),
}).superRefine((v, ctx) => {
  const bad = (path: string[], message: string) => ctx.addIssue({ code: "custom", path, message });
  for (const k of ["along", "across"] as const) if (v.anchors[k].count > 1 && v.anchors[k].spacing_in === undefined) bad(["anchors", k, "spacing_in"], "State the spacing between anchors");
  if (v.anchors.in_shear > v.anchors.along.count * v.anchors.across.count) bad(["anchors", "in_shear"], "More anchors take shear than there are");
  if (v.anchors.type === "cast_in_headed" && v.anchors.bearing_area_in2 === undefined) bad(["anchors", "bearing_area_in2"], "State the bearing area of the anchor's head or nut");
  if (v.anchors.embedment_in >= v.concrete.thickness_in) bad(["anchors", "embedment_in"], "The embedment is as deep as the concrete");
  if (v.demands.every((d) => d.tension_lb + d.along_lb + d.across_lb === 0)) bad(["demands"], "Give the anchors a load");
});
export type WoodAnchorageInput = z.input<typeof woodAnchorageInputSchema>;
export type WoodAnchorageParsed = z.output<typeof woodAnchorageInputSchema>;

export interface WoodAnchorageResult {
  readonly status: "passes" | "fails" | "incomplete";
  /** Each load's checks: the worst of each kind over the loads. */
  readonly checks: readonly (Check & { readonly wordsMetric: string })[];
  /** Modes that apply and are not checked, named. */
  readonly open: readonly string[];
  readonly worst: { readonly label: string; readonly utilisation: number } | null;
}

interface Axis { readonly count: number; readonly spacing: number; readonly edges: readonly [number, number] }
/** Anchors at or past `critical` apart don't share concrete (17.5.1.3): one of them, at the nearer edge, with its own share. */
function grouped(a: Axis, critical: number): { readonly count: number; readonly spread: number; readonly edges: readonly [number, number]; readonly share: number } {
  const whole = (a.count - 1) * a.spacing;
  if (a.count === 1 || a.spacing < critical) return { count: a.count, spread: whole, edges: a.edges, share: 1 };
  const near = Math.min(...a.edges);
  return { count: 1, spread: 0, edges: [near, Math.max(...a.edges, a.spacing)], share: 1 / a.count };
}

/** Pure: every applicable mode for every load, and the ones that can't be checked here. */
export function woodAnchorage(i: WoodAnchorageParsed): WoodAnchorageResult {
  const { concrete: k, anchors: a } = i;
  const c: AnchorConcrete = { fcPsi: k.fc_psi, lambda: k.lambda, cracked: k.cracked };
  const along: Axis = { count: a.along.count, spacing: a.along.spacing_in ?? 0, edges: k.edges_in.along };
  const across: Axis = { count: a.across.count, spacing: a.across.spacing_in ?? 0, edges: k.edges_in.across };
  const n = along.count * across.count;
  const hef = a.embedment_in;
  const da = a.diameter_in;
  const futa = anchorFuta(a.futa_psi, a.fya_psi);
  const pulls = i.demands.some((d) => d.tension_lb > 0);
  const quakes = i.demands.some((d) => d.kind === "seismic");

  const open: string[] = [];
  const cast = a.type !== "post_installed";
  if (!cast) open.push(`Concrete breakout, pullout and splitting of an anchor installed after the pour: they rest on the product's own evaluation report (ACI 318-19 17.6 and 17.7), which this calc does not read.`);
  if (hef > HEF_LIMIT_IN) open.push(`Concrete breakout with an embedment over ${HEF_LIMIT_IN} in.: past the limit of the equation used (17.6.2.2.3).`);
  const breaks = cast && hef <= HEF_LIMIT_IN;
  if (!a.ductile) open.push("Anchor steel that is not a ductile element: its strength reduction factors (Table 17.5.3(a)) are not in this calc.");
  if (pulls && a.type === "cast_in_hooked") open.push("Pullout of a hooked bolt (17.6.3.2.2(b)): that equation is not in this calc. Use a headed anchor, or check it elsewhere.");
  if (n > 1 && !i.concentric) open.push("A load off the middle of the anchors: the eccentricity factors (17.6.2.3, 17.7.2.3) are not in this calc.");
  if (quakes && !["A", "B"].includes(i.seismic.sdc)) open.push(`Seismic design of the anchors in Seismic Design Category ${i.seismic.sdc} (17.10): not in this calc. The numbers below leave it out.`);

  const lb = (v: number) => measure(v, "lb", 0);
  const inch = (v: number) => measure(v, "in", 2);
  const best = new Map<string, Check & { wordsMetric: string }>();
  const add = (key: string, label: string, demand: number, limit: number, methods: readonly PadMethodId[], load: string, how: (w: Words) => string) => {
    const utilisation = demand / limit;
    const had = best.get(key);
    if (had && had.utilisation >= utilisation) return;
    best.set(key, { key, label, utilisation, cite: methods.map((m) => methodCite(m)), ...say((w) => `${w`${lb(demand)} lb vs ${lb(limit)} lb`} (${load}): ${how(w)}`) });
  };

  // Tension, concrete: one group, or one anchor where they stand clear of each other.
  const spreadMax = Math.max(along.count > 1 && along.spacing < 3 * hef ? (along.count - 1) * along.spacing : 0, across.count > 1 && across.spacing < 3 * hef ? (across.count - 1) * across.spacing : 0);
  const ga = grouped(along, 3 * hef);
  const gb = grouped(across, 3 * hef);
  const hefUsed = effectiveEmbedment(hef, [...ga.edges, ...gb.edges], spreadMax);
  const ncb = breakoutTension(c, { hef: hefUsed, edgesX: ga.edges, edgesY: gb.edges, spreadX: ga.spread, spreadY: gb.spread, count: ga.count * gb.count });
  const nShare = ga.share * gb.share;
  const groupWords = (count: number) => (count === 1 ? "one anchor" : `${count} anchors together`);

  for (const d of i.demands) {
    let t = 0;
    let v = 0;
    if (d.tension_lb > 0) {
      const each = d.tension_lb / n;
      const steel = PHI_STEEL_TENSION * a.stress_area_in2 * futa;
      if (a.ductile) { t = Math.max(t, each / steel); add("steel_tension", "Anchor steel in tension", each, steel, ["aci17_steel_tension"], d.name, (w) => w`each anchor, 0.75 x ${measure(a.stress_area_in2, "in²", 3)} in² x futa ${measure(futa, "psi", 0)} psi`); }
      if (breaks) {
        const cap = PHI_CONCRETE * ncb.ncbg;
        const load = d.tension_lb * nShare;
        t = Math.max(t, load / cap);
        add("breakout_tension", "Concrete breakout in tension", load, cap, hefUsed < hef ? ["aci17_breakout_tension", "aci17_three_edges"] : ["aci17_breakout_tension"], d.name, (w) => w`${groupWords(ga.count * gb.count)}, hef ${inch(hefUsed)} in.${hefUsed < hef ? " (reduced: three or more near edges)" : ""}, ANc/ANco ${fmt(ncb.anc / ncb.anco, 3)}, edge factor ${fmt(ncb.psiEd, 3)}, ${k.cracked ? "cracked" : "uncracked"}`);
      }
      if (a.type === "cast_in_headed" && a.bearing_area_in2 !== undefined) {
        const abrg = a.bearing_area_in2;
        const pull = PHI_CONCRETE * pulloutHeaded(c, abrg);
        t = Math.max(t, each / pull);
        add("pullout", "Pullout of the head", each, pull, ["aci17_pullout"], d.name, (w) => w`each anchor, 0.70 x ${k.cracked ? "1.0" : "1.4"} x 8 x Abrg ${measure(abrg, "in²", 3)} in² x f'c`);
        for (const [own, other] of [[along, across], [across, along]] as const) {
          const ca1 = Math.min(...own.edges);
          if (hef <= 2.5 * ca1) continue;
          const g = grouped(other, 6 * ca1);
          const cap = PHI_CONCRETE * sideFaceBasic(c, ca1, abrg) * (g.count > 1 ? 1 + g.spread / (6 * ca1) : sideFaceCorner(ca1, Math.min(...g.edges)));
          // The row beside the face takes its share of the rows.
          const load = (d.tension_lb / own.count) * g.share;
          t = Math.max(t, load / cap);
          add(`side_face_${own === along ? "along" : "across"}`, `Side-face blowout, ${own === along ? "end" : "side"} face`, load, cap, ["aci17_side_face"], d.name, (w) => w`${groupWords(g.count)}, ca1 ${inch(ca1)} in. under 0.4 hef`);
        }
      }
    }
    const loads = [{ load: d.along_lb, own: along, other: across, name: "along" }, { load: d.across_lb, own: across, other: along, name: "across" }];
    const vTotal = Math.hypot(d.along_lb, d.across_lb);
    if (vTotal > 0) {
      const each = vTotal / a.in_shear;
      const steel = PHI_STEEL_SHEAR * 0.6 * a.stress_area_in2 * futa * (a.grout_pad ? 0.8 : 1);
      if (a.ductile) { v = Math.max(v, each / steel); add("steel_shear", "Anchor steel in shear", each, steel, ["aci17_steel_shear"], d.name, (w) => w`each of ${a.in_shear} in shear, 0.65 x 0.6 x ${measure(a.stress_area_in2, "in²", 3)} in² x futa ${measure(futa, "psi", 0)} psi${a.grout_pad ? " x 0.80 for the grout pad" : ""}`); }
      if (breaks) {
        let both = 0;
        for (const { load, own, other, name } of loads) {
          if (load <= 0) continue;
          let worst = 0;
          // Toward the nearer edge ahead, and along the nearer edge beside it. The load can act either way.
          for (const parallel of [false, true]) {
            const [ahead, beside] = parallel ? [other, own] : [own, other];
            const ca1 = Math.min(...ahead.edges);
            const row = grouped(ahead, 3 * ca1);
            const g = grouped(beside, 3 * ca1);
            // Rows close enough to share concrete: the row at the edge is given the whole load.
            const share = row.share * g.share === 1 ? load : load * Math.max(row.share * g.share, 1 / a.in_shear);
            const b = breakoutShear(c, { ca1, ca2: g.edges, sPerp: g.spread, count: g.count, ha: k.thickness_in, da, hef, parallel });
            const cap = PHI_CONCRETE * b.vcbg;
            worst = Math.max(worst, share / cap);
            add(`breakout_shear_${name}_${parallel ? "beside" : "ahead"}`, `Concrete breakout in shear ${name}, ${parallel ? "to the edge beside it" : "toward the edge ahead"}`, share, cap, parallel ? ["aci17_breakout_shear", "aci17_shear_parallel"] : ["aci17_breakout_shear"], d.name,
              (w) => w`${groupWords(g.count)}, ca1 ${inch(b.c1)} in., AVc/AVco ${fmt(b.avc / b.avco, 3)}, edge factor ${fmt(b.psiEd, 3)}, thickness factor ${fmt(b.psiH, 3)}, ${k.cracked ? "cracked" : "uncracked"}`);
          }
          both += worst;
        }
        if (d.along_lb > 0 && d.across_lb > 0) {
          const had = best.get("breakout_shear_both");
          if (!had || had.utilisation < both) best.set("breakout_shear_both", { key: "breakout_shear_both", label: "Concrete breakout, shear both ways", utilisation: both, cite: [methodCite("aci17_breakout_shear")], ...say(() => `${d.name}: the two directions' ratios are added, on the safe side`) });
        }
        v = Math.max(v, both);
        const pry = PHI_CONCRETE * pryoutFactor(hef) * ncb.ncbg;
        const load = vTotal * Math.max(nShare, nShare < 1 ? 1 / a.in_shear : 0);
        v = Math.max(v, load / pry);
        add("pryout", "Concrete pryout", load, pry, ["aci17_pryout", "aci17_breakout_tension"], d.name, () => `0.70 x ${pryoutFactor(hef)} x Ncbg of ${groupWords(ga.count * gb.count)}`);
      }
    }
    if (t > 0 && v > 0) {
      const u = anchorInteraction(t, v);
      const had = best.get("interaction");
      if (!had || had.utilisation < u) best.set("interaction", { key: "interaction", label: "Tension and shear together", utilisation: u, cite: [methodCite("aci17_interaction")], ...say(() => `${d.name}: ${fmt(t, 3)} in tension and ${fmt(v, 3)} in shear${t > 0.2 && v > 0.2 ? ", their sum against 1.2" : ", one of them at or under 0.2"}`) });
    }
  }
  const least = (key: string, label: string, actual: number, need: number) => best.set(key, { key, label, utilisation: need / actual, cite: [methodCite("aci17_detailing")], ...say((w) => w`${inch(actual)} in. vs the least ${inch(need)} in.`) });
  const spacing = Math.min(along.count > 1 ? along.spacing : Infinity, across.count > 1 ? across.spacing : Infinity);
  if (cast) {
    if (Number.isFinite(spacing)) least("spacing", "Anchor spacing", spacing, (a.torqued ? 6 : 4) * da);
    least("edge", "Anchor edge distance", Math.min(...along.edges, ...across.edges), a.torqued ? 6 * da : Math.max(k.cover_in, 2 * k.aggregate_in));
  }
  const checks = [...best.values()];
  const worst = checks.reduce<Check | null>((x, y) => (x && x.utilisation >= y.utilisation ? x : y), null);
  return { status: checks.some((x) => !passes(x)) ? "fails" : open.length ? "incomplete" : "passes", checks, open, worst: open.length || !worst ? null : { label: worst.label, utilisation: worst.utilisation } };
}

type Citation = CalcValue["cite"][number];
const stated = (code: string, detail: string): Citation => ({ source: "design_criteria", code, edition: null, clause: "stated", detail, text: `${code}: ${detail}` });

export const WOOD_ANCHORAGE_NOTICE = "A design aid, not a finding of ACI 318 compliance. Compare the loads, every stated value and each result with the project's own calculations and the ACI 318 text before relying on it.";
export const WOOD_ANCHORAGE_NOT_CHECKED =
  "Not checked: seismic design in SDC C to F (17.10), a hooked bolt's pullout, anchors installed after the pour, anchor reinforcement, eccentric groups, other anchors close enough to share the concrete, the footing or stem wall itself, the plate washers, and the wood on the bolts (struct.wood_connection, struct.wood_connected_member). A building code may give sill bolts rules of its own: this calc doesn't apply them. The clauses were read in reproduced and secondary copies, not the licensed ACI 318-19: each citation says so where it bears.";

export function runWoodAnchorage(raw: unknown): CalcOutput<WoodAnchorageResult | null> {
  const p = woodAnchorageInputSchema.safeParse(raw);
  if (!p.success) return refusedOutput(WOOD_ANCHORAGE_NOTICE, "incomplete", p.error.issues.map((x) => ({ message: `${x.path.join(".") || "input"}: ${x.message}` })));
  const i = p.data;
  if (!WOOD_ANCHORAGE_RULES.some((r) => r.edition === i.aci.edition)) return refusedOutput(WOOD_ANCHORAGE_NOTICE, "refused", [{ message: `aci: ACI 318 ${i.aci.edition} is not implemented for anchors here (only 2019 is), and no edition stands in for another.` }]);
  const r = woodAnchorage(i);
  const props = [stated("Concrete", i.concrete.source), stated("Anchors", i.anchors.source)];
  const cites = [...new Map([...r.checks.flatMap((c) => c.cite), ...props].map((c) => [c.text, c] as const)).values()];
  const v = (key: string, label: string, value: CalcValue["value"], unit: CalcValue["unit"], by: CalcValue["cite"] = cites): CalcValue => ({ key, label, value, unit, cite: by });
  const values: CalcValue[] = [
    v("status", "Design status", r.status, null),
    v("aci_edition", "ACI 318 edition (the project's Code of Record)", i.aci.edition, null, [stated("ACI 318 Code of Record", i.aci.source_reference)]),
    v("concrete", "Concrete at the anchors", i.concrete.cracked ? "cracked" : "uncracked", null, props),
    v("seismic", "Seismic Design Category", i.seismic.sdc, null, [stated("Seismic Design Category", i.seismic.source)]),
    ...r.checks.map((c) => v(`utilisation_${c.key}`, `${c.label}: demand ÷ limit`, ratio(c.utilisation), "1", c.cite)),
    ...(r.worst ? [v("governing", "Governing check", r.worst.label, null), v("max_utilisation", "Largest demand ÷ limit", ratio(r.worst.utilisation), "1")] : []),
    v("passes", "Every mode that applies is checked and within its limit", r.status === "passes", null),
  ];
  const a = i.anchors;
  const steps: CalcStep[] = [
    { label: "Anchors", detail: `${a.along.count * a.across.count} ${a.type.replace(/_/g, " ")}, ${fmt(a.diameter_in, 3)} in., embedded ${fmt(a.embedment_in)} in. in ${fmt(i.concrete.thickness_in)} in. of ${fmt(round(i.concrete.fc_psi, 0), 0)} psi concrete`, cite: props },
    { label: "Loads, strength level", detail: i.demands.map((d) => `${d.name}: ${[d.tension_lb ? `${fmt(d.tension_lb, 0)} lb up` : "", d.along_lb ? `${fmt(d.along_lb, 0)} lb along` : "", d.across_lb ? `${fmt(d.across_lb, 0)} lb across` : ""].filter(Boolean).join(", ") || "no load"}`).join("; "), cite: [stated("Stated loads", [...new Set(i.demands.map((d) => d.source))].join("; ").slice(0, 300))] },
    ...r.checks.map((c): CalcStep => ({ label: c.label, detail: c.words, cite: c.cite })),
  ];
  const name = i.mark ?? "Anchors";
  const issues: CalcIssue[] = [
    { severity: "info", message: WOOD_ANCHORAGE_NOTICE, cite: [] }, { severity: "info", message: WOOD_ANCHORAGE_NOT_CHECKED, cite: [] },
    ...r.open.map((m): CalcIssue => ({ severity: "error", message: `${name}: not checked. ${m}`, cite: [] })),
    ...r.checks.filter((c) => !passes(c)).map((c): CalcIssue => ({ severity: "error", message: `${name}: ${c.label} is over its limit, ${c.words}`, cite: c.cite })),
  ];
  return { values, steps, issues, detail: r };
}

/** One 5/8 in. hold-down rod in an 18 in. deep footing, sample values. */
export const WOOD_ANCHORAGE_EXAMPLE: WoodAnchorageInput = {
  aci: { edition: "2019", source_reference: "SAMPLE: the project's ACI 318 Code of Record, for the worked example" },
  mark: "Hold-down rod",
  concrete: { fc_psi: 3_000, lambda: 1, cracked: true, thickness_in: 18, edges_in: { along: [12, 60], across: [12, 12] }, cover_in: 3, aggregate_in: 0.75, source: "SAMPLE: S-001 general notes" },
  anchors: { type: "cast_in_headed", diameter_in: 0.625, embedment_in: 10, stress_area_in2: 0.226, bearing_area_in2: 0.671, fya_psi: 36_000, futa_psi: 58_000, ductile: true, torqued: false, in_shear: 1, source: "SAMPLE: F1554 Grade 36 rod with a heavy hex nut" },
  seismic: { sdc: "B", source: "SAMPLE" },
  concentric: true,
  load_level: "strength",
  demands: [{ name: "0.9D + 1.0W", kind: "wind", tension_lb: 4_000, source: "SAMPLE load" }],
};

export const WOOD_ANCHORAGE_CALC = defineCalc({
  id: WOOD_ANCHORAGE_CALC_ID,
  version: "1.0.0",
  domain: "struct",
  title: "Anchors under wood framing (ACI 318-19 Chapter 17)",
  summary:
    "Cast-in anchors for a sill, a hold-down or a post base by ACI 318-19 Chapter 17, at strength level: steel, concrete breakout, pullout and side-face blowout in tension; steel, breakout toward and along the edges, and pryout in shear; the two together; spacing and edge distance. Cracked or uncracked is stated. Every property is stated with its source. A mode it does not have (seismic design in SDC C to F, a hooked bolt's pullout, post-installed anchors) makes the result incomplete and is named.",
  codeFamily: null,
  needsModel: false,
  input: woodAnchorageInputSchema,
  example: WOOD_ANCHORAGE_EXAMPLE,
  run: (input) => runWoodAnchorage(input),
});
