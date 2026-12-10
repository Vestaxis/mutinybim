import type { RunPoint } from "@permitzip/bim-kernel";
import { qty, to } from "@permitzip/bim-units";
import { sampleSweptDiskCenterline, type BimElement, type RuleContext, type RuleDef } from "@permitzip/bim-pack/runtime";
import { concretePointCover } from "./concrete";
import {
  constructionJointsForHost,
  decodeConcreteStructure,
  decodeRebarSet,
  penetrationsForHost,
  rebarPathsOf,
  rebarSetsInModel,
} from "./elements";
import { RC_KIND, RC_LINT, RC_PACK_ID } from "./ids";
import { minMandrelRadiusMm } from "./shapes";

/**
 * Six deterministic, incremental RC detailing lint rules (`LINT_RULE_POINT`):
 * 1. `rc.min_cover` — concrete cover to outer bar surface vs. required nominal cover (e.g. 55/65/70 mm)
 * 2. `rc.bar_outside_concrete` — rebar protruding outside its concrete host envelope
 * 3. `rc.penetration_clash` — rebar intersecting or violating cover around a hosted spigot/opening
 * 4. `rc.bar_clash_congestion` — spatial-hashed O(N) 3D segment-to-segment physical overlap check
 * 5. `rc.min_bend_radius` — BS 8666 / EN 1992-1-1 Table 8.1N minimum mandrel radius check
 * 6. `rc.lap_length` — starter bar lap projection across C.J. and explicit `lapWithMark` splice overlap
 */

type Elements = Readonly<Record<string, BimElement>>;

const ft = (mm: number): number => to(qty("length", mm, "mm"), "ft");

function emitAt(ctx: RuleContext, el: BimElement, rule: string, severity: "error" | "warning", elementIds: readonly string[], at: RunPoint, message: string): void {
  ctx.emit({
    rule,
    severity,
    elementIds,
    at: { level: ctx.levelNameOf(el), x_ft: ft(at.x), y_ft: ft(at.y), z_ft: ft(at.z) },
    message,
  });
}

/** Sample points along a 3D centerline at most `stepMm` apart (always including endpoints & bends). */
function samplePointsAlongPath(pts: readonly RunPoint[], stepMm = 100): RunPoint[] {
  const out: RunPoint[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    if (i === 0) out.push(a);
    if (i + 1 < pts.length) {
      const b = pts[i + 1]!;
      const d = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
      const n = Math.max(1, Math.ceil(d / stepMm));
      for (let k = 1; k <= n; k++) {
        const t = k / n;
        out.push({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
      }
    }
  }
  return out;
}

/** Exact minimum Euclidean distance between two 3D line segments `[a0, a1]` and `[b0, b1]` in mm. */
export function segmentDistance3dMm(a0: RunPoint, a1: RunPoint, b0: RunPoint, b1: RunPoint): { readonly distMm: number; readonly midMm: RunPoint } {
  const ux = a1.x - a0.x, uy = a1.y - a0.y, uz = a1.z - a0.z;
  const vx = b1.x - b0.x, vy = b1.y - b0.y, vz = b1.z - b0.z;
  const wx = a0.x - b0.x, wy = a0.y - b0.y, wz = a0.z - b0.z;
  const a = ux * ux + uy * uy + uz * uz;
  const b = ux * vx + uy * vy + uz * vz;
  const c = vx * vx + vy * vy + vz * vz;
  const d = ux * wx + uy * wy + uz * wz;
  const e = vx * wx + vy * wy + vz * wz;
  const D = a * c - b * b;
  const SMALL = 1e-8;
  let sc: number, sN: number, sD = D;
  let tc: number, tN: number, tD = D;
  if (D < SMALL) {
    sN = 0;
    sD = 1;
    tN = e;
    tD = c;
  } else {
    sN = b * e - c * d;
    tN = a * e - b * d;
    if (sN < 0) {
      sN = 0;
      tN = e;
      tD = c;
    } else if (sN > sD) {
      sN = sD;
      tN = e + b;
      tD = c;
    }
  }
  if (tN < 0) {
    tN = 0;
    if (-d < 0) sN = 0;
    else if (-d > a) sN = sD;
    else {
      sN = -d;
      sD = a;
    }
  } else if (tN > tD) {
    tN = tD;
    if (-d + b < 0) sN = 0;
    else if (-d + b > a) sN = sD;
    else {
      sN = -d + b;
      sD = a;
    }
  }
  sc = Math.abs(sN) < SMALL ? 0 : sN / sD;
  tc = Math.abs(tN) < SMALL ? 0 : tN / tD;
  const pa: RunPoint = { x: a0.x + sc * ux, y: a0.y + sc * uy, z: a0.z + sc * uz };
  const pb: RunPoint = { x: b0.x + tc * vx, y: b0.y + tc * vy, z: b0.z + tc * vz };
  return {
    distMm: Math.hypot(pa.x - pb.x, pa.y - pb.y, pa.z - pb.z),
    midMm: { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2, z: (pa.z + pb.z) / 2 },
  };
}

interface BarSeg {
  readonly setId: string;
  readonly barMark: string;
  readonly radiusMm: number;
  readonly a: RunPoint;
  readonly b: RunPoint;
}

interface ClashIndex {
  readonly cellMm: number;
  readonly buckets: Map<string, BarSeg[]>;
  readonly segmentsBySet: Map<string, BarSeg[]>;
}

const clashCache = new WeakMap<Elements, ClashIndex>();

/** O(N) 3D spatial hash index over all rebar segments in a model state (cached per immutable `elements` map). */
function clashIndexOf(elements: Elements): ClashIndex {
  const hit = clashCache.get(elements);
  if (hit) return hit;
  const cellMm = 200;
  const buckets = new Map<string, BarSeg[]>();
  const segmentsBySet = new Map<string, BarSeg[]>();
  for (const rec of rebarSetsInModel(elements)) {
    const paths = rebarPathsOf(rec);
    const setSegs: BarSeg[] = [];
    for (const p of paths) {
      const pts = sampleSweptDiskCenterline(p, 2);
      for (let i = 0; i + 1 < pts.length; i++) {
        const a = pts[i]!;
        const b = pts[i + 1]!;
        const seg: BarSeg = { setId: rec.id, barMark: rec.spec.barMark, radiusMm: p.radiusMm, a, b };
        setSegs.push(seg);
        const r = p.radiusMm + 2;
        const x0 = Math.floor((Math.min(a.x, b.x) - r) / cellMm);
        const x1 = Math.floor((Math.max(a.x, b.x) + r) / cellMm);
        const y0 = Math.floor((Math.min(a.y, b.y) - r) / cellMm);
        const y1 = Math.floor((Math.max(a.y, b.y) + r) / cellMm);
        const z0 = Math.floor((Math.min(a.z, b.z) - r) / cellMm);
        const z1 = Math.floor((Math.max(a.z, b.z) + r) / cellMm);
        // Guard against absurdly huge bounding boxes filling too many buckets.
        if ((x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1) > 4000) continue;
        for (let cx = x0; cx <= x1; cx++) {
          for (let cy = y0; cy <= y1; cy++) {
            for (let cz = z0; cz <= z1; cz++) {
              const key = `${cx},${cy},${cz}`;
              let list = buckets.get(key);
              if (!list) {
                list = [];
                buckets.set(key, list);
              }
              list.push(seg);
            }
          }
        }
      }
    }
    segmentsBySet.set(rec.id, setSegs);
  }
  const built: ClashIndex = { cellMm, buckets, segmentsBySet };
  clashCache.set(elements, built);
  return built;
}

export const RC_MIN_COVER_RULE: RuleDef = {
  id: RC_LINT.minCover,
  version: 1,
  pack: RC_PACK_ID,
  severity: "error",
  title: "Reinforcing bar violates required minimum concrete cover",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  reads: [RC_KIND.concreteStructure, RC_KIND.penetration],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec?.spec.hostId) return;
    const host = decodeConcreteStructure(ctx.model.elements[dec.spec.hostId]);
    if (!host) return;
    const pens = penetrationsForHost(ctx.model.elements, host.id);
    const reqCover = Math.max(dec.spec.coverMm, 10);
    let worstCover = Infinity;
    let worstPt: RunPoint | null = null;
    for (const path of rebarPathsOf(dec)) {
      const sampled = samplePointsAlongPath(sampleSweptDiskCenterline(path, 2), 120);
      for (const pt of sampled) {
        const res = concretePointCover(host, pens, pt);
        // Only evaluate cover when inside concrete (outside / penetration clash have dedicated error rules).
        if (!res.inside) continue;
        const clearCover = res.coverToSurfaceMm - path.radiusMm;
        if (clearCover < worstCover) {
          worstCover = clearCover;
          worstPt = pt;
        }
      }
    }
    if (worstPt && worstCover < reqCover - 1.0) {
      emitAt(
        ctx,
        el,
        RC_LINT.minCover,
        "error",
        [el.id, host.id],
        worstPt,
        `Bar mark ${dec.spec.barMark} has ${worstCover.toFixed(1)} mm clear concrete cover, below the required ${reqCover} mm.`,
      );
    }
  },
};

export const RC_BAR_OUTSIDE_CONCRETE_RULE: RuleDef = {
  id: RC_LINT.barOutsideConcrete,
  version: 1,
  pack: RC_PACK_ID,
  severity: "error",
  title: "Reinforcing bar extends outside its concrete host",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  reads: [RC_KIND.concreteStructure, RC_KIND.penetration],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec?.spec.hostId) return;
    const host = decodeConcreteStructure(ctx.model.elements[dec.spec.hostId]);
    if (!host) return;
    const pens = penetrationsForHost(ctx.model.elements, host.id);
    for (const path of rebarPathsOf(dec)) {
      const sampled = samplePointsAlongPath(sampleSweptDiskCenterline(path, 2), 120);
      for (const pt of sampled) {
        const res = concretePointCover(host, pens, pt);
        if (!res.inside && !res.clashingPenetrationId) {
          emitAt(
            ctx,
            el,
            RC_LINT.barOutsideConcrete,
            "error",
            [el.id, host.id],
            pt,
            `Bar mark ${dec.spec.barMark} extends ${Math.abs(res.coverToSurfaceMm).toFixed(1)} mm outside concrete host "${host.name}".`,
          );
          return;
        }
      }
    }
  },
};

export const RC_PENETRATION_CLASH_RULE: RuleDef = {
  id: RC_LINT.penetrationClash,
  version: 1,
  pack: RC_PACK_ID,
  severity: "error",
  title: "Reinforcing bar clashes with or violates cover around concrete penetration",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  reads: [RC_KIND.concreteStructure, RC_KIND.penetration],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec?.spec.hostId) return;
    const host = decodeConcreteStructure(ctx.model.elements[dec.spec.hostId]);
    if (!host) return;
    const pens = penetrationsForHost(ctx.model.elements, host.id);
    if (pens.length === 0) return;
    const reqCover = dec.spec.coverMm;
    for (const path of rebarPathsOf(dec)) {
      const sampled = samplePointsAlongPath(sampleSweptDiskCenterline(path, 2), 80);
      for (const pt of sampled) {
        const res = concretePointCover(host, pens, pt);
        const clearToPen = res.penetrationClearanceMm - path.radiusMm;
        if (res.clashingPenetrationId || clearToPen < reqCover - 1.0) {
          const penId = res.clashingPenetrationId ?? pens[0]!.id;
          const verb = clearToPen < 0 ? `intersects penetration "${penId}"` : `clears penetration "${penId}" by only ${clearToPen.toFixed(1)} mm (< ${reqCover} mm cover)`;
          emitAt(
            ctx,
            el,
            RC_LINT.penetrationClash,
            "error",
            [el.id, penId],
            pt,
            `Bar mark ${dec.spec.barMark} ${verb}.`,
          );
          return;
        }
      }
    }
  },
};

export const RC_BAR_CLASH_CONGESTION_RULE: RuleDef = {
  id: RC_LINT.barClashCongestion,
  version: 1,
  pack: RC_PACK_ID,
  severity: "warning",
  title: "Reinforcing bars physically overlap between distinct bar sets",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  reads: [RC_KIND.rebarSet],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec) return;
    const index = clashIndexOf(ctx.model.elements);
    const mySegs = index.segmentsBySet.get(el.id);
    if (!mySegs || mySegs.length === 0) return;
    const reportedPairs = new Set<string>();
    const cellMm = index.cellMm;
    for (const seg of mySegs) {
      const r = seg.radiusMm + 2;
      const x0 = Math.floor((Math.min(seg.a.x, seg.b.x) - r) / cellMm);
      const x1 = Math.floor((Math.max(seg.a.x, seg.b.x) + r) / cellMm);
      const y0 = Math.floor((Math.min(seg.a.y, seg.b.y) - r) / cellMm);
      const y1 = Math.floor((Math.max(seg.a.y, seg.b.y) + r) / cellMm);
      const z0 = Math.floor((Math.min(seg.a.z, seg.b.z) - r) / cellMm);
      const z1 = Math.floor((Math.max(seg.a.z, seg.b.z) + r) / cellMm);
      for (let cx = x0; cx <= x1; cx++) {
        for (let cy = y0; cy <= y1; cy++) {
          for (let cz = z0; cz <= z1; cz++) {
            const bucket = index.buckets.get(`${cx},${cy},${cz}`);
            if (!bucket) continue;
            for (const other of bucket) {
              if (other.setId === seg.setId) continue;
              // Emit once per unordered pair of sets (lexicographically smaller id owns emission).
              if (seg.setId > other.setId) continue;
              if (reportedPairs.has(other.setId)) continue;
              const { distMm, midMm } = segmentDistance3dMm(seg.a, seg.b, other.a, other.b);
              const minCenterDist = seg.radiusMm + other.radiusMm;
              if (distMm < minCenterDist - 0.5) {
                reportedPairs.add(other.setId);
                emitAt(
                  ctx,
                  el,
                  RC_LINT.barClashCongestion,
                  "warning",
                  [seg.setId, other.setId],
                  midMm,
                  `Bar marks ${seg.barMark} and ${other.barMark} overlap physically (centerline distance ${distMm.toFixed(1)} mm < ${minCenterDist.toFixed(1)} mm).`,
                );
              }
            }
          }
        }
      }
    }
  },
};

export const RC_MIN_BEND_RADIUS_RULE: RuleDef = {
  id: RC_LINT.minBendRadius,
  version: 1,
  pack: RC_PACK_ID,
  severity: "error",
  title: "Reinforcing bar bend radius is tighter than BS 8666 / EN 1992-1-1 minimum mandrel",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec) return;
    if (dec.spec.shapeCode === "00") return;
    if (dec.spec.bendRadiusMm === undefined) return;
    const minR = minMandrelRadiusMm(dec.spec.diameterMm);
    if (dec.spec.bendRadiusMm < minR - 0.1) {
      emitAt(
        ctx,
        el,
        RC_LINT.minBendRadius,
        "error",
        [el.id],
        dec.spec.frame.originMm,
        `Bar mark ${dec.spec.barMark} (B${dec.spec.diameterMm}) internal bend radius ${dec.spec.bendRadiusMm} mm is below the minimum mandrel radius ${minR} mm (BS 8666 / EN 1992-1-1 Table 8.1N).`,
      );
    }
  },
};

export const RC_LAP_LENGTH_RULE: RuleDef = {
  id: RC_LINT.lapLength,
  version: 1,
  pack: RC_PACK_ID,
  severity: "error",
  title: "Insufficient starter-bar lap projection across construction joint or target splice mark",
  scope: "element",
  kinds: [RC_KIND.rebarSet],
  reads: [RC_KIND.constructionJoint, RC_KIND.rebarSet],
  run(ctx, el) {
    const dec = decodeRebarSet(el);
    if (!dec) return;
    const paths = rebarPathsOf(dec);
    if (paths.length === 0) return;
    const reqLapMm = Math.max(40 * dec.spec.diameterMm, 300);

    // 1. Check starter-bar lap projection above any hosted construction joint (C.J.) the bar crosses.
    if (dec.spec.hostId) {
      const joints = constructionJointsForHost(ctx.model.elements, dec.spec.hostId);
      for (const j of joints) {
        let crossesJoint = false;
        let minProjectionAboveJoint = Infinity;
        let worstAt: RunPoint = dec.spec.frame.originMm;
        for (const p of paths) {
          let zMin = Infinity;
          let zMax = -Infinity;
          for (const pt of p.pointsMm) {
            if (pt.z < zMin) zMin = pt.z;
            if (pt.z > zMax) zMax = pt.z;
          }
          // Bar crosses the construction joint when it starts below C.J. and rises above C.J.
          if (zMin < j.elevationMm - 10 && zMax > j.elevationMm + 10) {
            crossesJoint = true;
            const proj = zMax - j.elevationMm;
            if (proj < minProjectionAboveJoint) {
              minProjectionAboveJoint = proj;
              worstAt = { x: p.pointsMm[0]!.x, y: p.pointsMm[0]!.y, z: j.elevationMm };
            }
          }
        }
        if (crossesJoint && minProjectionAboveJoint < reqLapMm - 1.0) {
          emitAt(
            ctx,
            el,
            RC_LINT.lapLength,
            "error",
            [el.id, j.id],
            worstAt,
            `Starter bar ${dec.spec.barMark} projects only ${Math.round(minProjectionAboveJoint)} mm above ${j.label} (${j.elevationMm} mm), below the required ${Math.round(reqLapMm)} mm (40d) lap length.`,
          );
        }
      }
    }

    // 2. Check explicit `lapWithMark` overlap (e.g. NCR-1 BM11/BM12 lapping with BM04).
    if (dec.spec.lapWithMark) {
      const targetSets = rebarSetsInModel(ctx.model.elements, dec.spec.hostId).filter(
        (r) => r.id !== el.id && r.spec.barMark === dec.spec.lapWithMark,
      );
      if (targetSets.length === 0) {
        emitAt(
          ctx,
          el,
          RC_LINT.lapLength,
          "error",
          [el.id],
          dec.spec.frame.originMm,
          `Bar mark ${dec.spec.barMark} declares lapWithMark="${dec.spec.lapWithMark}", but no bar set with mark ${dec.spec.lapWithMark} exists in host.`,
        );
        return;
      }
      // Compute maximum 1D overlap along any near-parallel segment pair within 150 mm transverse proximity.
      let bestOverlapMm = 0;
      const myPts = paths.flatMap((p) => {
        const segs: Array<[RunPoint, RunPoint]> = [];
        for (let i = 0; i + 1 < p.pointsMm.length; i++) segs.push([p.pointsMm[i]!, p.pointsMm[i + 1]!]);
        return segs;
      });
      for (const target of targetSets) {
        const tPaths = rebarPathsOf(target);
        for (const tp of tPaths) {
          for (let j = 0; j + 1 < tp.pointsMm.length; j++) {
            const b0 = tp.pointsMm[j]!;
            const b1 = tp.pointsMm[j + 1]!;
            const bLen = Math.hypot(b1.x - b0.x, b1.y - b0.y, b1.z - b0.z);
            if (bLen < 1) continue;
            const bu = { x: (b1.x - b0.x) / bLen, y: (b1.y - b0.y) / bLen, z: (b1.z - b0.z) / bLen };
            for (const [a0, a1] of myPts) {
              const aLen = Math.hypot(a1.x - a0.x, a1.y - a0.y, a1.z - a0.z);
              if (aLen < 1) continue;
              const au = { x: (a1.x - a0.x) / aLen, y: (a1.y - a0.y) / aLen, z: (a1.z - a0.z) / aLen };
              // Require roughly parallel bars (|dot| > 0.9).
              if (Math.abs(au.x * bu.x + au.y * bu.y + au.z * bu.z) < 0.9) continue;
              const { distMm } = segmentDistance3dMm(a0, a1, b0, b1);
              if (distMm > 150) continue;
              // Project a0, a1 onto line of b (parameter 0..bLen).
              const p0 = (a0.x - b0.x) * bu.x + (a0.y - b0.y) * bu.y + (a0.z - b0.z) * bu.z;
              const p1 = (a1.x - b0.x) * bu.x + (a1.y - b0.y) * bu.y + (a1.z - b0.z) * bu.z;
              const overlap = Math.max(0, Math.min(Math.max(p0, p1), bLen) - Math.max(Math.min(p0, p1), 0));
              if (overlap > bestOverlapMm) bestOverlapMm = overlap;
            }
          }
        }
      }
      if (bestOverlapMm < reqLapMm - 1.0) {
        emitAt(
          ctx,
          el,
          RC_LINT.lapLength,
          "error",
          [el.id, targetSets[0]!.id],
          dec.spec.frame.originMm,
          `Bar mark ${dec.spec.barMark} laps with ${dec.spec.lapWithMark} by only ${Math.round(bestOverlapMm)} mm, below required ${Math.round(reqLapMm)} mm (40d).`,
        );
      }
    }
  },
};

export const RC_LINT_RULES: readonly RuleDef[] = [
  RC_MIN_COVER_RULE,
  RC_BAR_OUTSIDE_CONCRETE_RULE,
  RC_PENETRATION_CLASH_RULE,
  RC_BAR_CLASH_CONGESTION_RULE,
  RC_MIN_BEND_RADIUS_RULE,
  RC_LAP_LENGTH_RULE,
];
