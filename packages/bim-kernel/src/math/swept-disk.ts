import type { RunPoint } from "../types";

/**
 * Pure 3D swept-disk geometry (trade-neutral kernel primitive): sweeps a circular
 * disk of radius `radiusMm` along a 3D polyline with optional circular fillets at
 * interior bends, using rotation-minimizing (Bishop) frames so 3D non-planar paths
 * never twist. All lengths are millimetres.
 */
export interface SweptDiskPath {
  /** Ordered 3D centerline vertices in model millimetres. */
  readonly pointsMm: readonly RunPoint[];
  /** Circular cross-section radius in millimetres (must be > 0). */
  readonly radiusMm: number;
  /** Optional circular bend fillet radius at interior corners in millimetres. */
  readonly filletRadiusMm?: number;
  /** True when the last vertex connects back to the first vertex. */
  readonly closed?: boolean;
}

export interface SweptDiskMesh {
  /** Flat world coordinates `[x0, y0, z0, ...]` in millimetres. */
  readonly positionsMm: Float64Array;
  /** Outward counter-clockwise triangle indices. */
  readonly indices: Uint32Array;
  /** World bounding box in millimetres (null when empty). */
  readonly boundsMm: { readonly min: RunPoint; readonly max: RunPoint } | null;
}

export interface SweptDiskTessellationOptions {
  /** Cross-section ring subdivisions (default 10, clamped to 4..32). */
  readonly radialSegments?: number;
  /** Arc subdivisions per 90° bend (default 4, clamped to 1..16). */
  readonly arcSegmentsPerQuarter?: number;
}

const EPS = 1e-6;
const DEDUP_MM = 1e-3;

function sub(a: RunPoint, b: RunPoint): RunPoint {
  return { x: a.x - b.x, y: a.y - b.y, z: a.z - b.z };
}

function add(a: RunPoint, b: RunPoint): RunPoint {
  return { x: a.x + b.x, y: a.y + b.y, z: a.z + b.z };
}

function scale(a: RunPoint, k: number): RunPoint {
  return { x: a.x * k, y: a.y * k, z: a.z * k };
}

function dot(a: RunPoint, b: RunPoint): number {
  return a.x * b.x + a.y * b.y + a.z * b.z;
}

function cross(a: RunPoint, b: RunPoint): RunPoint {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

function len(a: RunPoint): number {
  return Math.hypot(a.x, a.y, a.z);
}

function unit(a: RunPoint): RunPoint | null {
  const l = len(a);
  return l > EPS ? { x: a.x / l, y: a.y / l, z: a.z / l } : null;
}

function dist(a: RunPoint, b: RunPoint): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

function cleanVertices(points: readonly RunPoint[], closed: boolean): RunPoint[] {
  const out: RunPoint[] = [];
  for (const p of points) {
    if (!Number.isFinite(p.x) || !Number.isFinite(p.y) || !Number.isFinite(p.z)) continue;
    const prev = out[out.length - 1];
    if (!prev || dist(prev, p) > DEDUP_MM) out.push(p);
  }
  if (closed && out.length > 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (dist(first, last) <= DEDUP_MM) out.pop();
  }
  // Remove redundant interior collinear points so fillets only act on real bends.
  if (out.length <= 2) return out;
  const simplified: RunPoint[] = [];
  const n = out.length;
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      simplified.push(out[i]!);
      continue;
    }
    const prev = out[(i - 1 + n) % n]!;
    const curr = out[i]!;
    const next = out[(i + 1) % n]!;
    const u1 = unit(sub(curr, prev));
    const u2 = unit(sub(next, curr));
    if (!u1 || !u2) continue;
    if (dot(u1, u2) > 1 - 1e-6) continue;
    simplified.push(curr);
  }
  return simplified;
}

interface CornerFillet {
  readonly tIn: RunPoint;
  readonly tOut: RunPoint;
  readonly center: RunPoint;
  readonly effRadius: number;
  readonly sweepRad: number;
  readonly uVec: RunPoint;
  readonly vVec: RunPoint;
}

function computeCornerFillet(
  prev: RunPoint,
  curr: RunPoint,
  next: RunPoint,
  requestedRadius: number,
  maxTrimIn: number,
  maxTrimOut: number,
): CornerFillet | null {
  if (!(requestedRadius > EPS)) return null;
  const vIn = sub(curr, prev);
  const vOut = sub(next, curr);
  const lenIn = len(vIn);
  const lenOut = len(vOut);
  if (lenIn <= DEDUP_MM || lenOut <= DEDUP_MM) return null;
  const dIn = scale(vIn, 1 / lenIn);
  const dOut = scale(vOut, 1 / lenOut);
  const cosTurn = Math.max(-1, Math.min(1, dot(dIn, dOut)));
  // Nearly straight or 180° hairpin reversal cannot take a regular circular fillet.
  if (cosTurn > 1 - 1e-5 || cosTurn < -1 + 1e-5) return null;

  // Interior deflection angle theta in (0, pi).
  const theta = Math.acos(cosTurn);
  const tanHalf = Math.tan(theta / 2);
  if (!(tanHalf > EPS)) return null;

  const maxTrim = Math.min(maxTrimIn, maxTrimOut);
  if (!(maxTrim > DEDUP_MM)) return null;
  const rawTrim = requestedRadius * tanHalf;
  const trim = Math.min(rawTrim, maxTrim);
  const effRadius = trim / tanHalf;
  if (!(effRadius > DEDUP_MM)) return null;

  const tIn = add(curr, scale(dIn, -trim));
  const tOut = add(curr, scale(dOut, trim));

  // Bisector points from corner toward circle center: (-dIn) + dOut.
  const bisector = unit(add(scale(dIn, -1), dOut));
  if (!bisector) return null;
  const sinHalfInterior = Math.cos(theta / 2);
  if (!(sinHalfInterior > EPS)) return null;
  const center = add(curr, scale(bisector, effRadius / sinHalfInterior));

  const uVec = unit(sub(tIn, center));
  const planeNormal = unit(cross(dIn, dOut));
  if (!uVec || !planeNormal) return null;
  const vVec = unit(cross(planeNormal, uVec));
  if (!vVec) return null;

  return { tIn, tOut, center, effRadius, sweepRad: theta, uVec, vVec };
}

/**
 * Sample a 3D swept-disk centerline with safely clamped circular fillets at bends.
 * Guarantees finite, deduplicated vertices with zero NaN output even for degenerate
 * or oversized-fillet inputs.
 */
export function sampleSweptDiskCenterline(path: SweptDiskPath, arcSegmentsPerQuarter = 4): readonly RunPoint[] {
  const closed = Boolean(path.closed);
  const verts = cleanVertices(path.pointsMm, closed);
  if (verts.length < 2) return verts;

  const filletR = path.filletRadiusMm !== undefined && Number.isFinite(path.filletRadiusMm) && path.filletRadiusMm > 0 ? path.filletRadiusMm : 0;
  if (filletR <= EPS || verts.length < 3) {
    return closed ? [...verts, verts[0]!] : verts;
  }

  const segPerQ = Math.max(1, Math.min(16, Math.round(arcSegmentsPerQuarter)));
  const n = verts.length;
  // Allocate at most 49% of each segment length to each adjacent corner's trim so fillets never overlap.
  const segLen = (i: number): number => dist(verts[i]!, verts[(i + 1) % n]!);

  const out: RunPoint[] = [];
  const push = (p: RunPoint): void => {
    const last = out[out.length - 1];
    if (!last || dist(last, p) > DEDUP_MM) out.push(p);
  };

  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) {
      push(verts[i]!);
      continue;
    }
    const prevIdx = (i - 1 + n) % n;
    const nextIdx = (i + 1) % n;
    const prev = verts[prevIdx]!;
    const curr = verts[i]!;
    const next = verts[nextIdx]!;
    const maxIn = segLen(prevIdx) * (closed || prevIdx > 0 ? 0.49 : 0.98);
    const maxOut = segLen(i) * (closed || nextIdx < n - 1 ? 0.49 : 0.98);
    const fillet = computeCornerFillet(prev, curr, next, filletR, maxIn, maxOut);
    if (!fillet) {
      push(curr);
      continue;
    }
    const steps = Math.max(2, Math.ceil((fillet.sweepRad / (Math.PI / 2)) * segPerQ));
    for (let s = 0; s <= steps; s++) {
      const a = (fillet.sweepRad * s) / steps;
      const pt = add(fillet.center, add(scale(fillet.uVec, Math.cos(a) * fillet.effRadius), scale(fillet.vVec, Math.sin(a) * fillet.effRadius)));
      push(pt);
    }
  }
  if (closed && out.length >= 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (dist(first, last) > DEDUP_MM) out.push(first);
  }
  return out;
}

/**
 * Exact centerline arc-length of a swept-disk path in millimetres (accounting for
 * circular bend fillets analytically rather than via chord approximation).
 */
export function sweptDiskPathLengthMm(path: SweptDiskPath): number {
  const closed = Boolean(path.closed);
  const verts = cleanVertices(path.pointsMm, closed);
  if (verts.length < 2) return 0;

  const n = verts.length;
  const edgeCount = closed ? n : n - 1;
  let total = 0;
  for (let i = 0; i < edgeCount; i++) total += dist(verts[i]!, verts[(i + 1) % n]!);

  const filletR = path.filletRadiusMm !== undefined && Number.isFinite(path.filletRadiusMm) && path.filletRadiusMm > 0 ? path.filletRadiusMm : 0;
  if (filletR <= EPS || n < 3) return total;

  const segLen = (i: number): number => dist(verts[i]!, verts[(i + 1) % n]!);
  for (let i = 0; i < n; i++) {
    if (!closed && (i === 0 || i === n - 1)) continue;
    const prevIdx = (i - 1 + n) % n;
    const nextIdx = (i + 1) % n;
    const maxIn = segLen(prevIdx) * (closed || prevIdx > 0 ? 0.49 : 0.98);
    const maxOut = segLen(i) * (closed || nextIdx < n - 1 ? 0.49 : 0.98);
    const fillet = computeCornerFillet(verts[prevIdx]!, verts[i]!, verts[nextIdx]!, filletR, maxIn, maxOut);
    if (!fillet) continue;
    const trim = fillet.effRadius * Math.tan(fillet.sweepRad / 2);
    const arcLen = fillet.effRadius * fillet.sweepRad;
    total = total - 2 * trim + arcLen;
  }
  return Math.max(0, total);
}

/** Fast world bounding box of one or more swept-disk paths in millimetres. */
export function sweptDiskBoundsMm(paths: readonly SweptDiskPath[]): { readonly min: RunPoint; readonly max: RunPoint } | null {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const path of paths) {
    if (!(Number.isFinite(path.radiusMm) && path.radiusMm > 0)) continue;
    const r = path.radiusMm;
    const pts = sampleSweptDiskCenterline(path, 3);
    if (pts.length < 2) continue;
    for (const p of pts) {
      if (p.x - r < minX) minX = p.x - r;
      if (p.y - r < minY) minY = p.y - r;
      if (p.z - r < minZ) minZ = p.z - r;
      if (p.x + r > maxX) maxX = p.x + r;
      if (p.y + r > maxY) maxY = p.y + r;
      if (p.z + r > maxZ) maxZ = p.z + r;
    }
  }
  if (!Number.isFinite(minX)) return null;
  return { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } };
}

function initialNormal(tangent: RunPoint): RunPoint {
  const ref: RunPoint = Math.abs(tangent.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
  return unit(cross(tangent, ref)) ?? { x: 1, y: 0, z: 0 };
}

/** Parallel-transport (Bishop) normal from tangent `tPrev` to `tNext` to avoid frame twist. */
function transportNormal(normal: RunPoint, tPrev: RunPoint, tNext: RunPoint): RunPoint {
  const axis = cross(tPrev, tNext);
  const axisLen = len(axis);
  if (axisLen < 1e-7) return normal;
  const k = scale(axis, 1 / axisLen);
  const cosA = Math.max(-1, Math.min(1, dot(tPrev, tNext)));
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  // Rodrigues rotation of `normal` around unit `k` by angle A.
  const term1 = scale(normal, cosA);
  const term2 = scale(cross(k, normal), sinA);
  const term3 = scale(k, dot(k, normal) * (1 - cosA));
  const rotated = add(add(term1, term2), term3);
  // Re-orthogonalize against tNext to eliminate drift over long chains.
  const ortho = sub(rotated, scale(tNext, dot(rotated, tNext)));
  return unit(ortho) ?? initialNormal(tNext);
}

/**
 * Tessellate one or more 3D swept-disk paths into a single watertight, outward-oriented
 * triangle mesh in world millimetres.
 */
export function tessellateSweptDisk(paths: readonly SweptDiskPath[], options: SweptDiskTessellationOptions = {}): SweptDiskMesh {
  const radial = Math.max(4, Math.min(32, Math.round(options.radialSegments ?? 10)));
  const arcPerQ = Math.max(1, Math.min(16, Math.round(options.arcSegmentsPerQuarter ?? 4)));
  const pos: number[] = [];
  const idx: number[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  const pushVertex = (p: RunPoint): number => {
    const vIdx = pos.length / 3;
    pos.push(p.x, p.y, p.z);
    if (p.x < minX) minX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.z < minZ) minZ = p.z;
    if (p.x > maxX) maxX = p.x;
    if (p.y > maxY) maxY = p.y;
    if (p.z > maxZ) maxZ = p.z;
    return vIdx;
  };

  for (const path of paths) {
    if (!(Number.isFinite(path.radiusMm) && path.radiusMm > EPS)) continue;
    const pts = sampleSweptDiskCenterline(path, arcPerQ);
    if (pts.length < 2) continue;

    const r = path.radiusMm;
    const closed = Boolean(path.closed) && pts.length >= 4 && dist(pts[0]!, pts[pts.length - 1]!) <= DEDUP_MM * 2;
    const ringCount = closed ? pts.length - 1 : pts.length;
    if (ringCount < 2) continue;

    // Compute per-station unit tangents (averaged at interior corners for miter-free smooth rings).
    const tangents: RunPoint[] = [];
    for (let i = 0; i < ringCount; i++) {
      let t: RunPoint | null = null;
      if (closed) {
        const prev = pts[(i - 1 + ringCount) % ringCount]!;
        const curr = pts[i]!;
        const next = pts[(i + 1) % ringCount]!;
        const t1 = unit(sub(curr, prev));
        const t2 = unit(sub(next, curr));
        t = t1 && t2 ? (unit(add(t1, t2)) ?? t2) : (t2 ?? t1);
      } else if (i === 0) {
        t = unit(sub(pts[1]!, pts[0]!));
      } else if (i === ringCount - 1) {
        t = unit(sub(pts[ringCount - 1]!, pts[ringCount - 2]!));
      } else {
        const t1 = unit(sub(pts[i]!, pts[i - 1]!));
        const t2 = unit(sub(pts[i + 1]!, pts[i]!));
        t = t1 && t2 ? (unit(add(t1, t2)) ?? t2) : (t2 ?? t1);
      }
      tangents.push(t ?? { x: 1, y: 0, z: 0 });
    }

    const ringBaseIndices: number[] = [];
    let normal = initialNormal(tangents[0]!);
    for (let i = 0; i < ringCount; i++) {
      const t = tangents[i]!;
      if (i > 0) normal = transportNormal(normal, tangents[i - 1]!, t);
      const binormal = unit(cross(t, normal)) ?? { x: 0, y: 1, z: 0 };
      const center = pts[i]!;
      const baseV = pos.length / 3;
      ringBaseIndices.push(baseV);
      for (let k = 0; k < radial; k++) {
        const a = (2 * Math.PI * k) / radial;
        const offset = add(scale(normal, Math.cos(a) * r), scale(binormal, Math.sin(a) * r));
        pushVertex(add(center, offset));
      }
    }

    const tubeSegments = closed ? ringCount : ringCount - 1;
    for (let i = 0; i < tubeSegments; i++) {
      const aBase = ringBaseIndices[i]!;
      const bBase = ringBaseIndices[(i + 1) % ringCount]!;
      for (let k = 0; k < radial; k++) {
        const kNext = (k + 1) % radial;
        const a0 = aBase + k;
        const a1 = aBase + kNext;
        const b0 = bBase + k;
        const b1 = bBase + kNext;
        // Outward CCW winding when ring advances along +t and (normal, binormal, t) is right-handed:
        // cross(normal, binormal) = +t, so stepping k -> kNext goes +theta around +t.
        // Wait: cross(t, normal) = binormal => (t, normal, binormal) is right-handed =>
        // (normal, binormal, t) is right-handed! Outward face normal points along +normal:
        // (b0 - a0) is +t, (a1 - a0) is +binormal; cross(+t, +binormal) = -normal, so
        // cross(+binormal, +t) = +normal => (a0, a1, b1) and (a0, b1, b0)!
        idx.push(a0, a1, b1, a0, b1, b0);
      }
    }

    if (!closed) {
      // Start cap: normal points along -t[0] => reverse winding (center, a1, a0).
      const startCenter = pushVertex(pts[0]!);
      const firstBase = ringBaseIndices[0]!;
      for (let k = 0; k < radial; k++) {
        const kNext = (k + 1) % radial;
        idx.push(startCenter, firstBase + kNext, firstBase + k);
      }
      // End cap: normal points along +t[last] => forward winding (center, b0, b1).
      const endCenter = pushVertex(pts[ringCount - 1]!);
      const lastBase = ringBaseIndices[ringCount - 1]!;
      for (let k = 0; k < radial; k++) {
        const kNext = (k + 1) % radial;
        idx.push(endCenter, lastBase + k, lastBase + kNext);
      }
    }
  }

  return {
    positionsMm: Float64Array.from(pos),
    indices: Uint32Array.from(idx),
    boundsMm: Number.isFinite(minX) ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } } : null,
  };
}
