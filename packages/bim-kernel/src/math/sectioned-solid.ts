import type { Vec2 } from "../types";
import { evaluateAlignmentFrame, type Alignment3dSpec, type CantReferenceMode, type Vec3Mm } from "./alignment-3d";

/**
 * Pure, deterministic multi-loop (hollow) variable-section loft and alignment
 * sweep tessellator for bridge superstructures (box girders, haunched decks,
 * precast segments, parapets, ballast prisms) and `IfcSectionedSolidHorizontal`.
 *
 * Units: millimetres (`float64`). Produces closed, outward-oriented triangle
 * meshes compatible with `KindSolidShape { form: "mesh" }` and exact signed
 * volume integration for concrete/asphalt QTO.
 */

export interface SectionFrame3d {
  readonly origin: Vec3Mm;
  /** Profile local X axis (lateral across deck/girder). */
  readonly uAxis: Vec3Mm;
  /** Profile local Y axis (vertical through section depth). */
  readonly vAxis: Vec3Mm;
  /** Section plane normal (along alignment tangent). */
  readonly normal: Vec3Mm;
}

export interface SectionedStation {
  readonly frame: SectionFrame3d;
  /** Outer closed loop in profile `(u, v)` mm coordinates (CCW preferred; normalized internally). */
  readonly outer: readonly Vec2[];
  /** Optional inner void loops in profile `(u, v)` mm coordinates (hollow box girder cells). */
  readonly holes?: readonly (readonly Vec2[])[];
}

export interface SectionedSolidMesh {
  readonly positionsMm: readonly number[];
  readonly indices: readonly number[];
  readonly volumeM3: number;
}

export interface AlignmentProfileStation {
  readonly distanceAlongMm: number;
  readonly outer: readonly Vec2[];
  readonly holes?: readonly (readonly Vec2[])[];
  readonly lateralOffsetMm?: number;
  readonly verticalOffsetMm?: number;
}

function signedArea2d(loop: readonly Vec2[]): number {
  let a = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    const q = loop[(i + 1) % loop.length]!;
    a += p.x * q.y - q.x * p.y;
  }
  return a * 0.5;
}

function cleanLoop(loop: readonly Vec2[]): Vec2[] {
  const out: Vec2[] = [];
  for (const p of loop) {
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y) > 1e-6) {
      out.push({ x: p.x, y: p.y });
    }
  }
  if (out.length > 1) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) <= 1e-6) out.pop();
  }
  return out;
}

function orientLoop(loop: readonly Vec2[], ccw: boolean): Vec2[] {
  const cleaned = cleanLoop(loop);
  if (cleaned.length < 3) return cleaned;
  const area = signedArea2d(cleaned);
  if ((ccw && area < 0) || (!ccw && area > 0)) {
    cleaned.reverse();
  }
  return cleaned;
}

/** Resamples a closed 2D polygon to exactly `targetCount` points spaced uniformly by perimeter fraction. */
function resampleLoop(loop: readonly Vec2[], targetCount: number): Vec2[] {
  if (loop.length === targetCount) return loop.map((p) => ({ x: p.x, y: p.y }));
  if (loop.length < 3 || targetCount < 3) return loop.map((p) => ({ x: p.x, y: p.y }));
  const segLens: number[] = [];
  let total = 0;
  for (let i = 0; i < loop.length; i++) {
    const a = loop[i]!;
    const b = loop[(i + 1) % loop.length]!;
    const d = Math.hypot(b.x - a.x, b.y - a.y);
    segLens.push(d);
    total += d;
  }
  if (total < 1e-9) return Array.from({ length: targetCount }, () => ({ ...loop[0]! }));

  const out: Vec2[] = [];
  for (let k = 0; k < targetCount; k++) {
    const targetDist = (total * k) / targetCount;
    let acc = 0;
    for (let i = 0; i < loop.length; i++) {
      const len = segLens[i]!;
      if (targetDist <= acc + len + 1e-9 || i === loop.length - 1) {
        const t = len > 1e-9 ? Math.max(0, Math.min(1, (targetDist - acc) / len)) : 0;
        const a = loop[i]!;
        const b = loop[(i + 1) % loop.length]!;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });
        break;
      }
      acc += len;
    }
  }
  return out;
}

/**
 * Merges a CCW outer loop and CW hole loops into one simple polygon via minimum-distance
 * bridge edges (Eberly's hole-bridging algorithm) so ear clipping triangulates holed bridge
 * box-girder end caps cleanly.
 */
function bridgeHolesIntoPolygon(outerCcw: readonly Vec2[], holesCw: readonly (readonly Vec2[])[]): Vec2[] {
  let poly = outerCcw.map((p) => ({ x: p.x, y: p.y }));
  if (holesCw.length === 0) return poly;

  // Sort holes by descending max-X vertex so bridges never cross unprocessed holes.
  const sortedHoles = holesCw
    .map((h) => {
      let maxIdx = 0;
      for (let i = 1; i < h.length; i++) {
        if (h[i]!.x > h[maxIdx]!.x) maxIdx = i;
      }
      return { hole: h, maxIdx, maxX: h[maxIdx]!.x };
    })
    .sort((a, b) => b.maxX - a.maxX);

  for (const { hole, maxIdx } of sortedHoles) {
    if (hole.length < 3) continue;
    const m = hole[maxIdx]!;
    // Find nearest outer vertex to `m` (preferring vertices with x >= m.x).
    let bestIdx = 0;
    let bestScore = Infinity;
    for (let i = 0; i < poly.length; i++) {
      const v = poly[i]!;
      const dist = Math.hypot(v.x - m.x, v.y - m.y);
      const penalty = v.x < m.x - 1e-6 ? 1e6 : 0;
      const score = dist + penalty;
      if (score < bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    const orderedHole: Vec2[] = [];
    for (let k = 0; k < hole.length; k++) {
      orderedHole.push({ ...hole[(maxIdx + k) % hole.length]! });
    }
    // Splice: poly[0..bestIdx], m..hole..m, poly[bestIdx..end]
    poly = [
      ...poly.slice(0, bestIdx + 1),
      ...orderedHole,
      { ...orderedHole[0]! },
      { ...poly[bestIdx]! },
      ...poly.slice(bestIdx + 1),
    ];
  }
  return poly;
}

/** Ear-clipping triangulation of a simple 2D CCW polygon; returns local vertex index triples. */
function earClip2d(poly: readonly Vec2[]): number[] {
  const n = poly.length;
  if (n < 3) return [];
  if (n === 3) return [0, 1, 2];

  const cross = (a: Vec2, b: Vec2, c: Vec2) => (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
  const left: number[] = [];
  for (let i = 0; i < n; i++) left.push(i);
  const out: number[] = [];

  let guard = n * n;
  while (left.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let k = 0; k < left.length; k++) {
      const ia = left[(k + left.length - 1) % left.length]!;
      const ib = left[k]!;
      const ic = left[(k + 1) % left.length]!;
      const a = poly[ia]!;
      const b = poly[ib]!;
      const c = poly[ic]!;
      if (cross(a, b, c) <= 1e-9) continue;
      let inside = false;
      for (let m = 0; m < left.length; m++) {
        const ip = left[m]!;
        if (ip === ia || ip === ib || ip === ic) continue;
        const p = poly[ip]!;
        // Skip duplicate bridge vertices coinciding with triangle corners.
        if (
          Math.hypot(p.x - a.x, p.y - a.y) < 1e-7 ||
          Math.hypot(p.x - b.x, p.y - b.y) < 1e-7 ||
          Math.hypot(p.x - c.x, p.y - c.y) < 1e-7
        ) {
          continue;
        }
        if (cross(a, b, p) >= -1e-9 && cross(b, c, p) >= -1e-9 && cross(c, a, p) >= -1e-9) {
          inside = true;
          break;
        }
      }
      if (inside) continue;
      out.push(ia, ib, ic);
      left.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }
  if (left.length === 3) out.push(left[0]!, left[1]!, left[2]!);
  return out;
}

function toWorld(frame: SectionFrame3d, p: Vec2, shift?: Vec3Mm): Vec3Mm {
  const sx = shift?.x ?? 0;
  const sy = shift?.y ?? 0;
  const sz = shift?.z ?? 0;
  return {
    x: frame.origin.x + frame.uAxis.x * p.x + frame.vAxis.x * p.y - sx,
    y: frame.origin.y + frame.uAxis.y * p.x + frame.vAxis.y * p.y - sy,
    z: frame.origin.z + frame.uAxis.z * p.x + frame.vAxis.z * p.y - sz,
  };
}

/** Exact signed volume in cubic metres from a closed triangle mesh (world mm). */
export function computeTriangleMeshVolumeM3(positionsMm: ArrayLike<number>, indices: ArrayLike<number>): number {
  let vol6Mm3 = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const ax = positionsMm[i0] ?? 0;
    const ay = positionsMm[i0 + 1] ?? 0;
    const az = positionsMm[i0 + 2] ?? 0;
    const bx = positionsMm[i1] ?? 0;
    const by = positionsMm[i1 + 1] ?? 0;
    const bz = positionsMm[i1 + 2] ?? 0;
    const cx = positionsMm[i2] ?? 0;
    const cy = positionsMm[i2 + 1] ?? 0;
    const cz = positionsMm[i2 + 2] ?? 0;
    vol6Mm3 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  return Math.abs(vol6Mm3) / 6e9;
}

/**
 * Tessellates a lofted solid through 2+ `SectionedStation`s (supporting varying
 * outer profiles and multi-loop hollow cells) into an outward-oriented closed
 * triangle mesh and exact volume.
 */
export function tessellateSectionedSolid(
  stations: readonly SectionedStation[],
  options: { readonly capEnds?: boolean; readonly originShiftMm?: Vec3Mm } = {},
): SectionedSolidMesh | null {
  if (stations.length < 2) return null;
  const capEnds = options.capEnds ?? true;
  const shift = options.originShiftMm;

  const orientedOuters = stations.map((s) => orientLoop(s.outer, true));
  if (orientedOuters.some((l) => l.length < 3)) return null;

  const outerRingCount = Math.max(...orientedOuters.map((l) => l.length));
  const outerRings = orientedOuters.map((l) => resampleLoop(l, outerRingCount));

  // Normalize inner hole loops when all stations share the same cell count.
  const minHoleCount = Math.min(...stations.map((s) => s.holes?.length ?? 0));
  const holeRingsByCell: Vec2[][][] = [];
  for (let c = 0; c < minHoleCount; c++) {
    const cellLoops = stations.map((s) => orientLoop(s.holes?.[c] ?? [], false));
    if (cellLoops.some((l) => l.length < 3)) continue;
    const count = Math.max(...cellLoops.map((l) => l.length));
    holeRingsByCell.push(cellLoops.map((l) => resampleLoop(l, count)));
  }

  const positionsMm: number[] = [];
  const indices: number[] = [];

  const pushPt = (w: Vec3Mm): number => {
    const idx = positionsMm.length / 3;
    positionsMm.push(w.x, w.y, w.z);
    return idx;
  };

  // Emit outer skin quads between consecutive stations.
  const outerIdx: number[][] = [];
  for (let s = 0; s < stations.length; s++) {
    const frame = stations[s]!.frame;
    const ring = outerRings[s]!;
    outerIdx.push(ring.map((pt) => pushPt(toWorld(frame, pt, shift))));
  }
  for (let s = 0; s < stations.length - 1; s++) {
    const r0 = outerIdx[s]!;
    const r1 = outerIdx[s + 1]!;
    const n = r0.length;
    for (let i = 0; i < n; i++) {
      const j = (i + 1) % n;
      // Outward winding: (r0[i], r0[j], r1[j]) and (r0[i], r1[j], r1[i]) when outer is CCW looking along -normal.
      indices.push(r0[i]!, r0[j]!, r1[j]!, r0[i]!, r1[j]!, r1[i]!);
    }
  }

  // Emit inner hollow-cell tunnel walls (already CW, so outward normal points into the void).
  for (const cellRings of holeRingsByCell) {
    const cellIdx: number[][] = [];
    for (let s = 0; s < stations.length; s++) {
      const frame = stations[s]!.frame;
      const ring = cellRings[s]!;
      cellIdx.push(ring.map((pt) => pushPt(toWorld(frame, pt, shift))));
    }
    for (let s = 0; s < stations.length - 1; s++) {
      const r0 = cellIdx[s]!;
      const r1 = cellIdx[s + 1]!;
      const n = r0.length;
      for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        indices.push(r0[i]!, r0[j]!, r1[j]!, r0[i]!, r1[j]!, r1[i]!);
      }
    }
  }

  // Emit holed start and end caps.
  if (capEnds) {
    const emitCap = (stationIdx: number, reverseWinding: boolean) => {
      const frame = stations[stationIdx]!.frame;
      const outer = orientedOuters[stationIdx]!;
      const holes = holeRingsByCell.map((cell) => cell[stationIdx]!);
      const merged = bridgeHolesIntoPolygon(outer, holes);
      const tris = earClip2d(merged);
      if (tris.length < 3) return;
      const base = positionsMm.length / 3;
      for (const pt of merged) pushPt(toWorld(frame, pt, shift));
      for (let i = 0; i < tris.length; i += 3) {
        const a = base + tris[i]!;
        const b = base + tris[i + 1]!;
        const c = base + tris[i + 2]!;
        if (reverseWinding) indices.push(a, c, b);
        else indices.push(a, b, c);
      }
    };
    emitCap(0, true);
    emitCap(stations.length - 1, false);
  }

  if (indices.length < 3) return null;
  const volumeM3 = computeTriangleMeshVolumeM3(positionsMm, indices);
  return { positionsMm, indices, volumeM3 };
}

/**
 * Sweeps constant or linearly varying multi-loop bridge profiles along a 3D alignment
 * (automatically subdividing curved spans at `stepMm` so curved viaduct decks remain smooth).
 */
export function sweepSectionAlongAlignment(
  alignment: Alignment3dSpec,
  profileStations: readonly AlignmentProfileStation[],
  options: {
    readonly stepMm?: number;
    readonly cantMode?: CantReferenceMode;
    readonly capEnds?: boolean;
    readonly originShiftMm?: Vec3Mm;
  } = {},
): SectionedSolidMesh | null {
  if (profileStations.length < 2) return null;
  const sorted = [...profileStations].sort((a, b) => a.distanceAlongMm - b.distanceAlongMm);
  const stepMm = Math.max(250, options.stepMm ?? 2500);
  const cantMode = options.cantMode ?? "follow";

  const stations: SectionedStation[] = [];
  for (let i = 0; i < sorted.length - 1; i++) {
    const a = sorted[i]!;
    const b = sorted[i + 1]!;
    const span = b.distanceAlongMm - a.distanceAlongMm;
    if (span <= 1e-6) continue;
    const outerA = orientLoop(a.outer, true);
    const outerB = orientLoop(b.outer, true);
    const nOuter = Math.max(outerA.length, outerB.length);
    const rOuterA = resampleLoop(outerA, nOuter);
    const rOuterB = resampleLoop(outerB, nOuter);

    const nHoles = Math.min(a.holes?.length ?? 0, b.holes?.length ?? 0);
    const rHolesA: Vec2[][] = [];
    const rHolesB: Vec2[][] = [];
    for (let h = 0; h < nHoles; h++) {
      const ha = orientLoop(a.holes![h]!, false);
      const hb = orientLoop(b.holes![h]!, false);
      const nh = Math.max(ha.length, hb.length);
      rHolesA.push(resampleLoop(ha, nh));
      rHolesB.push(resampleLoop(hb, nh));
    }

    const subSteps = Math.max(1, Math.ceil(span / stepMm));
    const startK = i === 0 ? 0 : 1;
    for (let k = startK; k <= subSteps; k++) {
      const t = k / subSteps;
      const dist = a.distanceAlongMm + span * t;
      const latOff = (a.lateralOffsetMm ?? 0) + ((b.lateralOffsetMm ?? 0) - (a.lateralOffsetMm ?? 0)) * t;
      const verOff = (a.verticalOffsetMm ?? 0) + ((b.verticalOffsetMm ?? 0) - (a.verticalOffsetMm ?? 0)) * t;
      const f = evaluateAlignmentFrame(alignment, dist, {
        lateralOffsetMm: latOff,
        verticalOffsetMm: verOff,
        cantMode,
      });
      const outer = rOuterA.map((p, idx) => ({
        x: p.x + (rOuterB[idx]!.x - p.x) * t,
        y: p.y + (rOuterB[idx]!.y - p.y) * t,
      }));
      const holes =
        nHoles > 0
          ? rHolesA.map((ha, hIdx) =>
              ha.map((p, idx) => ({
                x: p.x + (rHolesB[hIdx]![idx]!.x - p.x) * t,
                y: p.y + (rHolesB[hIdx]![idx]!.y - p.y) * t,
              })),
            )
          : undefined;
      stations.push({
        frame: {
          origin: f.origin,
          uAxis: f.lateral,
          vAxis: f.up,
          normal: f.tangent,
        },
        outer,
        ...(holes ? { holes } : {}),
      });
    }
  }
  return tessellateSectionedSolid(stations, { capEnds: options.capEnds, originShiftMm: options.originShiftMm });
}
