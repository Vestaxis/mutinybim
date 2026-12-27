/**
 * @jest-environment node
 *
 * Anchors under wood framing by ACI 318-19 Chapter 17, against hand
 * arithmetic. f'c 3,000 psi: its root is 54.772.
 */
import { runWoodAnchorage, WOOD_ANCHORAGE_EXAMPLE, type WoodAnchorageInput } from "../src";

type Concrete = WoodAnchorageInput["concrete"];
type Anchors = WoodAnchorageInput["anchors"];
const concrete = (o: Partial<Concrete> = {}): Concrete => ({ fc_psi: 3000, lambda: 1, cracked: true, thickness_in: 24, edges_in: { along: [100, 100], across: [100, 100] }, cover_in: 1.5, aggregate_in: 0.75, source: "test", ...o });
const anchors = (o: Partial<Anchors> = {}): Anchors => ({ type: "cast_in_headed", diameter_in: 0.625, embedment_in: 8, stress_area_in2: 0.226, bearing_area_in2: 0.671, fya_psi: 36_000, futa_psi: 58_000, ductile: true, torqued: false, in_shear: 1, source: "test", ...o });
const up = (tension_lb: number, o = {}) => [{ name: "U", kind: "wind" as const, tension_lb, source: "test", ...o }];
const base: WoodAnchorageInput = { aci: { edition: "2019", source_reference: "test" }, concrete: concrete(), anchors: anchors(), seismic: { sdc: "B", source: "test" }, concentric: true, load_level: "strength", demands: up(1000) };
const run = (i: unknown) => { const out = runWoodAnchorage(i); return { out, r: out.detail, value: (k: string) => out.values.find((v) => v.key === k)?.value, errors: out.issues.filter((x) => x.severity === "error").map((x) => x.message).join(" ") }; };
/** The capacity a check was held to: `share` is the part of a 1,000 lb load on it. */
const cap = (i: WoodAnchorageInput, key: string, share = 1) => (1000 * share) / (run(i).r?.checks.find((c) => c.key === key)?.utilisation ?? NaN);
const ROOT = Math.sqrt(3000);

describe("tension", () => {
  it("one anchor clear of every edge", () => {
    // 0.75 x 0.226 x 58,000 = 9,831.
    expect(cap(base, "steel_tension")).toBeCloseTo(9831, 0);
    // 0.70 x 24 x 54.772 x 8^1.5 = 20,821.
    expect(cap(base, "breakout_tension")).toBeCloseTo(0.7 * 24 * ROOT * 8 ** 1.5, 3);
    // 0.70 x 8 x 0.671 x 3,000 = 11,273.
    expect(cap(base, "pullout")).toBeCloseTo(11272.8, 1);
    // 1.25 and 1.4 where the concrete is taken as uncracked.
    const un = { ...base, concrete: concrete({ cracked: false }) };
    expect(cap(un, "breakout_tension") / cap(base, "breakout_tension")).toBeCloseTo(1.25, 6);
    expect(cap(un, "pullout") / cap(base, "pullout")).toBeCloseTo(1.4, 6);
    expect(run(base)).toMatchObject({ r: { status: "passes", open: [], worst: { label: "Anchor steel in tension" } } });
  });
  it("near one edge, and near three with the reduced embedment", () => {
    // ca 6, hef 8: ANc = (6 + 12)(24) = 432 of 576; edge factor 0.7 + 0.3 x 6/12 = 0.85.
    expect(cap({ ...base, concrete: concrete({ edges_in: { along: [100, 100], across: [6, 100] } }) }, "breakout_tension")).toBeCloseTo(0.75 * 0.85 * 0.7 * 24 * ROOT * 8 ** 1.5, 2);
    // 6, 4 and 4 in. from the end of an 8 in. wall: hef' = 6/1.5 = 4; ANc = (6 + 6)(4 + 4) = 96 of 144; edge factor 0.9: 4,417 lb.
    expect(cap({ ...base, anchors: anchors({ embedment_in: 10 }), concrete: concrete({ edges_in: { along: [6, 200], across: [4, 4] } }) }, "breakout_tension")).toBeCloseTo((96 / 144) * 0.9 * 0.7 * 24 * ROOT * 8, 1);
  });
  it("a pair shares its concrete until it stands 3 hef apart", () => {
    const pair = (spacing_in: number) => ({ ...base, anchors: anchors({ along: { count: 2, spacing_in }, in_shear: 2 }) });
    const one = 0.7 * 24 * ROOT * 8 ** 1.5;
    // 12 in. apart: (24 + 12) x 24 = 1.5 cones for the whole load.
    expect(cap(pair(12), "breakout_tension")).toBeCloseTo(1.5 * one, 1);
    expect(cap(pair(23.99), "breakout_tension")).toBeCloseTo((47.99 / 24) * one, 1);
    // At 24 in. each stands alone with half of it.
    expect(cap(pair(24), "breakout_tension", 0.5)).toBeCloseTo(one, 1);
  });
  it("side-face blowout only where the embedment passes 2.5 times the edge distance", () => {
    const at = (ca1: number) => ({ ...base, anchors: anchors({ embedment_in: 10 }), concrete: concrete({ edges_in: { along: [100, 100], across: [ca1, 100] } }) });
    expect(run(at(4)).r?.checks.some((c) => c.key === "side_face_across")).toBe(false);
    // 0.70 x 160 x 3 x sqrt(0.671) x 54.772 = 15,075.
    expect(cap(at(3), "side_face_across")).toBeCloseTo(0.7 * 160 * 3 * Math.sqrt(0.671) * ROOT, 1);
  });
});

describe("shear", () => {
  const sill = (o: Partial<Anchors> = {}): WoodAnchorageInput => ({ ...base, concrete: concrete({ edges_in: { along: [12, 12], across: [2.75, 5.25] } }), anchors: anchors({ embedment_in: 7, along: { count: 4, spacing_in: 48 }, in_shear: 4, ...o }), demands: [{ name: "V", kind: "wind", along_lb: 1000, source: "test" }] });
  const vb = (c: number) => Math.min(7 * 8 ** 0.2 * Math.sqrt(0.625), 9) * ROOT * c ** 1.5;
  it("along a sill: twice the value toward the near edge, one bolt at a time", () => {
    // le = 8da = 5. Vb at 2.75 in. = 2,095; 0.70 x 2 x 2,095 = 2,933 for a quarter of the load.
    expect(cap(sill(), "breakout_shear_along_beside", 0.25)).toBeCloseTo(1.4 * vb(2.75), 2);
    expect(1.4 * vb(2.75)).toBeCloseTo(2933, -1);
    // Toward the wall's end: ca1 12, AVc = 8 x 18 of 648, edge factor 0.7 + 0.3 x 2.75/18.
    expect(cap(sill(), "breakout_shear_along_ahead", 0.25)).toBeCloseTo(0.7 * (144 / 648) * (0.7 + (0.3 * 2.75) / 18) * vb(12), 2);
    // 0.65 x 0.6 x 0.226 x 58,000 = 5,112.
    expect(cap(sill(), "steel_shear", 0.25)).toBeCloseTo(5112.1, 1);
    // With two of the four in shear each carries half.
    expect(cap(sill({ in_shear: 2 }), "steel_shear", 0.5)).toBeCloseTo(5112.1, 1);
    expect(cap(sill({ in_shear: 2 }), "breakout_shear_along_beside", 0.5)).toBeCloseTo(1.4 * vb(2.75), 2);
  });
  it("takes pryout at twice the tension breakout, and 0.80 for a grout pad", () => {
    const post = { ...base, demands: [{ name: "V", kind: "wind" as const, across_lb: 1000, source: "test" }] };
    expect(cap(post, "pryout")).toBeCloseTo(2 * 0.7 * 24 * ROOT * 8 ** 1.5, 1);
    expect(cap({ ...post, anchors: anchors({ grout_pad: true }) }, "steel_shear")).toBeCloseTo(0.8 * 5112.1, 0);
  });
  it("adds tension and shear against 1.2 once both pass 0.2", () => {
    const both = (tension_lb: number, across_lb: number) => run({ ...base, demands: up(tension_lb, { across_lb }) }).r?.checks.find((c) => c.key === "interaction")?.utilisation;
    // 8,000/9,831 = 0.8138; 3,000/5,112 = 0.5868; sum 1.4006 over 1.2.
    expect(both(8000, 3000)).toBeCloseTo((8000 / 9831 + 3000 / 5112.12) / 1.2, 4);
    // 1,000/5,112 = 0.196: tension alone.
    expect(both(8000, 1000)).toBeCloseTo(8000 / 9831, 4);
  });
});

describe("what it can't check is named, and never passes", () => {
  const incomplete = (o: Partial<WoodAnchorageInput>, why: RegExp) => {
    const x = run({ ...base, ...o });
    expect([x.value("status"), x.value("passes"), x.value("max_utilisation"), x.value("governing")]).toEqual(["incomplete", false, undefined, undefined]);
    expect(x.errors).toMatch(why);
  };
  it("modes", () => {
    incomplete({ seismic: { sdc: "D", source: "test" }, demands: up(1000, { kind: "seismic" }) }, /Design Category D \(17\.10\)/);
    incomplete({ anchors: anchors({ type: "cast_in_hooked", bearing_area_in2: undefined }) }, /Pullout of a hooked bolt/);
    incomplete({ anchors: anchors({ type: "post_installed" }) }, /installed after the pour/);
    incomplete({ anchors: anchors({ ductile: false }) }, /not a ductile element/);
    incomplete({ anchors: anchors({ along: { count: 2, spacing_in: 6 }, in_shear: 2 }), concentric: false }, /off the middle/);
    incomplete({ concrete: concrete({ thickness_in: 40 }), anchors: anchors({ embedment_in: 26 }) }, /over 25 in/);
    // Wind in SDC D, and seismic in SDC B, are not 17.10's.
    expect(run({ ...base, seismic: { sdc: "D", source: "test" } }).value("status")).toBe("passes");
    expect(run({ ...base, demands: up(1000, { kind: "seismic" }) }).value("status")).toBe("passes");
  });
  it("inputs, load level and edition", () => {
    incomplete({ load_level: "asd" as never }, /strength-level loads.*not converted/);
    incomplete({ concrete: { ...concrete(), cracked: undefined as never } }, /cracked/);
    incomplete({ anchors: anchors({ embedment_in: 24 }) }, /as deep as the concrete/);
    incomplete({ demands: up(0) }, /Give the anchors a load/);
    expect(run({ ...base, aci: { edition: "2025", source_reference: "test" } })).toMatchObject({ r: null, errors: expect.stringMatching(/ACI 318 2025 is not implemented/) });
  });
  it("still fails what is over, and holds edge distance and spacing to their least", () => {
    expect(run({ ...base, demands: up(9832) }).value("status")).toBe("fails");
    expect(run({ ...base, demands: up(9830) }).value("status")).toBe("passes");
    // 4da = 2.5 in.; twice the aggregate is 1.5 in.
    expect(run({ ...base, anchors: anchors({ along: { count: 2, spacing_in: 2.4 }, in_shear: 2 }) }).errors).toMatch(/Anchor spacing is over/);
    expect(run({ ...base, concrete: concrete({ edges_in: { along: [100, 100], across: [1.4, 100] } }) }).errors).toMatch(/Anchor edge distance is over/);
  });
});

it("words a metric model's check in SI, and runs its own example", () => {
  // 1,000 lb = 4.45 kN; 8 in. = 203 mm.
  expect(run(base).r?.checks.find((c) => c.key === "breakout_tension")?.wordsMetric).toMatch(/4\.45 kN vs 92\.62 kN.*hef 203 mm/);
  expect(run(WOOD_ANCHORAGE_EXAMPLE).value("status")).toBe("passes");
});
