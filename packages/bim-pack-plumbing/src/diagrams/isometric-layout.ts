import { ONE_LINE_TEXT_MM, diagramNodes, drainSystemKinds, elevationText, oneLineItemsExtent, oneLineTextHeight, oneLineTextWidth } from "@permitzip/bim-kernel";
import type { UnitSystem, DiagramNode, DiagramPipe, ElementId, IsometricAzimuth, OneLineItem, OneLineTextLine, PipeLabel, RiserLevel, Vec2 } from "@permitzip/bim-kernel";
// Keep the original plumbing package imports working after moving the shared orientation to the kernel.
export { ISOMETRIC_AZIMUTHS, type IsometricAzimuth } from "@permitzip/bim-kernel";
import { edgeLengthText } from "./edge-text";
import { classifyPlumbingDevice } from "./plumbing-topology";
import { defaultPipeLabels, fitRiserLayoutWidth, pipeLook, type PipeRef, type PipingLayout } from "./piping-layout";

/**
 * The plumbing isometric: every pipe of the systems drawn, at its real place
 * in the model, projected at 30° from a configurable viewing azimuth
 * (`sw` | `se` | `nw` | `ne`, default `sw`) so stacks stand vertical and each
 * floor's branches lie on their own planes. Includes 3D over/under crossing
 * break gaps, isometric elbow/tee/wye fitting ticks, non-overlapping fixture
 * AND inline device callouts (meters, RPZs, gas regulators, shutoff valves,
 * cleanouts) with thin displaced leaders, and optional marks where each
 * standing pipe passes a floor, with the floor's name and elevation.
 */

const COS30 = Math.cos(Math.PI / 6);
const SIN30 = 0.5;
/** Paper mm per model mm: 1/4" = 1'-0" down to 1/64" = 1'-0". */
const SMALLEST = 1 / 768;
const SCALES = [1 / 48, 1 / 96, 1 / 192, 1 / 384, SMALLEST] as const;
const MAX_W = 560;
const MAX_H = 400;
/** An isometric labels only pieces long enough to read beside (a fixture's short arm is named by the fixture). */
const MIN_LABEL_MM = 15;
/** Half-width of the break gap opened in a farther pipe where a nearer pipe crosses over it (paper mm). */
const CROSS_GAP_MM = 1.4;
/** Half-length of isometric fitting socket ticks at pipe junctions (paper mm). */
const TICK_HALF_MM = 0.85;
/** Offset along each leg from a junction vertex to its fitting tick (paper mm). */
const TICK_OFFSET_MM = 1.1;
/** How far a floor's mark runs past the pipe on each side, and the gap to its label (paper mm). */
const FLOOR_MARK_MM = 5;
const FLOOR_LABEL_GAP_MM = 1;
/** A longer floor name wraps, so it doesn't take the drawing's room (paper mm). */
const FLOOR_LABEL_MAX_MM = 45;
/** A pipe that ends on a floor passes it: how far off it may stop (model mm). */
const FLOOR_TOUCH_MM = 1;

const round = (p: Vec2): Vec2 => ({ x: Math.round(p.x * 100) / 100, y: Math.round(p.y * 100) / 100 });

/** Right-handed 30° isometric projection for any viewing azimuth (`sw` default). Vertical Z always maps straight up. */
export function projectIsometric(p: { readonly x: number; readonly y: number; readonly z: number }, azimuth: IsometricAzimuth = "sw"): Vec2 {
  let u: number;
  let v: number;
  switch (azimuth) {
    case "se":
      u = p.y;
      v = -p.x;
      break;
    case "ne":
      u = -p.x;
      v = -p.y;
      break;
    case "nw":
      u = -p.y;
      v = p.x;
      break;
    case "sw":
    default:
      u = p.x;
      v = p.y;
      break;
  }
  return { x: (u - v) * COS30, y: (u + v) * SIN30 + p.z };
}

/** Isometric camera depth for the chosen viewing azimuth (larger is closer to the viewer). */
export function isometricDepth(p: { readonly x: number; readonly y: number; readonly z: number }, azimuth: IsometricAzimuth = "sw"): number {
  switch (azimuth) {
    case "se":
      return p.x - p.y + p.z;
    case "ne":
      return p.x + p.y + p.z;
    case "nw":
      return -p.x + p.y + p.z;
    case "sw":
    default:
      return -p.x - p.y + p.z;
  }
}

function isoDeviceLabel(n: DiagramNode): string {
  const dk = classifyPlumbingDevice(n);
  const raw = (n.lines[0]?.text ?? n.name).trim().toUpperCase();
  if (dk === "cleanout") {
    return /^(F|W)?CO(-\w+)?$/.test(raw) ? raw : "CO";
  }
  if (dk === "shutoff_valve") {
    return /^(SOV|V|BV)(-\w+)?$/.test(raw) ? raw : "SOV";
  }
  if (dk === "check_valve") {
    return /^CV(-\w+)?$/.test(raw) ? raw : "CV";
  }
  if (dk === "balancing_valve") {
    return /^(BV|CS)(-\w+)?$/.test(raw) ? raw : "BV";
  }
  if (dk === "drip_leg") {
    return /^(ST|DRIP)(-\w+)?$/.test(raw) ? raw : "DRIP";
  }
  if (dk === "backwater_valve") {
    return /^BWV(-\w+)?$/.test(raw) ? raw : "BWV";
  }
  if (dk === "prv" && !/^PRV(-\w+)?$/.test(raw)) {
    return "PRV";
  }
  return raw;
}

interface Seg2D {
  readonly pipe: DiagramPipe;
  readonly a: Vec2;
  readonly b: Vec2;
  readonly da: number;
  readonly db: number;
  readonly len: number;
  readonly id: string;
  /** Where a nearer pipe crosses in front, in mm along it from `a`. */
  readonly gaps: Array<readonly [number, number]>;
}

interface LabelBox {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

function boxesOverlap(a: LabelBox, b: LabelBox): boolean {
  return a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0;
}

/** Whether the segment p->q enters the box. */
function segmentInBox(p: Vec2, q: Vec2, box: LabelBox): boolean {
  let lo = 0;
  let hi = 1;
  for (const [from, by, min, max] of [[p.x, q.x - p.x, box.x0, box.x1], [p.y, q.y - p.y, box.y0, box.y1]] as const) {
    if (Math.abs(by) < 1e-9) {
      if (from <= min || from >= max) return false;
      continue;
    }
    const [enter, leave] = by > 0 ? [(min - from) / by, (max - from) / by] : [(max - from) / by, (min - from) / by];
    lo = Math.max(lo, enter);
    hi = Math.min(hi, leave);
  }
  return lo < hi;
}

/** Parameter (t, u) where segment p0->p1 strictly crosses q0->q1 away from endpoints, or null. */
function interiorCross(p0: Vec2, p1: Vec2, q0: Vec2, q1: Vec2): { t: number; u: number } | null {
  const dx = p1.x - p0.x;
  const dy = p1.y - p0.y;
  const ex = q1.x - q0.x;
  const ey = q1.y - q0.y;
  const den = dx * ey - dy * ex;
  if (Math.abs(den) < 1e-6) return null;
  const wx = q0.x - p0.x;
  const wy = q0.y - p0.y;
  const t = (wx * ey - wy * ex) / den;
  const u = (wx * dy - wy * dx) / den;
  if (t <= 0.02 || t >= 0.98 || u <= 0.02 || u >= 0.98) return null;
  return { t, u };
}

/** Merge overlapping [lo, hi] cut intervals along a segment of length `len` and return visible sub-segments. */
function splitByGaps(a: Vec2, b: Vec2, len: number, cuts: ReadonlyArray<readonly [number, number]>): Array<readonly [Vec2, Vec2]> {
  if (cuts.length === 0 || len < 1e-6) return [[a, b]];
  const sorted = [...cuts].sort((x, y) => x[0] - y[0]);
  const merged: Array<[number, number]> = [];
  for (const [lo, hi] of sorted) {
    const cLo = Math.max(0, lo);
    const cHi = Math.min(len, hi);
    if (cHi <= cLo) continue;
    const last = merged[merged.length - 1];
    if (last && cLo <= last[1] + 0.05) last[1] = Math.max(last[1], cHi);
    else merged.push([cLo, cHi]);
  }
  const out: Array<readonly [Vec2, Vec2]> = [];
  let cursor = 0;
  const lerpPt = (s: number): Vec2 => round({ x: a.x + ((b.x - a.x) * s) / len, y: a.y + ((b.y - a.y) * s) / len });
  for (const [lo, hi] of merged) {
    if (lo - cursor > 0.2) out.push([lerpPt(cursor), lerpPt(lo)]);
    cursor = hi;
  }
  if (len - cursor > 0.2) out.push([lerpPt(cursor), b]);
  return out;
}

export interface IsometricOptions {
  readonly labels?: readonly PipeLabel[];
  /** The units lengths and level heights print in (the model's); absent, imperial. */
  readonly units?: UnitSystem;
  /** Viewing azimuth quadrant (`"sw"` default, `"se"`, `"nw"`, `"ne"`). */
  readonly azimuth?: IsometricAzimuth;
  /** The floors to mark, with `showFloorDatums`. */
  readonly levels?: readonly RiserLevel[];
  /** Mark each floor in `levels` on every standing pipe that passes it, with the floor's name and elevation. */
  readonly showFloorDatums?: boolean;
  /** Optional target maximum paper width (mm); defaults to standard isometric width when omitted. */
  readonly maxWidthMm?: number;
}

export function layoutPipingIsometric(roots: readonly DiagramNode[], pipes: readonly DiagramPipe[], opts: IsometricOptions = {}): PipingLayout & { readonly scale: number } {
  const azimuth: IsometricAzimuth = opts.azimuth ?? "sw";
  const project = (p: { readonly x: number; readonly y: number; readonly z: number }): Vec2 => projectIsometric(p, azimuth);
  const isoDepth = (p: { readonly x: number; readonly y: number; readonly z: number }): number => isometricDepth(p, azimuth);

  const items: OneLineItem[] = [];
  const refs: Record<string, PipeRef> = {};
  const nodesOut: Array<{ id: string; kind: DiagramNode["kind"]; name: string; center: Vec2; depth: number }> = [];
  const all = diagramNodes({ roots });
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const grow = (pt3: { readonly x: number; readonly y: number; readonly z: number }) => {
    const p = project(pt3);
    minX = Math.min(minX, p.x);
    minY = Math.min(minY, p.y);
    maxX = Math.max(maxX, p.x);
    maxY = Math.max(maxY, p.y);
  };
  for (const p of pipes) {
    grow(p.a);
    grow(p.b);
  }
  for (const n of all) if (n.at) grow(n.at);
  if (!Number.isFinite(minX)) return { items, extent: { min: { x: 0, y: 0 }, max: { x: 0, y: 0 } }, nodes: [], pipes: {}, scale: SMALLEST };
  // The floors to mark, lowest first. Levels at one height share a mark, a name to a line.
  const floors: Array<{ readonly z: number; readonly names: string[] }> = [];
  for (const level of opts.showFloorDatums === true ? [...(opts.levels ?? [])].sort((a, b) => a.elevationMm - b.elevationMm) : []) {
    const last = floors[floors.length - 1];
    if (last && level.elevationMm - last.z <= FLOOR_TOUCH_MM) last.names.push(level.name.toUpperCase());
    else floors.push({ z: level.elevationMm, names: [level.name.toUpperCase()] });
  }
  const floorLabel = ({ z, names }: (typeof floors)[number]): OneLineTextLine[] => names.map((name, i) => ({ text: i === names.length - 1 ? `${name} (${elevationText(z, opts.units)})` : name, bold: true }));
  // As printed, and a little over so a name that fits stays on one line.
  const floorLabelWidth = (floor: (typeof floors)[number]): number => oneLineTextWidth(floorLabel(floor), FLOOR_LABEL_MAX_MM, ONE_LINE_TEXT_MM) + 0.5;
  const maxW = opts.maxWidthMm !== undefined && Number.isFinite(opts.maxWidthMm) && opts.maxWidthMm > 0 ? opts.maxWidthMm : MAX_W;
  // The floor names stand beside the outermost pipes: the pipes are drawn to leave them room.
  const floorRoom = Math.max(0, ...floors.map((floor) => floorLabelWidth(floor) + FLOOR_LABEL_GAP_MM + FLOOR_MARK_MM));
  const targetMaxW = Math.max(maxW / 3, maxW - 2 * floorRoom);
  const scale = SCALES.find((k) => (maxX - minX) * k <= targetMaxW && (maxY - minY) * k <= MAX_H) ?? SMALLEST;
  const P = (p: { readonly x: number; readonly y: number; readonly z: number }): Vec2 => {
    const q = project(p);
    return round({ x: (q.x - minX) * scale, y: (q.y - minY) * scale });
  };

  // Build projected 2D segments with camera depth for over/under crossing break gaps.
  const segs: Seg2D[] = [];
  const byId = new Map<string, DiagramPipe>();
  for (const p of pipes) {
    byId.set(p.elementId, p);
    const a = P(p.a);
    const b = P(p.b);
    const len = Math.hypot(b.x - a.x, b.y - a.y);
    const id = `pipe:${p.elementId}`;
    refs[id] = { elementId: p.elementId, elementIds: [p.elementId], name: "pipe" };
    segs.push({ pipe: p, a, b, da: isoDepth(p.a), db: isoDepth(p.b), len, id, gaps: [] });
  }

  // Compute over/under crossing break gaps: the farther pipe breaks cleanly behind a nearer pipe.
  const samePoint3 = (u: { x: number; y: number; z: number }, v: { x: number; y: number; z: number }) =>
    Math.abs(u.x - v.x) < 10 && Math.abs(u.y - v.y) < 10 && Math.abs(u.z - v.z) < 10;
  for (const [i, si] of segs.entries()) {
    if (si.len < CROSS_GAP_MM * 2.5) continue;
    for (let j = i + 1; j < segs.length; j++) {
      const sj = segs[j];
      if (sj === undefined) break;
      if (sj.len < CROSS_GAP_MM * 2.5) continue;
      // Skip segments that share a 3D junction endpoint (they meet at a fitting, not an over/under crossing).
      if (samePoint3(si.pipe.a, sj.pipe.a) || samePoint3(si.pipe.a, sj.pipe.b) || samePoint3(si.pipe.b, sj.pipe.a) || samePoint3(si.pipe.b, sj.pipe.b)) continue;
      const hit = interiorCross(si.a, si.b, sj.a, sj.b);
      if (!hit) continue;
      const depthI = si.da + (si.db - si.da) * hit.t;
      const depthJ = sj.da + (sj.db - sj.da) * hit.u;
      if (Math.abs(depthI - depthJ) < 15) continue;
      if (depthI < depthJ) {
        const s = hit.t * si.len;
        si.gaps.push([s - CROSS_GAP_MM, s + CROSS_GAP_MM]);
      } else {
        const s = hit.u * sj.len;
        sj.gaps.push([s - CROSS_GAP_MM, s + CROSS_GAP_MM]);
      }
    }
  }

  for (const s of segs) {
    const look = pipeLook(s.pipe.systemKind);
    for (const [pa, pb] of splitByGaps(s.a, s.b, s.len, s.gaps)) {
      items.push({ shape: "line", points: [pa, pb], weight: look.weight, nodeId: s.id, ...(look.pattern === "dashed" ? { dashed: true } : {}) });
    }
  }

  // Isometric fitting socket ticks & 45° gravity wye indicators at every 3D pipe junction (elbows, tees, wyes).
  const key3 = (p: { x: number; y: number; z: number }) => `${Math.round(p.x / 10)},${Math.round(p.y / 10)},${Math.round(p.z / 10)}`;
  const junctions = new Map<string, { at2: Vec2; legs: Array<{ dir: Vec2; len: number; drain: boolean; nodeId: string }> }>();
  const addLeg = (pt3: { x: number; y: number; z: number }, other2: Vec2, at2: Vec2, len: number, drain: boolean, nodeId: string) => {
    if (len < TICK_OFFSET_MM * 2.2) return;
    const k = key3(pt3);
    const dir = { x: (other2.x - at2.x) / len, y: (other2.y - at2.y) / len };
    let entry = junctions.get(k);
    if (!entry) {
      entry = { at2, legs: [] };
      junctions.set(k, entry);
    }
    entry.legs.push({ dir, len, drain, nodeId });
  };
  for (const s of segs) {
    const isDrain = drainSystemKinds().has(s.pipe.systemKind);
    addLeg(s.pipe.a, s.b, s.a, s.len, isDrain, s.id);
    addLeg(s.pipe.b, s.a, s.b, s.len, isDrain, s.id);
  }
  for (const j of junctions.values()) {
    if (j.legs.length < 2) continue;
    // Skip straight collinear couplings (two opposite legs along the same axis).
    const [first, second] = j.legs;
    if (first && second && j.legs.length === 2) {
      const dot = first.dir.x * second.dir.x + first.dir.y * second.dir.y;
      if (dot < -0.98) continue;
    }
    for (const leg of j.legs) {
      const c = { x: j.at2.x + leg.dir.x * TICK_OFFSET_MM, y: j.at2.y + leg.dir.y * TICK_OFFSET_MM };
      const nx = -leg.dir.y;
      const ny = leg.dir.x;
      items.push({
        shape: "line",
        points: [round({ x: c.x - nx * TICK_HALF_MM, y: c.y - ny * TICK_HALF_MM }), round({ x: c.x + nx * TICK_HALF_MM, y: c.y + ny * TICK_HALF_MM })],
        weight: "thin",
        nodeId: leg.nodeId,
      });
    }
    // At a 3-way gravity sanitary branch (wye), draw a crisp 45° diagonal sweep brace between the branch leg and main leg.
    if (j.legs.length >= 3 && j.legs.some((l) => l.drain)) {
      const branch = j.legs.find((li, i) => !j.legs.some((lj, k) => k !== i && li.dir.x * lj.dir.x + li.dir.y * lj.dir.y < -0.9));
      const main = j.legs.find((l) => l !== branch);
      if (branch && main) {
        const sweep = TICK_OFFSET_MM * 2.1;
        const pB = round({ x: j.at2.x + branch.dir.x * sweep, y: j.at2.y + branch.dir.y * sweep });
        const pM = round({ x: j.at2.x + main.dir.x * sweep, y: j.at2.y + main.dir.y * sweep });
        items.push({ shape: "line", points: [pB, pM], weight: "medium", nodeId: branch.nodeId });
      }
    }
  }

  // Non-overlapping label placement tracker (paper mm).
  const placedBoxes: LabelBox[] = [];
  const placeLabel = (base: Vec2, w: number, h: number): Vec2 => {
    const offsets: ReadonlyArray<readonly [number, number]> = [
      [0, 0],
      [0, h + 1.4],
      [0, -(h + 1.4)],
      [w * 0.75, h * 0.5],
      [-(w * 0.85), h * 0.5],
      [0, (h + 1.4) * 2],
      [0, -(h + 1.4) * 2],
      [w * 0.9, -(h + 1.4)],
      [-(w * 0.9), h + 1.4],
    ];
    for (const [ox, oy] of offsets) {
      const cand = { x: base.x + ox, y: base.y + oy };
      const box: LabelBox = { x0: cand.x - 0.6, y0: cand.y - h - 0.6, x1: cand.x + w + 0.6, y1: cand.y + 0.6 };
      if (!placedBoxes.some((b) => boxesOverlap(box, b))) {
        placedBoxes.push(box);
        return round(cand);
      }
    }
    const fallback = round({ x: base.x, y: base.y + (h + 1.4) * 2 });
    placedBoxes.push({ x0: fallback.x, y0: fallback.y - h, x1: fallback.x + w, y1: fallback.y });
    return fallback;
  };

  // Fixtures, inline devices (meters, RPZs, gas regulators, shutoff valves, cleanouts), and sources placed first so pipe callouts route cleanly around them.
  // Deduplicate shared physical fixtures & inline devices (`elementId`) across systems so each is labeled ONCE on the isometric.
  const seenIsoElements = new Set<string>();
  for (const n of all) {
    if (!n.at || n.role === "branch" || n.elementId === null) continue;
    const upperName = n.name.toUpperCase();
    if (upperName === "OPEN END" || upperName === "CAP") continue;
    if (n.role === "terminal" || n.role === "device") {
      if (seenIsoElements.has(n.elementId)) continue;
      seenIsoElements.add(n.elementId);
    }
    const c = P(n.at);
    const r = n.role === "device" ? 1.1 : 1.5;
    items.push({ shape: "polyline", points: [round({ x: c.x - r, y: c.y }), round({ x: c.x, y: c.y + r }), round({ x: c.x + r, y: c.y }), round({ x: c.x, y: c.y - r })], closed: true, weight: "medium", nodeId: n.id });

    // Label sources, fixtures, AND named inline devices (meters, RPZs, regulators, SOVs, cleanouts). Anonymous reducers (lines.length === 0) stay unlabeled.
    const lines: OneLineTextLine[] =
      n.role === "device"
        ? n.lines.length > 0
          ? [{ text: isoDeviceLabel(n), bold: true }]
          : []
        : [...n.lines.slice(0, 1)];
    if (lines.length > 0) {
      const w = n.role === "source" ? 36 : n.role === "device" ? Math.max(10, Math.min(24, (lines[0]?.text.length ?? 4) * 2.1 + 2)) : 14;
      const h = oneLineTextHeight(lines, w);
      const base = { x: c.x + r + 1.0, y: c.y + h / 2 };
      const at = placeLabel(base, w, h);
      if (Math.hypot(at.x - base.x, at.y - base.y) > 3.0) {
        items.push({ shape: "line", points: [round({ x: c.x + r, y: c.y }), round({ x: at.x - 0.5, y: at.y - h / 2 })], weight: "thin", nodeId: n.id });
      }
      items.push({ shape: "text", at, widthMm: w, lines, nodeId: n.id, role: n.role === "device" ? "device" : "equipment", mask: true });
    }
    nodesOut.push({ id: n.id, kind: n.kind, name: n.name, center: c, depth: 0 });
  }

  // Where each standing pipe passes a floor. An isometric has no one height for a floor across the sheet,
  // so the floor is marked on each pipe, at that pipe's own place. Marks with no room for a name are left out.
  for (const floor of floors) {
    const marks: Array<{ x0: number; x1: number; y: number }> = [];
    const passes = segs.flatMap(({ pipe: { a, b } }) => {
      const rise = Math.abs(b.z - a.z);
      const standing = rise > FLOOR_TOUCH_MM && rise >= Math.hypot(b.x - a.x, b.y - a.y);
      if (!standing || floor.z < Math.min(a.z, b.z) - FLOOR_TOUCH_MM || floor.z > Math.max(a.z, b.z) + FLOOR_TOUCH_MM) return [];
      const t = (floor.z - a.z) / (b.z - a.z);
      return [P({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: floor.z })];
    });
    // Pipes side by side at one height share a mark.
    for (const at of passes.sort((p, q) => p.x - q.x || p.y - q.y)) {
      const near = marks.find((m) => Math.abs(m.y - at.y) < 0.5 && at.x - FLOOR_MARK_MM <= m.x1);
      if (near) near.x1 = at.x + FLOOR_MARK_MM;
      else marks.push({ x0: at.x - FLOOR_MARK_MM, x1: at.x + FLOOR_MARK_MM, y: at.y });
    }
    const lines = floorLabel(floor);
    const w = floorLabelWidth(floor);
    const h = oneLineTextHeight(lines, w, ONE_LINE_TEXT_MM);
    /** Name a mark beside it, `up` off its height, on the first side with room; false when neither has. */
    const name = (mark: (typeof marks)[number], up: number): boolean => {
      for (const [end, x] of [[mark.x0, mark.x0 - FLOOR_LABEL_GAP_MM - w], [mark.x1, mark.x1 + FLOOR_LABEL_GAP_MM]] as const) {
        const box: LabelBox = { x0: x, x1: x + w, y0: mark.y + up - h / 2, y1: mark.y + up + h / 2 };
        if (placedBoxes.some((b) => boxesOverlap(box, b)) || segs.some((s) => segmentInBox(s.a, s.b, box))) continue;
        // The pipe sizes placed next stay off the mark too.
        placedBoxes.push(box, { x0: mark.x0, x1: mark.x1, y0: mark.y - 0.3, y1: mark.y + 0.3 });
        items.push({ shape: "line", points: [round({ x: mark.x0, y: mark.y }), round({ x: mark.x1, y: mark.y })], weight: "thin", dashed: true, nodeId: "floors" });
        if (up !== 0) items.push({ shape: "line", points: [round({ x: end, y: mark.y }), round({ x: end < x ? x : x + w, y: mark.y + up })], weight: "thin", nodeId: "floors" });
        items.push({ shape: "text", at: round({ x: box.x0, y: box.y1 }), widthMm: w, lines, nodeId: "floors", role: "note" });
        return true;
      }
      return false;
    };
    const named = marks.filter((mark) => name(mark, 0));
    // Two floors close together: the second is named a line up or down, on a leader.
    if (named.length === 0) [h, -h, 2 * h, -2 * h].some((up) => marks.some((mark) => name(mark, up)));
  }

  // Each piece of pipe between two stations: its labels at the middle of its longest drawn segment (each segment labelled once).
  const labelled = new Set<string>();
  for (const n of all) {
    const edge = n.feed;
    if (!edge?.elementIds) continue;
    const labels = opts.labels ?? defaultPipeLabels(n.service).filter((l) => l === "size" || l === "load");
    let best: { a: Vec2; b: Vec2; len: number; id: ElementId } | null = null;
    for (const id of edge.elementIds) {
      const p = byId.get(id);
      if (!p || labelled.has(id)) continue;
      const a = P(p.a);
      const b = P(p.b);
      const len = Math.hypot(b.x - a.x, b.y - a.y);
      if (!best || len > best.len) best = { a, b, len, id };
    }
    if (!best || best.len < MIN_LABEL_MM) continue;
    const lines: OneLineTextLine[] = [];
    for (const l of labels) {
      if (l === "size" && edge.label) lines.push({ text: edge.label });
      if (l === "load" && edge.load && n.role !== "terminal") lines.push({ text: edge.load });
      if (l === "slope" && edge.slope) lines.push({ text: edge.slope });
      if (l === "invert" && edge.invert) lines.push({ text: edge.invert });
      if (l === "length" && edge.lengthFt) lines.push({ text: edgeLengthText(edge, opts.units) });
    }
    if (lines.length === 0) continue;
    labelled.add(best.id);
    const mid = { x: (best.a.x + best.b.x) / 2, y: (best.a.y + best.b.y) / 2 };
    const w = 13;
    const h = oneLineTextHeight(lines, w);
    const at = placeLabel({ x: mid.x + 1.0, y: mid.y + h + 0.6 }, w, h);
    items.push({ shape: "text", at, widthMm: w, lines, nodeId: `pipe:${best.id}`, role: "device", mask: true });
  }

  const raw: PipingLayout & { readonly scale: number } = { items, extent: oneLineItemsExtent(items), nodes: nodesOut, pipes: refs, scale };
  if (opts.maxWidthMm !== undefined && Number.isFinite(opts.maxWidthMm) && opts.maxWidthMm > 0) {
    const fitted = fitRiserLayoutWidth(raw, opts.maxWidthMm);
    return { ...fitted, scale };
  }
  return raw;
}
