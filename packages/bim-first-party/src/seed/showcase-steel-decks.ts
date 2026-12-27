// SPDX-License-Identifier: Apache-2.0
import type { Command, Vec2 } from "@permitzip/bim-kernel";
import { CFS_DECK_SHEET_ID, CFS_FLOOR_CATEGORY, CFS_FLOOR_CLASS, CFS_ROOF_CATEGORY, CFS_ROOF_CLASS, cfsDeckValues, type CfsFloorSettingsInput, type CfsRoofSettingsInput } from "@permitzip/bim-pack-structural";

/**
 * S-635, S-636, S-637 and S-638: floors and roofs framed in cold-formed steel, each member worked out from a native floor or roof.
 *
 * S-635 a 28 ft x 16 ft floor with a stair hole, over a girder on posts. S-636 an L-shaped floor turned 30 degrees, its
 * joists hung on a flush W10x33. S-637 a 6 in 12 gable on a ridge beam. S-638 a 6 in 12 hip, and a 3 in 12 shed with a
 * skylight. Checked to AISI S100-16 under the records S-631 makes. Every load, strength and product is invented. Far from
 * the campus, north of S-631.
 */

const IN = 25.4;
const FT = 304.8;
const X0 = 940_000;
const Y0 = 860_000;
const SYN = "Synthetic: stated by the engineer for this sheet";
type Place = (xIn: number, yIn: number) => Vec2;
const from = (dx: number, dy: number, turnDeg = 0): Place => {
  const [c, s] = [Math.cos((turnDeg * Math.PI) / 180), Math.sin((turnDeg * Math.PI) / 180)];
  return (x, y) => ({ x: Math.round((X0 + (dx + x * c - y * s) * IN) * 1000) / 1000, y: Math.round((Y0 + (dy + x * s + y * c) * IN) * 1000) / 1000 });
};
const RECT = from(0, 0);
const ELL = from(620, 0, 30);
const GABLE = from(0, 640);
const HIP = from(480, 640);
const SHED = from(960, 640);

export const STEEL_DECKS_GROUP = "group-s635-steel-decks";
export const STEEL_DECK_SHEETS = { rect: "sheet-s635-steel-floor", ell: "sheet-s636-steel-floor-l", gable: "sheet-s637-steel-gable", hip: "sheet-s638-steel-hip" } as const;
export const STEEL_DECKS = {
  rect: { host: "s635-floor", set: "s635-steel-floor", supports: ["s635-w-west", "s635-w-east"] },
  ell: { host: "s636-floor", set: "s636-steel-floor", supports: ["s636-w-west", "s636-w-east", "s636-b1"] },
  gable: { host: "s637-roof", set: "s637-steel-roof", supports: ["s637-w-south", "s637-w-north"] },
  hip: { host: "s638-hip", set: "s638-steel-hip", supports: ["s638-w-south", "s638-w-north", "s638-w-west", "s638-w-east"] },
  shed: { host: "s638-shed", set: "s638-steel-shed", supports: ["s638-w-low", "s638-w-high"] },
} as const;
export const STEEL_DECK_VIEWS = {
  rect: ["view-s635-plan", "view-s635-section", "view-s635-3d"], ell: ["view-s636-plan", "view-s636-section", "view-s636-3d"],
  gable: ["view-s637-plan", "view-s637-section", "view-s637-3d"], hip: ["view-s638-plan-hip", "view-s638-plan-shed", "view-s638-section", "view-s638-3d"],
} as const;

/** The underside of a 10 in joist under a 3/4 in deck at Level 2, 12 ft up. */
const UNDER = 144 - 10.75;
const WALL = 96;
/** An 8 in rafter at 6 in 12 and a 10 in one at 3 in 12, measured plumb. */
const PLUMB_8 = 8 * Math.sqrt(1.25);
const PLUMB_10 = 10 * Math.sqrt(1 + 0.25 ** 2);
/** The shed roof's underside at its low edge, 12 in outside the wall. */
const SHED_BASE = WALL + PLUMB_10 - 3;

type Design = NonNullable<CfsFloorSettingsInput["design"]>;
const strength = (availableLb: number, upliftLb: number) => ({ availableLb, upliftLb, source: SYN });
const elsewhere = (keys: readonly string[]) => Object.fromEntries(keys.map((k) => [k, SYN]));
const FLOOR: Design = {
  method: "ASD", combination: "D + L", loadSource: SYN, fyKsi: 50, fuKsi: 65, materialSource: "Synthetic: Grade 50 steel as stated", steadyPsf: 12, patternPsf: 40,
  service: { steadyPsf: 0, patternPsf: 40, spanOver: 360, source: SYN }, bracing: { topIn: "held", bottomIn: 84, source: SYN }, carrierBracing: { topIn: 16, bottomIn: 16, source: SYN },
  connections: { joist_beam: strength(1800, 600), tail_header: strength(1500, 500), header_trimmer: strength(2500, 800), girder_seat: strength(9000, 3000), post_ends: strength(12_000, 3000) },
  separately: elsewhere(["edges", "supports", "diaphragm", "built_up", "other_loads", "vibration"]),
};
const ROOF: Design = {
  method: "ASD", combination: "D + S", loadSource: SYN, fyKsi: 50, fuKsi: 65, materialSource: "Synthetic: Grade 50 steel as stated", steadyPsf: 12, patternPsf: 20,
  service: { steadyPsf: 0, patternPsf: 20, spanOver: 240, source: SYN }, uplift: { netPsf: 12, combination: "0.6D + 0.6W", source: SYN },
  bracing: { topIn: "held", bottomIn: 56, freeEndHeld: true, source: SYN }, carrierBracing: { topIn: 24, bottomIn: 24, freeEndHeld: true, source: SYN },
  connections: {
    rafter_wall: strength(1500, 700), rafter_ridge: strength(1200, 600), rafter_hip: strength(900, 450), hip_wall: strength(2500, 1000), hip_ridge: strength(2500, 1000), girder_seat: strength(9000, 3000), post_ends: strength(12_000, 3000),
    tail_header: strength(1200, 600), header_trimmer: strength(1800, 800),
  },
  separately: elsewhere(["edges", "supports", "diaphragm", "built_up", "uplift", "other_loads"]),
};
/** Snow on one side of the gable, and a drift in that case that falls to nothing 8 ft from the west end. */
const SNOW: Partial<Design> = {
  cases: [{ id: "UNB", label: "unbalanced snow", planes: { f0: { steadyPsf: 12, patternPsf: 30, service: { patternPsf: 30 } }, f1: { steadyPsf: 12, patternPsf: 6, service: { patternPsf: 6 } } }, source: SYN }],
  placed: [{ id: "DRIFT", area: [GABLE(0, -12), GABLE(96, -12), GABLE(96, 300), GABLE(0, 300)], pattern: 15, service: { pattern: 15 }, taper: { from: GABLE(0, 0), to: GABLE(96, 0) }, cases: ["UNB"], source: SYN }],
};
const STRAP = { widthIn: 1.5, mils: 43 } as const;
const posts = (atIn: readonly number[]) => atIn.map((v) => v * IN);

export const STEEL_DECK_SETTINGS: { readonly [K in keyof typeof STEEL_DECKS]: CfsFloorSettingsInput | CfsRoofSettingsInput } = {
  rect: { kind: "floor", hostId: STEEL_DECKS.rect.host, design: FLOOR, layout: {
    joist: "1000S162-54", rim: "1000T200-54", spacingMm: 16 * IN, directionDeg: 0, supports: [...STEEL_DECKS.rect.supports], headerPlies: 2, trimmerPlies: 2, blockingAtSupports: true, bridging: { ...STRAP, rowsMm: [84 * IN, 252 * IN] }, coating: "G60",
    girders: [{ id: "G1", ...RECT(168, 96), size: "1000S250-97", plies: 2, postsMm: posts([2, 64, 128, 190]), post: "600S200-68", postPlies: 2, postBaseMm: 0 }],
  } },
  ell: { kind: "floor", hostId: STEEL_DECKS.ell.host, design: FLOOR, layout: { joist: "1000S162-54", rim: "1000T200-54", spacingMm: 16 * IN, directionDeg: 30, supports: [...STEEL_DECKS.ell.supports], bridging: { ...STRAP, rowsMm: [73 * IN, 218 * IN] }, coating: "G60" } },
  gable: { kind: "roof", hostId: STEEL_DECKS.gable.host, design: { ...ROOF, ...SNOW }, layout: {
    rafter: "800S162-54", spacingMm: 24 * IN, supports: [...STEEL_DECKS.gable.supports], blockingAtSupports: true, bridging: { ...STRAP, rowsMm: [61 * IN, 108 * IN] }, coating: "G60",
    ridge: { size: "1200S250-97", plies: 2, postsMm: posts([2.75, 120, 240, 357.25]), post: "600S250-97", postPlies: 2, postBaseMm: 0 },
  } },
  hip: { kind: "roof", hostId: STEEL_DECKS.hip.host, design: ROOF, layout: {
    rafter: "800S162-54", spacingMm: 24 * IN, supports: [...STEEL_DECKS.hip.supports], bridging: { ...STRAP, rowsMm: [61 * IN, 108 * IN] }, hip: { size: "800S250-97", plies: 2 }, coating: "G60",
    ridge: { size: "1200S250-97", plies: 2, postsMm: posts([2, 70]), post: "600S250-97", postPlies: 2, postBaseMm: 0 },
  } },
  shed: { kind: "roof", hostId: STEEL_DECKS.shed.host, design: ROOF, layout: { rafter: "1000S162-54", spacingMm: 16 * IN, supports: [...STEEL_DECKS.shed.supports], headerPlies: 2, trimmerPlies: 2, bridging: { ...STRAP, rowsMm: [58 * IN, 105 * IN] }, coating: "G60" } },
};

/** The floors, roofs, supports and framing sets. Run after S-631, whose AISI records the checks read. */
export function showcaseSteelDecks(): readonly Command[] {
  const wall = (elementId: string, p: Place, [x0, y0, x1, y1]: readonly [number, number, number, number], heightIn: number): Command => ({
    type: "create_element", elementId, levelId: "L1", kind: "wall", placement: { kind: "line", start: p(x0, y0), end: p(x1, y1) }, size: { thicknessMm: 5.5 * IN, heightMm: heightIn * IN },
  });
  const floor = (elementId: string, outline: Vec2[], mark: string, holes: Vec2[][] = []): Command => ({
    type: "create_element", elementId, levelId: "L2", kind: "slab", placement: { kind: "area", outline, ...(holes.length ? { holes } : {}) }, size: { thicknessMm: 0.75 * IN }, values: { mark },
  } as Command);
  const roof = (elementId: string, outline: Vec2[], form: "gable" | "hip" | "shed", rise: number, baseIn: number, mark: string, holes: Vec2[][] = []): Command => ({
    type: "create_element", elementId, kind: "architecture.roof", levelId: "L1", placement: { kind: "area", outline, ...(holes.length ? { holes } : {}) }, size: { thicknessMm: IN },
    values: { "architecture.roof_form": form, "architecture.slope_rise": rise, ...(form === "hip" ? {} : { "architecture.slope_direction_deg": 90 }), "architecture.base_offset_mm": Math.round(baseIn * IN * 1000) / 1000, mark },
  } as Command);
  const set = (key: keyof typeof STEEL_DECKS, position: Vec2): Command => {
    const input = STEEL_DECK_SETTINGS[key];
    const out = cfsDeckValues(input);
    if ("refused" in out) throw new Error(`${STEEL_DECKS[key].set}: ${out.refused}`);
    const isFloor = input.kind === "floor";
    return {
      type: "create_element", elementId: STEEL_DECKS[key].set, levelId: isFloor ? "L2" : "L1", kind: "component", category: isFloor ? CFS_FLOOR_CATEGORY : CFS_ROOF_CATEGORY, classId: isFloor ? CFS_FLOOR_CLASS : CFS_ROOF_CLASS,
      placement: { kind: "point", position, rotationDeg: 0 }, size: { widthMm: 300, depthMm: 300 }, values: Object.fromEntries(Object.entries(out.values).filter(([, v]) => v !== null)),
    } as Command;
  };
  const four = (p: Place, x0: number, y0: number, x1: number, y1: number) => [p(x0, y0), p(x1, y0), p(x1, y1), p(x0, y1)];
  const [rw, re] = STEEL_DECKS.rect.supports;
  const [lw, le, b1] = STEEL_DECKS.ell.supports;
  const [gs, gn] = STEEL_DECKS.gable.supports;
  const [hs, hn, hw, he] = STEEL_DECKS.hip.supports;
  const [sl, sh] = STEEL_DECKS.shed.supports;
  return [
    wall(rw, RECT, [2.75, 0, 2.75, 192], UNDER), wall(re, RECT, [333.25, 0, 333.25, 192], UNDER),
    floor(STEEL_DECKS.rect.host, four(RECT, 0, 0, 336, 192), "S635 DECK", [four(RECT, 200, 64, 284, 104)]),
    set("rect", RECT(168, 96)),
    wall(lw, ELL, [2.75, 0, 2.75, 216], UNDER), wall(le, ELL, [285.25, 0, 285.25, 120], UNDER),
    { type: "create_element", elementId: b1, levelId: "L2", kind: "beam", classId: "struct.beam_steel", placement: { kind: "line", start: ELL(146, 0), end: ELL(146, 216) }, baseOffsetMm: -0.75 * IN, values: { "struct.section": "W10X33", mark: "S636-B1" } } as Command,
    floor(STEEL_DECKS.ell.host, [ELL(0, 0), ELL(288, 0), ELL(288, 120), ELL(150, 120), ELL(150, 216), ELL(0, 216)], "S636 DECK"),
    set("ell", ELL(80, 60)),
    wall(gs, GABLE, [0, 2.75, 360, 2.75], WALL), wall(gn, GABLE, [0, 285.25, 360, 285.25], WALL),
    roof(STEEL_DECKS.gable.host, four(GABLE, 0, -12, 360, 300), "gable", 0.5, WALL + PLUMB_8 - 6, "S637 ROOF"),
    set("gable", GABLE(180, 144)),
    wall(hs, HIP, [0, 2.75, 360, 2.75], WALL), wall(hn, HIP, [0, 285.25, 360, 285.25], WALL), wall(hw, HIP, [2.75, 0, 2.75, 288], WALL), wall(he, HIP, [357.25, 0, 357.25, 288], WALL),
    roof(STEEL_DECKS.hip.host, four(HIP, -12, -12, 372, 300), "hip", 0.5, WALL + PLUMB_8 - 6, "S638 HIP ROOF"),
    set("hip", HIP(180, 144)),
    wall(sl, SHED, [0, 2.75, 192, 2.75], WALL), wall(sh, SHED, [0, 141.25, 192, 141.25], SHED_BASE + 0.25 * 150.5 - PLUMB_10),
    roof(STEEL_DECKS.shed.host, four(SHED, 0, -12, 192, 144), "shed", 0.25, SHED_BASE, "S638 SHED ROOF", [four(SHED, 64, 48, 96, 96)]),
    set("shed", SHED(96, 66)),
  ];
}

/** Plans, sections, 3D views, schedules and notes. */
export function showcaseSteelDeckSheets(): readonly Command[] {
  const show = { groupDisplay: { [STEEL_DECKS_GROUP]: "show" as const } };
  const every = Object.values(STEEL_DECKS).flatMap((d) => [d.host, d.set, ...d.supports]);
  const crop = (points: readonly Vec2[]) => ({ min: { x: Math.min(...points.map((p) => p.x)), y: Math.min(...points.map((p) => p.y)) }, max: { x: Math.max(...points.map((p) => p.x)), y: Math.max(...points.map((p) => p.y)) } });
  const plan = (viewId: string, name: string, level: string, points: readonly Vec2[], scale: number): Command => ({ type: "create_view", viewId, name, viewType: "floor_plan", crop: crop(points), props: { ...show, discipline: "structure", level, scale, detailLevel: "fine" } } as Command);
  // Each section starts at the top of its plan, so its mark is clear of the view title below.
  // The deck itself is hidden in the sections and 3D views, so the steel under it shows.
  const section = (viewId: string, name: string, planId: string, [start, end]: readonly [Vec2, Vec2], topFt: number, depthFt: number, scale: number, hidden: readonly string[]): Command => ({
    type: "create_view", viewId, name, viewType: "section", crop: { min: { x: 0, y: -FT }, max: { x: Math.hypot(end.x - start.x, end.y - start.y), y: topFt * FT } },
    props: { ...show, discipline: "structure", scale, detailLevel: "fine", hiddenElementIds: [...hidden], section: { start, end, depthMm: depthFt * FT, direction: -1, referencingViewId: planId } },
  } as Command);
  const threeD = (viewId: string, name: string, points: readonly Vec2[], center: Vec2, half: readonly [number, number, number], z: number, scale: number, hidden: readonly string[], rotationDeg = 0): readonly Command[] => [
    { type: "create_view", viewId, name, viewType: "three_d", crop: crop(points), props: { ...show, discipline: "structure", scale, hiddenElementIds: [...hidden] } } as Command,
    { type: "set_3d_crop_box", viewId, box: { center: { ...center, z: z * FT }, halfSize: { x: half[0] * FT, y: half[1] * FT, z: half[2] * FT }, rotationDeg } } as Command,
  ];
  const sheet = (sheetId: string, number: string, name: string, sortOrder: number): Command => ({ type: "create_sheet", sheetId, number, name, discipline: "structure", group: "Structural", sortOrder } as Command);
  const put = (sheetId: string, viewId: string, x: number, y: number): Command => ({ type: "place_viewport", viewportId: viewId.replace("view-", "vp-"), sheetId, viewId, center: { x, y } });
  const schedule = (sheetId: string, subjectId: string, title: string, x: number, y: number): Command => ({ type: "add_field_block", itemId: `calc-${subjectId}`, sheetId, at: { x, y }, textSize: 1.4, block: { template: "Steel floor or roof framing schedule and checks", subjectId, title, calc: { template: CFS_DECK_SHEET_ID } } } as Command);
  const note = (sheetId: string, itemId: string, at: Vec2, width: number, title: string, lines: readonly string[]): Command => ({
    type: "create_text_note", itemId, ownerId: sheetId, at, width, textSize: 2.1, paragraphs: [{ runs: [{ text: title, bold: true }] }, ...[...lines, "SYNTHETIC LOADS AND STRENGTHS. NOT FOR CONSTRUCTION."].map((text) => ({ runs: [{ text }] }))],
  } as Command);
  const four = (p: Place, x0: number, y0: number, x1: number, y1: number) => [p(x0, y0), p(x1, y0), p(x1, y1), p(x0, y1)];
  const [r0, r1, r2] = STEEL_DECK_VIEWS.rect;
  const [l0, l1, l2] = STEEL_DECK_VIEWS.ell;
  const [g0, g1, g2] = STEEL_DECK_VIEWS.gable;
  const [h0, h1, h2, h3] = STEEL_DECK_VIEWS.hip;
  const S = STEEL_DECK_SHEETS;
  const ellBox = [ELL(-24, -24), ELL(312, -24), ELL(312, 144), ELL(174, 240), ELL(-24, 240)];
  return [
    { type: "create_group", groupId: STEEL_DECKS_GROUP, name: "S-635, S-636, S-637 and S-638 Steel Floors and Roofs", description: "Synthetic floors and roofs framed in cold-formed steel, their walls and a beam; shown only on S-635 to S-638.", defaultVisibility: "hide" },
    { type: "assign_elements_to_group", groupId: STEEL_DECKS_GROUP, ids: every },

    plan(r0, "Steel Floor Framing Plan", "Level 2", four(RECT, -24, -24, 360, 216), 48),
    section(r1, "Steel Floor, Section across the Joists", r0, [RECT(232, 210), RECT(232, -18)], 14, 6, 32, [STEEL_DECKS.rect.host]),
    ...threeD(r2, "Steel Floor Framing, 3D", four(RECT, -24, -24, 360, 216), RECT(168, 96), [15.5, 9.5, 7.2], 6.5, 48, [STEEL_DECKS.rect.host]),
    sheet(S.rect, "S-635", "STEEL FLOOR FRAMING", 367.999997), put(S.rect, r0, 150, 110), put(S.rect, r1, 150, 320), put(S.rect, r2, 610, 300),
    schedule(S.rect, STEEL_DECKS.rect.set, "STEEL FLOOR FRAMING SCHEDULE AND CHECKS (SYNTHETIC)", 290, 24),
    note(S.rect, "note-s635-basis", { x: 560, y: 24 }, 200, "STEEL FLOOR FRAMING WORKED OUT FROM THE FLOOR", [
      "1. THE ENGINEER STATES THE JOIST, RIM TRACK, SPACING, DIRECTION, SUPPORTS, GIRDER AND BRACING ROWS. JOISTS, TRACK, HEADERS, TRIMMERS, TAILS, GIRDER AND POSTS FOLLOW THE FLOOR, ITS HOLE AND ITS WALLS, AND CHANGE WITH THEM.",
      "2. EACH MEMBER IS DRAWN AS ITS OWN WEB, FLANGES AND LIPS. PAIRS STAND BACK TO BACK.",
      "3. JOISTS, TAILS, HEADERS, TRIMMERS, GIRDER AND POSTS ARE CHECKED BY AISI S100-16 FOR THE WORST ARRANGEMENT OF THE LIVE LOAD ON THE SPANS. LOADS PASS FROM TAILS TO HEADERS TO TRIMMERS, AND FROM JOISTS TO GIRDER TO POSTS.",
      "4. A CONNECTION PASSES ONLY AGAINST A STRENGTH STATED FOR IT WITH ITS SOURCE. NONE IS ASSUMED.",
      "5. TRACK BENDING, THE DECK AND DIAPHRAGM, TWIST, VIBRATION AND WHAT STANDS UNDER THE WALLS ARE NOT WORKED OUT HERE. THE SCHEDULE SAYS WHERE EACH IS SETTLED.",
    ]),

    plan(l0, "Steel Floor Framing Plan, L-Shaped", "Level 2", ellBox, 64),
    section(l1, "Steel Floor, Section at the Flush Beam", l0, [ELL(306, 60), ELL(-18, 60)], 14, 3, 48, [STEEL_DECKS.ell.host]),
    ...threeD(l2, "Steel Floor Framing on a Flush Beam, 3D", ellBox, ELL(144, 108), [14, 10.5, 7.2], 6.5, 48, [STEEL_DECKS.ell.host], 30),
    sheet(S.ell, "S-636", "STEEL FLOOR FRAMING ON A FLUSH BEAM", 367.9999975), put(S.ell, l0, 150, 130), put(S.ell, l1, 150, 340), put(S.ell, l2, 610, 300),
    schedule(S.ell, STEEL_DECKS.ell.set, "L-SHAPED STEEL FLOOR SCHEDULE AND CHECKS (SYNTHETIC)", 290, 24),
    note(S.ell, "note-s636-basis", { x: 560, y: 24 }, 200, "JOISTS HUNG ON A FLUSH BEAM", [
      "1. THE FLOOR IS L-SHAPED AND TURNED 30 DEGREES. EVERY EDGE IS SQUARE OR PARALLEL TO THE JOISTS. AN EDGE AT ANY OTHER ANGLE IS REPORTED, NOT FRAMED.",
      "2. BEAM S636-B1'S TOP IS AT THE JOISTS' TOPS, SO THEY STOP AT ITS FLANGE AND HANG IN A CONNECTION. A BEAM WHOSE TOP IS AT THEIR UNDERSIDES CARRIES THEM ON A SEAT. AT ANY OTHER HEIGHT IT CARRIES NOTHING, AND THE JOISTS OVER IT ARE REPORTED.",
      "3. THE JOIST TO BEAM CONNECTION IS CHECKED ONLY AGAINST THE STRENGTH STATED FOR IT. THE CLIP, ITS WELD OR SCREWS AND THE COPED FLANGE ARE THE ENGINEER'S.",
      "4. THE SCHEDULE GIVES THE LOAD BROUGHT TO THE BEAM. THE BEAM IS NOT DESIGNED HERE, AND ITS COLUMNS ARE NOT SHOWN.",
    ]),

    plan(g0, "Steel Roof Framing Plan, Gable", "Level 1", four(GABLE, -24, -36, 384, 324), 64),
    section(g1, "Steel Gable Roof, Section at the Ridge", g0, [GABLE(184, 318), GABLE(184, -30)], 16, 6, 48, [STEEL_DECKS.gable.host]),
    ...threeD(g2, "Steel Gable Roof Framing, 3D", four(GABLE, -24, -36, 384, 324), GABLE(180, 144), [16.5, 14.5, 8.5], 7.8, 64, [STEEL_DECKS.gable.host]),
    sheet(S.gable, "S-637", "STEEL ROOF FRAMING, GABLE", 367.999998), put(S.gable, g0, 150, 120), put(S.gable, g1, 150, 330), put(S.gable, g2, 610, 300),
    schedule(S.gable, STEEL_DECKS.gable.set, "GABLE ROOF STEEL FRAMING SCHEDULE AND CHECKS (SYNTHETIC)", 290, 24),
    note(S.gable, "note-s637-basis", { x: 560, y: 24 }, 200, "STEEL RAFTERS WORKED OUT FROM THE ROOF'S PLANES", [
      "1. EACH RAFTER FOLLOWS ITS ROOF PLANE, SQUARE TO THE SLOPE, WITH PLUMB CUTS AT THE EAVE AND RIDGE.",
      "2. A STEEL RAFTER IS NEVER NOTCHED OVER THE WALL. IT STAYS WHOLE AND A CONNECTION CARRIES IT, DOWN AND UP, AT THE STRENGTH THE ENGINEER STATES.",
      "3. THE RIDGE CARRIES THE RAFTERS TO ITS POSTS, SO THEY DO NOT PUSH THE WALLS OUT. A GABLE WITHOUT SUCH A RIDGE IS REPORTED, NOT FRAMED.",
      "4. LOADS ARE ON PLAN. EACH RAFTER IS CHECKED BY AISI S100-16 FOR WHAT BENDS IT, FOR WHAT RUNS ALONG IT, AND FOR THE STATED NET UPLIFT WITH ITS OTHER FLANGE IN COMPRESSION.",
      "5. EACH CHECK KEEPS THE WORSE OF EVEN SNOW AND SNOW ON ONE SIDE WITH A DRIFT AT THE WEST END. THE ENGINEER STATES HOW MUCH. THE DECK AS A DIAPHRAGM IS NOT WORKED OUT HERE.",
    ]),

    plan(h0, "Steel Roof Framing Plan, Hip", "Level 1", four(HIP, -36, -36, 396, 324), 64),
    plan(h1, "Steel Roof Framing Plan, Shed", "Level 1", four(SHED, -24, -36, 216, 168), 48),
    section(h2, "Steel Shed Roof, Section", h1, [SHED(82, 162), SHED(82, -30)], 14, 5, 48, [STEEL_DECKS.shed.host]),
    ...threeD(h3, "Steel Hip Roof Framing, 3D", four(HIP, -36, -36, 396, 324), HIP(180, 144), [17, 14.5, 8.5], 7.8, 96, [STEEL_DECKS.hip.host]),
    sheet(S.hip, "S-638", "STEEL ROOF FRAMING, HIP AND SHED", 367.9999985), put(S.hip, h0, 150, 120), put(S.hip, h1, 590, 345), put(S.hip, h2, 590, 480), put(S.hip, h3, 150, 330),
    schedule(S.hip, STEEL_DECKS.hip.set, "HIP ROOF STEEL FRAMING SCHEDULE AND CHECKS (SYNTHETIC)", 290, 24),
    schedule(S.hip, STEEL_DECKS.shed.set, "SHED ROOF STEEL FRAMING SCHEDULE AND CHECKS (SYNTHETIC)", 510, 24),
    note(S.hip, "note-s638-basis", { x: 30, y: 450 }, 240, "HIPS, JACKS AND A SKYLIGHT", [
      "1. JACKS HANG ON HIPS OF TWO SECTIONS, AND THE HIPS ON THE RIDGE AND THE CORNER OF THE WALLS. THE ROOF'S SHARE ON EACH JACK TAPERS, AND IS TAKEN AT ITS WIDER END.",
      "2. A ROOF WITH A VALLEY, OR AN OUTLINE ITS PLANES DO NOT FILL, IS REPORTED AS NOT FRAMED AND CAN'T BE SAVED AS PARTS.",
    ]),
  ];
}
