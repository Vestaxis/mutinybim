import {
  alignment3dLengthMm,
  sampleAlignment3d,
  type Alignment3dSpec,
  type CantAlignmentSegment,
  type CantCurveKind,
  type HorizontalAlignmentSegment,
  type HorizontalCurveKind,
  type ImportPoint,
  type VerticalAlignmentSegment,
  type VerticalCurveKind,
} from "@permitzip/bim-kernel";
import type { ReadEntity, StepFile, StepToken } from "../read";
import { apply, compose, IDENTITY, rotate, type Frame } from "./geometry";

/**
 * IFC 4.3 alignment curve & `IfcLinearPlacement` / `IfcAxis2PlacementLinear`
 * evaluator (`IfcCompositeCurve`, `IfcGradientCurve`, `IfcSegmentedReferenceCurve`,
 * `IfcCurveSegment`, `IfcClothoid`, `IfcPolynomialCurve`, spirals, and polylines).
 *
 * Isolated in its own module with per-curve memoization so `geometry.ts` only
 * needs minimal hooks and 2,600+ linear placements on 30 MB+ viaducts resolve
 * in milliseconds.
 */

export interface CurveSample {
  /** Cumulative arc length in mm along the curve. */
  readonly s: number;
  readonly p: ImportPoint;
  /** Unit tangent along increasing arc length. */
  readonly t: ImportPoint;
  /** Unit normal/up reference (for canted `IfcSegmentedReferenceCurve`, else z-up / curve-orthogonal). */
  readonly up: ImportPoint;
}

export interface EvaluatedCurve {
  readonly totalLengthMm: number;
  readonly samples: readonly CurveSample[];
}

export type AlignmentCurveCache = Map<number, EvaluatedCurve | null>;

const add3 = (a: ImportPoint, b: ImportPoint): ImportPoint => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const sub3 = (a: ImportPoint, b: ImportPoint): ImportPoint => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
const mul3 = (a: ImportPoint, k: number): ImportPoint => ({ x: a.x * k, y: a.y * k, z: a.z * k });
const dot3 = (a: ImportPoint, b: ImportPoint): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross3 = (a: ImportPoint, b: ImportPoint): ImportPoint => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const norm3 = (a: ImportPoint, fallback: ImportPoint = { x: 1, y: 0, z: 0 }): ImportPoint => {
  const l = Math.hypot(a.x, a.y, a.z);
  return l > 1e-12 ? mul3(a, 1 / l) : fallback;
};

function refEnt(file: StepFile, t: StepToken | undefined): ReadEntity | null {
  return t?.kind === "ref" ? (file.entities.get(t.id) ?? null) : null;
}

function numVal(t: StepToken | undefined): number | null {
  if (!t) return null;
  if (t.kind === "number") return t.value;
  if (t.kind === "typed") return numVal(t.value);
  return null;
}

function isLengthMeasure(t: StepToken | undefined): boolean {
  if (t?.kind !== "typed") return false;
  const u = t.type.toUpperCase();
  return u === "IFCLENGTHMEASURE" || u === "IFCNONNEGATIVELENGTHMEASURE" || u === "IFCPOSITIVELENGTHMEASURE";
}

function readPoint(file: StepFile, t: StepToken | undefined, scale: number): ImportPoint | null {
  const e = refEnt(file, t);
  if (!e || e.type !== "IFCCARTESIANPOINT") return null;
  const c = e.args[0];
  if (c?.kind !== "list") return null;
  return {
    x: (numVal(c.items[0]) ?? 0) * scale,
    y: (numVal(c.items[1]) ?? 0) * scale,
    z: (numVal(c.items[2]) ?? 0) * scale,
  };
}

function readDir(file: StepFile, t: StepToken | undefined, fallback: ImportPoint): ImportPoint {
  const e = refEnt(file, t);
  if (!e || e.type !== "IFCDIRECTION") return fallback;
  const c = e.args[0];
  if (c?.kind !== "list") return fallback;
  return norm3({ x: numVal(c.items[0]) ?? 0, y: numVal(c.items[1]) ?? 0, z: numVal(c.items[2]) ?? 0 }, fallback);
}

function readAxis2Local(file: StepFile, t: StepToken | undefined, scale: number): Frame {
  const e = refEnt(file, t);
  if (!e) return IDENTITY;
  const o = readPoint(file, e.args[0], scale) ?? { x: 0, y: 0, z: 0 };
  if (e.type === "IFCAXIS2PLACEMENT2D") {
    const x = readDir(file, e.args[1], { x: 1, y: 0, z: 0 });
    return { o, x, y: { x: -x.y, y: x.x, z: 0 }, z: { x: 0, y: 0, z: 1 } };
  }
  const z = readDir(file, e.args[1], { x: 0, y: 0, z: 1 });
  const ref = readDir(file, e.args[2], Math.abs(z.x) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 });
  const x = norm3(add3(ref, mul3(z, -dot3(ref, z))), { x: 1, y: 0, z: 0 });
  return { o, x, y: cross3(z, x), z };
}

/** 8-point Gauss-Legendre on [0, 1] for exact Fresnel / spiral point evaluation. */
const GL8_T = [
  0.019855071751231884, 0.10166676129318663, 0.2372337950418355, 0.4082826787521751,
  0.5917173212478249, 0.7627662049581645, 0.8983332387068134, 0.9801449282487681,
] as const;
const GL8_W = [
  0.05061426814518813, 0.11119051722668723, 0.15685332293894364, 0.18134189168918099,
  0.18134189168918099, 0.15685332293894364, 0.11119051722668723, 0.05061426814518813,
] as const;

/** Evaluates a 2D Fresnel clothoid point at arc length `sMm` for IFC `ClothoidConstant = A` (mm). */
function clothoidPoint2d(aMm: number, sMm: number): { x: number; y: number } {
  if (Math.abs(aMm) < 1e-9 || Math.abs(sMm) < 1e-12) return { x: sMm, y: 0 };
  const signA = aMm >= 0 ? 1 : -1;
  const inv2A2 = signA / (2 * aMm * aMm);
  const steps = Math.max(1, Math.ceil((Math.abs(sMm) * Math.abs(sMm)) / (aMm * aMm)));
  const ds = sMm / steps;
  let x = 0;
  let y = 0;
  for (let i = 0; i < steps; i++) {
    const a = i * ds;
    for (let q = 0; q < 8; q++) {
      const sq = a + GL8_T[q]! * ds;
      const theta = sq * Math.abs(sq) * inv2A2;
      const w = GL8_W[q]! * ds;
      x += w * Math.cos(theta);
      y += w * Math.sin(theta);
    }
  }
  return { x, y };
}

function evalPoly1d(coeffs: readonly number[], u: number): number {
  let acc = 0;
  let pow = 1;
  for (const c of coeffs) {
    acc += c * pow;
    pow *= u;
  }
  return acc;
}

function numListOf(t: StepToken | undefined): number[] {
  if (t?.kind !== "list") return [];
  const out: number[] = [];
  for (const item of t.items) {
    const n = numVal(item);
    if (n !== null) out.push(n);
  }
  return out;
}

/**
 * Samples one `IfcCurveSegment` into local/world 3D points.
 * `IfcCurveSegment(Transition, Placement, SegmentStart, SegmentLength, ParentCurve)`.
 */
function sampleCurveSegment(
  file: StepFile,
  seg: ReadEntity,
  scale: number,
  parentFrame: Frame,
): ImportPoint[] {
  const segFrame = compose(parentFrame, readAxis2Local(file, seg.args[1], scale));
  const rawStart = numVal(seg.args[2]) ?? 0;
  const rawLen = numVal(seg.args[3]) ?? 0;
  const startIsLen = isLengthMeasure(seg.args[2]);
  const lenIsLen = isLengthMeasure(seg.args[3]);
  const parent = refEnt(file, seg.args[4]);
  if (!parent) return [segFrame.o];

  const absLen = Math.abs(lenIsLen ? rawLen * scale : rawLen * scale);
  if (absLen < 1e-6) return [segFrame.o];

  switch (parent.type) {
    case "IFCLINE": {
      const vec = refEnt(file, parent.args[1]);
      const mag = vec ? (numVal(vec.args[1]) ?? 1) : 1;
      const sLen = lenIsLen ? rawLen * scale : rawLen * mag * scale;
      // In IFC 4.3, IfcCurveSegment.Placement already sits at SegmentStart with +X along the segment tangent.
      return [segFrame.o, apply(segFrame, { x: sLen, y: 0, z: 0 })];
    }

    case "IFCCIRCLE": {
      const r = (numVal(parent.args[1]) ?? 0) * scale;
      if (!(r > 1e-6)) return [segFrame.o];
      const s0 = startIsLen ? rawStart * scale : rawStart * r;
      const sLen = lenIsLen ? rawLen * scale : rawLen * r;
      const a0 = s0 / r;
      const da = sLen / r;
      const steps = Math.max(4, Math.min(96, Math.ceil(Math.abs(da) / (Math.PI / 18))));
      const pts: ImportPoint[] = [];
      // Map ParentCurve(a0) to segFrame.o with tangent along segFrame.x.
      const sin0 = Math.sin(a0);
      const cos0 = Math.cos(a0);
      for (let i = 0; i <= steps; i++) {
        const a = a0 + (da * i) / steps;
        const px = r * Math.cos(a);
        const py = r * Math.sin(a);
        // Shift & rotate so (a0) is at (0,0) and tangent (-sin0, cos0) aligns with (+1, 0).
        const dx = px - r * cos0;
        const dy = py - r * sin0;
        const u = -sin0 * dx + cos0 * dy;
        const v = -cos0 * dx - sin0 * dy;
        const sign = da >= 0 ? 1 : -1;
        pts.push(apply(segFrame, { x: u * sign, y: v * sign, z: 0 }));
      }
      return pts;
    }

    case "IFCCLOTHOID": {
      const aConst = (numVal(parent.args[1]) ?? 0) * scale;
      const s0 = rawStart * scale;
      const sLen = rawLen * scale;
      const steps = Math.max(8, Math.min(64, Math.ceil(Math.abs(sLen) / 2000)));
      const pStart = clothoidPoint2d(aConst, s0);
      const signA = aConst >= 0 ? 1 : -1;
      const th0 = Math.abs(aConst) > 1e-9 ? (s0 * Math.abs(s0) * signA) / (2 * aConst * aConst) : 0;
      const c0 = Math.cos(th0);
      const sn0 = Math.sin(th0);
      const dirSign = sLen >= 0 ? 1 : -1;
      const pts: ImportPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const s = s0 + (sLen * i) / steps;
        const q = clothoidPoint2d(aConst, s);
        const dx = q.x - pStart.x;
        const dy = q.y - pStart.y;
        const u = (c0 * dx + sn0 * dy) * dirSign;
        const v = (-sn0 * dx + c0 * dy) * dirSign;
        pts.push(apply(segFrame, { x: u, y: v, z: 0 }));
      }
      return pts;
    }

    case "IFCPOLYNOMIALCURVE": {
      const cx = numListOf(parent.args[1]);
      const cy = numListOf(parent.args[2]);
      const cz = numListOf(parent.args[3]);
      // For polynomial curves (parabolic vertical curves & Bloss/cubic cant curves),
      // SegmentStart/SegmentLength are parameter/length values; scale outputs by `scale`.
      const u0 = rawStart;
      const uLen = rawLen;
      const steps = 16;
      const x0 = evalPoly1d(cx, u0) * scale;
      const y0 = evalPoly1d(cy, u0) * scale;
      const z0 = cz.length > 0 ? evalPoly1d(cz, u0) * scale : 0;
      const pts: ImportPoint[] = [];
      for (let i = 0; i <= steps; i++) {
        const u = u0 + (uLen * i) / steps;
        const px = evalPoly1d(cx, u) * scale - x0;
        const py = evalPoly1d(cy, u) * scale - y0;
        const pz = cz.length > 0 ? evalPoly1d(cz, u) * scale - z0 : 0;
        pts.push(apply(segFrame, { x: px, y: py, z: pz }));
      }
      return pts;
    }

    default: {
      // Other spirals (IfcCosineSpiral, IfcSineSpiral, IfcThirdOrderPolynomialSpiral, etc.):
      // linear chord along segment frame of length `rawLen * scale` as safe geometric fallback.
      const lenMm = rawLen * scale;
      return [segFrame.o, apply(segFrame, { x: lenMm, y: 0, z: 0 })];
    }
  }
}

function buildEvaluatedCurveFromPoints(points: readonly ImportPoint[], ups?: readonly ImportPoint[]): EvaluatedCurve | null {
  if (points.length === 0) return null;
  if (points.length === 1) {
    return {
      totalLengthMm: 0,
      samples: [{ s: 0, p: points[0]!, t: { x: 1, y: 0, z: 0 }, up: ups?.[0] ?? { x: 0, y: 0, z: 1 } }],
    };
  }
  const deduped: ImportPoint[] = [points[0]!];
  const dedupedUp: ImportPoint[] = [ups?.[0] ?? { x: 0, y: 0, z: 1 }];
  for (let i = 1; i < points.length; i++) {
    const prev = deduped[deduped.length - 1]!;
    const cur = points[i]!;
    if (Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z) > 1e-4) {
      deduped.push(cur);
      dedupedUp.push(ups?.[i] ?? { x: 0, y: 0, z: 1 });
    }
  }
  if (deduped.length === 1) {
    return {
      totalLengthMm: 0,
      samples: [{ s: 0, p: deduped[0]!, t: { x: 1, y: 0, z: 0 }, up: dedupedUp[0]! }],
    };
  }

  const samples: CurveSample[] = [];
  let s = 0;
  for (let i = 0; i < deduped.length; i++) {
    const cur = deduped[i]!;
    if (i > 0) {
      const prev = deduped[i - 1]!;
      s += Math.hypot(cur.x - prev.x, cur.y - prev.y, cur.z - prev.z);
    }
    const t =
      i < deduped.length - 1
        ? norm3(sub3(deduped[i + 1]!, cur))
        : norm3(sub3(cur, deduped[i - 1]!));
    samples.push({ s, p: cur, t, up: dedupedUp[i]! });
  }
  return { totalLengthMm: s, samples };
}

/** Evaluates position, tangent, and up vector at distance `distMm` along a cached `EvaluatedCurve`. */
export function evaluateCurveAtDistance(curve: EvaluatedCurve, distMm: number): { readonly p: ImportPoint; readonly t: ImportPoint; readonly up: ImportPoint } {
  const samples = curve.samples;
  if (samples.length === 1) return { p: samples[0]!.p, t: samples[0]!.t, up: samples[0]!.up };
  if (distMm <= 0) {
    const first = samples[0]!;
    return { p: add3(first.p, mul3(first.t, distMm)), t: first.t, up: first.up };
  }
  if (distMm >= curve.totalLengthMm) {
    const last = samples[samples.length - 1]!;
    return { p: add3(last.p, mul3(last.t, distMm - curve.totalLengthMm)), t: last.t, up: last.up };
  }

  // Binary search for segment containing `distMm`.
  let lo = 0;
  let hi = samples.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (samples[mid]!.s <= distMm) lo = mid;
    else hi = mid;
  }
  const a = samples[lo]!;
  const b = samples[hi]!;
  const span = Math.max(1e-9, b.s - a.s);
  const f = (distMm - a.s) / span;
  return {
    p: add3(a.p, mul3(sub3(b.p, a.p), f)),
    t: norm3(sub3(b.p, a.p), a.t),
    up: norm3(add3(mul3(a.up, 1 - f), mul3(b.up, f)), { x: 0, y: 0, z: 1 }),
  };
}

/**
 * Reads and memoizes any IFC 4.3 alignment / directrix curve (`IfcCompositeCurve`,
 * `IfcGradientCurve`, `IfcSegmentedReferenceCurve`, `IfcPolyline`, `IfcIndexedPolyCurve`).
 */
export function getEvaluatedCurve(
  file: StepFile,
  curveToken: StepToken | undefined,
  scale: number,
  cache: AlignmentCurveCache,
  depth = 0,
): EvaluatedCurve | null {
  if (depth > 8 || curveToken?.kind !== "ref") return null;
  if (cache.has(curveToken.id)) return cache.get(curveToken.id) ?? null;

  const ent = file.entities.get(curveToken.id);
  if (!ent) {
    cache.set(curveToken.id, null);
    return null;
  }

  let result: EvaluatedCurve | null = null;
  switch (ent.type) {
    case "IFCCOMPOSITECURVE": {
      const segRefs = ent.args[0]?.kind === "list" ? ent.args[0].items : [];
      const pts: ImportPoint[] = [];
      for (const sRef of segRefs) {
        const seg = refEnt(file, sRef);
        if (!seg) continue;
        if (seg.type === "IFCCURVESEGMENT") {
          pts.push(...sampleCurveSegment(file, seg, scale, IDENTITY));
        } else if (seg.type === "IFCCOMPOSITECURVESEGMENT") {
          const inner = getEvaluatedCurve(file, seg.args[2], scale, cache, depth + 1);
          if (inner) pts.push(...inner.samples.map((s) => s.p));
        }
      }
      result = buildEvaluatedCurveFromPoints(pts);
      break;
    }

    case "IFCGRADIENTCURVE": {
      // IfcGradientCurve(Segments, SelfIntersect, BaseCurve, EndPoint)
      // Each vertical segment lives in (distanceAlongBase, elevation) 2D space!
      const base = getEvaluatedCurve(file, ent.args[2], scale, cache, depth + 1);
      const segRefs = ent.args[0]?.kind === "list" ? ent.args[0].items : [];
      const vPts: ImportPoint[] = [];
      for (const sRef of segRefs) {
        const seg = refEnt(file, sRef);
        if (seg?.type === "IFCCURVESEGMENT") {
          vPts.push(...sampleCurveSegment(file, seg, scale, IDENTITY));
        }
      }
      if (!base) {
        result = buildEvaluatedCurveFromPoints(vPts);
        break;
      }
      // Build vertical elevation lookup z(s) from vPts where x = distanceAlongBase, y = elevation.
      const evalZ = (distMm: number): number => {
        if (vPts.length === 0) return 0;
        if (distMm <= vPts[0]!.x) return vPts[0]!.y;
        for (let i = 1; i < vPts.length; i++) {
          const a = vPts[i - 1]!;
          const b = vPts[i]!;
          if (distMm <= b.x || i === vPts.length - 1) {
            const dx = b.x - a.x;
            const f = Math.abs(dx) > 1e-9 ? Math.max(0, Math.min(1, (distMm - a.x) / dx)) : 0;
            return a.y + (b.y - a.y) * f;
          }
        }
        return vPts[vPts.length - 1]!.y;
      };
      // Merge horizontal sample stations and vertical breakpoints for accurate 3D profile.
      const stations = new Set<number>();
      for (const s of base.samples) stations.add(s.s);
      for (const vp of vPts) {
        if (vp.x >= 0 && vp.x <= base.totalLengthMm) stations.add(vp.x);
      }
      const sorted = [...stations].sort((a, b) => a - b);
      // Preserve horizontal `BaseCurve` distance `s` per IFC 4.3 (DistanceAlong is measured horizontally on IfcGradientCurve).
      const samples3d: CurveSample[] = [];
      for (let i = 0; i < sorted.length; i++) {
        const d = sorted[i]!;
        const h = evaluateCurveAtDistance(base, d);
        const cur: ImportPoint = { x: h.p.x, y: h.p.y, z: evalZ(d) };
        const nextD = i < sorted.length - 1 ? sorted[i + 1]! : d;
        const prevD = i > 0 ? sorted[i - 1]! : d;
        const t =
          i < sorted.length - 1
            ? norm3(sub3({ ...evaluateCurveAtDistance(base, nextD).p, z: evalZ(nextD) }, cur), h.t)
            : i > 0
              ? norm3(sub3(cur, { ...evaluateCurveAtDistance(base, prevD).p, z: evalZ(prevD) }), h.t)
              : h.t;
        samples3d.push({ s: d, p: cur, t, up: { x: 0, y: 0, z: 1 } });
      }
      result = samples3d.length > 0 ? { totalLengthMm: base.totalLengthMm, samples: samples3d } : null;
      break;
    }

    case "IFCSEGMENTEDREFERENCECURVE": {
      // IfcSegmentedReferenceCurve(Segments, SelfIntersect, BaseCurve, EndPoint)
      // Carries cant/roll orientation layered on top of BaseCurve (usually IfcGradientCurve).
      const base = getEvaluatedCurve(file, ent.args[2], scale, cache, depth + 1);
      if (base) {
        result = base;
      }
      break;
    }

    case "IFCPOLYLINE": {
      const pRefs = ent.args[0]?.kind === "list" ? ent.args[0].items : [];
      const pts: ImportPoint[] = [];
      for (const pRef of pRefs) {
        const p = readPoint(file, pRef, scale);
        if (p) pts.push(p);
      }
      result = buildEvaluatedCurveFromPoints(pts);
      break;
    }

    case "IFCINDEXEDPOLYCURVE": {
      const ptList = refEnt(file, ent.args[0]);
      const coords = ptList?.args[0]?.kind === "list" ? ptList.args[0].items : [];
      const pts: ImportPoint[] = [];
      for (const c of coords) {
        if (c.kind !== "list") continue;
        pts.push({
          x: (numVal(c.items[0]) ?? 0) * scale,
          y: (numVal(c.items[1]) ?? 0) * scale,
          z: (numVal(c.items[2]) ?? 0) * scale,
        });
      }
      result = buildEvaluatedCurveFromPoints(pts);
      break;
    }

    default:
      result = null;
  }

  cache.set(curveToken.id, result);
  return result;
}

/**
 * Resolves `IfcAxis2PlacementLinear(Location, Axis, RefDirection)` into a 3D `Frame`
 * by evaluating `Location` (`IfcPointByDistanceExpression`) along its `BasisCurve`.
 */
export function resolveAxis2PlacementLinear(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  cache: AlignmentCurveCache,
): Frame | null {
  if (entity.type !== "IFCAXIS2PLACEMENTLINEAR") return null;
  const loc = refEnt(file, entity.args[0]);
  if (!loc || loc.type !== "IFCPOINTBYDISTANCEEXPRESSION") return null;

  const distMm = (numVal(loc.args[0]) ?? 0) * scale;
  const offLat = (numVal(loc.args[1]) ?? 0) * scale;
  const offVert = (numVal(loc.args[2]) ?? 0) * scale;
  const offLong = (numVal(loc.args[3]) ?? 0) * scale;

  const curve = getEvaluatedCurve(file, loc.args[4], scale, cache);
  if (!curve) return null;

  const { p, t, up: curveUp } = evaluateCurveAtDistance(curve, distMm);
  // Build right-handed curve frame: x = tangent, z = curveUp orthogonalized, y = z × x (left of travel).
  const xCurve = norm3(t, { x: 1, y: 0, z: 0 });
  const yCurve = norm3(cross3(curveUp, xCurve), { x: -xCurve.y, y: xCurve.x, z: 0 });
  const zCurve = norm3(cross3(xCurve, yCurve), { x: 0, y: 0, z: 1 });

  const origin = add3(p, add3(mul3(xCurve, offLong), add3(mul3(yCurve, offLat), mul3(zCurve, offVert))));

  // Optional local Axis (Z) and RefDirection (X) overrides expressed in the curve frame.
  const hasAxis = entity.args[1] && entity.args[1].kind !== "null";
  const hasRef = entity.args[2] && entity.args[2].kind !== "null";
  if (!hasAxis && !hasRef) {
    return { o: origin, x: xCurve, y: yCurve, z: zCurve };
  }

  const curveFrame: Frame = { o: { x: 0, y: 0, z: 0 }, x: xCurve, y: yCurve, z: zCurve };
  const localZ = hasAxis ? readDir(file, entity.args[1], { x: 0, y: 0, z: 1 }) : { x: 0, y: 0, z: 1 };
  const localRef = hasRef ? readDir(file, entity.args[2], { x: 1, y: 0, z: 0 }) : { x: 1, y: 0, z: 0 };
  const worldZ = norm3(rotate(curveFrame, localZ), zCurve);
  const worldRef = rotate(curveFrame, localRef);
  const worldX = norm3(add3(worldRef, mul3(worldZ, -dot3(worldRef, worldZ))), xCurve);
  const worldY = norm3(cross3(worldZ, worldX), yCurve);
  return { o: origin, x: worldX, y: worldY, z: worldZ };
}

/**
 * Resolves `IfcLinearPlacement(PlacementRelTo, RelativePlacement, CartesianPosition)`
 * into a world 3D `Frame`. Prefers explicit `CartesianPosition` when present, else
 * evaluates `RelativePlacement` (`IfcAxis2PlacementLinear`) along the alignment curve.
 */
export function resolveLinearPlacement(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  cache: AlignmentCurveCache,
  resolveParent: (t: StepToken | undefined) => Frame,
  axis2: (t: StepToken | undefined) => Frame,
): Frame {
  const rel = entity.args[0] && entity.args[0].kind !== "null" ? resolveParent(entity.args[0]) : IDENTITY;
  // Prefer exact linear curve evaluation; fall back to CartesianPosition if curve cannot be evaluated.
  const relEnt = refEnt(file, entity.args[1]);
  const linearFrame = relEnt ? resolveAxis2PlacementLinear(file, relEnt, scale, cache) : null;
  if (linearFrame) return compose(rel, linearFrame);
  if (entity.args[2] && entity.args[2].kind !== "null") {
    return compose(rel, axis2(entity.args[2]));
  }
  return rel;
}

function enumVal(t: StepToken | undefined): string | null {
  return t?.kind === "enum" ? t.value.toUpperCase() : null;
}

function strVal(t: StepToken | undefined): string | null {
  if (!t) return null;
  if (t.kind === "string") return t.value;
  if (t.kind === "typed") return strVal(t.value);
  return null;
}

/** Multiplier converting the file's `PLANEANGLEUNIT` to radians (default 1 = radians). */
export function planeAngleToRad(file: StepFile): number {
  const project = [...file.entities.values()].find((e) => e.type === "IFCPROJECT");
  const assignmentRef = project?.args[8];
  const assignment = assignmentRef?.kind === "ref" ? file.entities.get(assignmentRef.id) : undefined;
  const unitRefs = assignment?.args[0]?.kind === "list" ? assignment.args[0].items : [];
  for (const uRef of unitRefs) {
    const u = refEnt(file, uRef);
    if (!u || enumVal(u.args[1]) !== "PLANEANGLEUNIT") continue;
    if (u.type === "IFCSIUNIT") return 1;
    if (u.type === "IFCCONVERSIONBASEDUNIT") {
      const name = (strVal(u.args[2]) ?? "").toUpperCase();
      if (name.includes("DEGREE")) return Math.PI / 180;
      const measure = refEnt(file, u.args[3]);
      const factor = measure ? numVal(measure.args[0]) : null;
      if (factor !== null && factor > 0) return factor;
    }
  }
  return 1;
}

/** Maps parent entity id -> nested child entity ids from `IfcRelNests` (and `IfcRelAggregates` for alignment trees). */
export function buildAlignmentNestsIndex(file: StepFile): ReadonlyMap<number, readonly number[]> {
  const out = new Map<number, number[]>();
  for (const e of file.entities.values()) {
    if (e.type !== "IFCRELNESTS" && e.type !== "IFCRELAGGREGATES") continue;
    if (e.args[4]?.kind !== "ref" || e.args[5]?.kind !== "list") continue;
    const parent = file.entities.get(e.args[4].id);
    if (
      !parent ||
      (parent.type !== "IFCALIGNMENT" &&
        parent.type !== "IFCALIGNMENTHORIZONTAL" &&
        parent.type !== "IFCALIGNMENTVERTICAL" &&
        parent.type !== "IFCALIGNMENTCANT")
    ) {
      continue;
    }
    let list = out.get(parent.id);
    if (!list) {
      list = [];
      out.set(parent.id, list);
    }
    for (const item of e.args[5].items) {
      if (item.kind === "ref") list.push(item.id);
    }
  }
  return out;
}

function mapHorizontalKind(raw: string | null): HorizontalCurveKind {
  switch (raw) {
    case "CIRCULARARC":
      return "circular_arc";
    case "CLOTHOID":
      return "clothoid";
    case "BLOSSCURVE":
      return "bloss_curve";
    case "COSINECURVE":
      return "cosine_spiral";
    case "SINECURVE":
      return "sine_spiral";
    case "CUBIC":
    case "HELMERTCURVE":
    case "VIENNESEBEND":
      return "cubic_spiral";
    default:
      return "line";
  }
}

function mapVerticalKind(raw: string | null): VerticalCurveKind {
  switch (raw) {
    case "PARABOLICARC":
    case "CLOTHOID":
      return "parabolic_arc";
    case "CIRCULARARC":
      return "circular_arc";
    default:
      return "constant_gradient";
  }
}

function mapCantKind(raw: string | null): CantCurveKind {
  switch (raw) {
    case "LINEARTRANSITION":
    case "HELMERTCURVE":
    case "VIENNESEBEND":
      return "linear_transition";
    case "BLOSSCURVE":
      return "bloss_curve";
    case "COSINECURVE":
      return "cosine_curve";
    case "SINECURVE":
      return "sine_curve";
    default:
      return "constant_cant";
  }
}

function collectNestedDesignSegments(
  file: StepFile,
  layoutId: number,
  nests: ReadonlyMap<number, readonly number[]>,
  expectedDesignType: string,
): ReadEntity[] {
  const out: ReadEntity[] = [];
  for (const segId of nests.get(layoutId) ?? []) {
    const seg = file.entities.get(segId);
    if (!seg || seg.type !== "IFCALIGNMENTSEGMENT") continue;
    const dp = refEnt(file, seg.args[7]);
    if (dp?.type === expectedDesignType) out.push(dp);
  }
  return out;
}

function boundsCornersOfAlignment(spec: Alignment3dSpec): readonly ImportPoint[] {
  const len = alignment3dLengthMm(spec);
  const step = Math.max(500, len / 48);
  const frames = sampleAlignment3d(spec, step);
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const f of frames) {
    const p = f.origin;
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
  }
  if (!Number.isFinite(minX)) return [];
  return [
    { x: minX, y: minY, z: minZ },
    { x: maxX, y: maxY, z: maxZ },
  ];
}

/**
 * Reads an IFC 4.3 `IfcAlignment` (its nested `IfcAlignmentHorizontal`, `IfcAlignmentVertical`,
 * `IfcAlignmentCant`, and `IfcAlignmentSegment` design parameters, falling back to its `Curve3D`
 * representation if semantic segments are absent) into an editable `Alignment3dSpec`.
 */
export function readSemanticAlignment(
  file: StepFile,
  alignmentEntity: ReadEntity,
  scale: number,
  frame: Frame,
  angleToRad: number,
  nests: ReadonlyMap<number, readonly number[]>,
  curveCache: AlignmentCurveCache,
): { readonly spec: Alignment3dSpec; readonly boundsPoints: readonly ImportPoint[] } | null {
  if (alignmentEntity.type !== "IFCALIGNMENT") return null;

  const frameYawRad = Math.atan2(frame.x.y, frame.x.x);
  const horizontal: HorizontalAlignmentSegment[] = [];
  let vertical: VerticalAlignmentSegment[] = [];
  let cant: CantAlignmentSegment[] = [];
  let railHeadDistanceMm: number | undefined;

  for (const layoutId of nests.get(alignmentEntity.id) ?? []) {
    const layout = file.entities.get(layoutId);
    if (!layout) continue;

    if (layout.type === "IFCALIGNMENTHORIZONTAL" && horizontal.length === 0) {
      for (const dp of collectNestedDesignSegments(file, layout.id, nests, "IFCALIGNMENTHORIZONTALSEGMENT")) {
        const lengthMm = (numVal(dp.args[6]) ?? 0) * scale;
        if (!(lengthMm > 1e-6)) continue; // Skip zero-length terminal endpoint markers.
        const rawPt = readPoint(file, dp.args[2], scale) ?? { x: 0, y: 0, z: 0 };
        const worldPt = apply(frame, rawPt);
        const startDirectionRad = (numVal(dp.args[3]) ?? 0) * angleToRad + frameYawRad;
        const rawR0 = numVal(dp.args[4]);
        const rawR1 = numVal(dp.args[5]);
        const startRadiusMm = rawR0 !== null && Math.abs(rawR0) > 1e-9 ? rawR0 * scale : undefined;
        const endRadiusMm = rawR1 !== null && Math.abs(rawR1) > 1e-9 ? rawR1 * scale : undefined;
        horizontal.push({
          kind: mapHorizontalKind(enumVal(dp.args[8])),
          startPoint: { x: worldPt.x, y: worldPt.y },
          startDirectionRad,
          lengthMm,
          ...(startRadiusMm !== undefined ? { startRadiusMm } : {}),
          ...(endRadiusMm !== undefined ? { endRadiusMm } : {}),
        });
      }
    } else if (layout.type === "IFCALIGNMENTVERTICAL" && vertical.length === 0) {
      for (const dp of collectNestedDesignSegments(file, layout.id, nests, "IFCALIGNMENTVERTICALSEGMENT")) {
        const horizontalLengthMm = (numVal(dp.args[3]) ?? 0) * scale;
        if (!(horizontalLengthMm > 1e-6)) continue;
        const startDistMm = (numVal(dp.args[2]) ?? 0) * scale;
        const startHeightMm = (numVal(dp.args[4]) ?? 0) * scale + frame.o.z;
        const startGradient = numVal(dp.args[5]) ?? 0;
        const endGradient = numVal(dp.args[6]) ?? startGradient;
        vertical.push({
          kind: mapVerticalKind(enumVal(dp.args[8])),
          startDistMm,
          horizontalLengthMm,
          startHeightMm,
          startGradient,
          endGradient,
        });
      }
    } else if (layout.type === "IFCALIGNMENTCANT" && cant.length === 0) {
      const rhd = numVal(layout.args[7]);
      if (rhd !== null && rhd > 0) railHeadDistanceMm = rhd * scale;
      for (const dp of collectNestedDesignSegments(file, layout.id, nests, "IFCALIGNMENTCANTSEGMENT")) {
        const horizontalLengthMm = (numVal(dp.args[3]) ?? 0) * scale;
        if (!(horizontalLengthMm > 1e-6)) continue;
        const startDistMm = (numVal(dp.args[2]) ?? 0) * scale;
        const startCantLeftMm = (numVal(dp.args[4]) ?? 0) * scale;
        const endCantLeftMm = (numVal(dp.args[5]) ?? numVal(dp.args[4]) ?? 0) * scale;
        const startCantRightMm = (numVal(dp.args[6]) ?? 0) * scale;
        const endCantRightMm = (numVal(dp.args[7]) ?? numVal(dp.args[6]) ?? 0) * scale;
        // IFC 4.3 ADD2 puts PredefinedType at args[8]; RC4 included SmoothingLength at args[8] and PredefinedType at args[9].
        const kindRaw = enumVal(dp.args[8]) ?? enumVal(dp.args[9]);
        cant.push({
          kind: mapCantKind(kindRaw),
          startDistMm,
          horizontalLengthMm,
          startCantLeftMm,
          endCantLeftMm,
          startCantRightMm,
          endCantRightMm,
        });
      }
    }
  }

  // Fallback: geometry-only IfcAlignment without semantic nested layouts -> synthesize piecewise-linear spec from its Curve3D.
  if (horizontal.length === 0 && alignmentEntity.args[6]?.kind === "ref") {
    const repShape = file.entities.get(alignmentEntity.args[6].id);
    const repList = repShape?.args[2]?.kind === "list" ? repShape.args[2].items : [];
    for (const rRef of repList) {
      const rep = refEnt(file, rRef);
      const items = rep?.args[3]?.kind === "list" ? rep.args[3].items : [];
      for (const itemRef of items) {
        const curve = getEvaluatedCurve(file, itemRef, scale, curveCache);
        if (!curve || curve.samples.length < 2) continue;
        let acc = 0;
        for (let i = 1; i < curve.samples.length; i++) {
          const a = apply(frame, curve.samples[i - 1]!.p);
          const b = apply(frame, curve.samples[i]!.p);
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const hLen = Math.hypot(dx, dy);
          if (!(hLen > 1e-6)) continue;
          horizontal.push({
            kind: "line",
            startPoint: { x: a.x, y: a.y },
            startDirectionRad: Math.atan2(dy, dx),
            lengthMm: hLen,
          });
          vertical.push({
            kind: "constant_gradient",
            startDistMm: acc,
            horizontalLengthMm: hLen,
            startHeightMm: a.z,
            startGradient: (b.z - a.z) / hLen,
            endGradient: (b.z - a.z) / hLen,
          });
          acc += hLen;
        }
        if (horizontal.length > 0) break;
      }
      if (horizontal.length > 0) break;
    }
  }

  if (horizontal.length === 0) return null;

  // Normalize chainage-shifted vertical/cant StartDistAlong (e.g. real rail models where StartDistAlong carries km-post chainage).
  const totalHLen = alignment3dLengthMm({ horizontal });
  let startStationMm: number | undefined;
  const vFirst = vertical[0]?.startDistMm;
  const vLastEnd = vertical.length > 0 ? vertical[vertical.length - 1]!.startDistMm + vertical[vertical.length - 1]!.horizontalLengthMm : 0;
  const cFirst = cant[0]?.startDistMm;
  const cLastEnd = cant.length > 0 ? cant[cant.length - 1]!.startDistMm + cant[cant.length - 1]!.horizontalLengthMm : 0;

  if (vFirst !== undefined && vFirst > 1000 && vLastEnd > totalHLen + 1000) {
    // Prefer the layout whose total span matches horizontal length closest (handles slight vertical overshoot).
    const vSpanDiff = Math.abs(vLastEnd - vFirst - totalHLen);
    const cSpanDiff = cFirst !== undefined ? Math.abs(cLastEnd - cFirst - totalHLen) : Infinity;
    const offsetMm = cFirst !== undefined && cFirst > 1000 && cSpanDiff < vSpanDiff ? cFirst : vFirst;
    startStationMm = Math.round(offsetMm * 1000) / 1000;
    vertical = vertical.map((seg) => ({ ...seg, startDistMm: seg.startDistMm - offsetMm }));
    cant = cant.map((seg) => ({ ...seg, startDistMm: seg.startDistMm - offsetMm }));
  } else if (vFirst === undefined && cFirst !== undefined && cFirst > 1000 && cLastEnd > totalHLen + 1000) {
    startStationMm = Math.round(cFirst * 1000) / 1000;
    cant = cant.map((seg) => ({ ...seg, startDistMm: seg.startDistMm - cFirst }));
  }

  const name = strVal(alignmentEntity.args[2]) ?? undefined;
  const spec: Alignment3dSpec = {
    ...(name ? { name } : {}),
    ...(startStationMm !== undefined ? { startStationMm } : {}),
    ...(railHeadDistanceMm !== undefined ? { railHeadDistanceMm } : {}),
    horizontal,
    ...(vertical.length > 0 ? { vertical } : {}),
    ...(cant.length > 0 ? { cant } : {}),
  };

  return { spec, boundsPoints: boundsCornersOfAlignment(spec) };
}
