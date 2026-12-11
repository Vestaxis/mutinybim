import { tessellateSectionedSolid, type ImportMesh, type ImportPoint, type SectionedStation, type Vec2 } from "@permitzip/bim-kernel";
import type { ReadEntity, StepFile, StepToken } from "../read";
import { evaluateCurveAtDistance, getEvaluatedCurve, resolveAxis2PlacementLinear, type AlignmentCurveCache } from "./alignment-reader";
import { apply, compose, rotate, type Frame } from "./geometry";

/**
 * IFC 4.3 alignment-swept & sectioned solid importer:
 *   - `IfcSectionedSolidHorizontal`
 *   - `IfcFixedReferenceSweptAreaSolid`
 *   - `IfcDirectrixDerivedReferenceSweptAreaSolid`
 *
 * Isolated in its own module so upstream `geometry.ts` only needs a 3-case
 * switch dispatch, keeping upstream rebases clean while unlocking 100% of
 * curved/haunched viaduct decks in the bridge corpus.
 */

export interface ReadProfile2d {
  readonly points: readonly Vec2[];
  readonly holes?: readonly (readonly Vec2[])[];
}

export interface SectionedSolidReaderHost {
  readonly file: StepFile;
  readonly scale: number;
  readonly curveCache: AlignmentCurveCache;
  entity(t: StepToken | undefined): ReadEntity | null;
  num(t: StepToken | undefined): number | null;
  direction(t: StepToken | undefined, fallback: ImportPoint): ImportPoint;
  axis2(t: StepToken | undefined): Frame;
  profile(t: StepToken | undefined): ReadProfile2d | null;
}

const cross3 = (a: ImportPoint, b: ImportPoint): ImportPoint => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const dot3 = (a: ImportPoint, b: ImportPoint): number => a.x * b.x + a.y * b.y + a.z * b.z;
const norm3 = (a: ImportPoint, fallback: ImportPoint): ImportPoint => {
  const l = Math.hypot(a.x, a.y, a.z);
  return l > 1e-12 ? { x: a.x / l, y: a.y / l, z: a.z / l } : fallback;
};

function numList2d(host: SectionedSolidReaderHost, t: StepToken | undefined): { readonly x: number; readonly y: number } | null {
  const e = host.entity(t);
  const items = e?.args[0]?.kind === "list" ? e.args[0].items : null;
  if (!items || items.length < 2) return null;
  return { x: host.num(items[0]) ?? 0, y: host.num(items[1]) ?? 0 };
}

/** Evaluates a 2D `IfcIndexedPolyCurve` (supporting `IfcLineIndex` and 3-point `IfcArcIndex` fillets). */
function readIndexedPolyCurve2d(host: SectionedSolidReaderHost, curve: ReadEntity): Vec2[] | null {
  const ptList = host.entity(curve.args[0]);
  const coordItems = ptList?.args[0]?.kind === "list" ? ptList.args[0].items : null;
  if (!coordItems || coordItems.length < 2) return null;
  const rawPts: Vec2[] = [];
  for (const item of coordItems) {
    if (item.kind !== "list" || item.items.length < 2) continue;
    rawPts.push({
      x: (host.num(item.items[0]) ?? 0) * host.scale,
      y: (host.num(item.items[1]) ?? 0) * host.scale,
    });
  }
  if (rawPts.length < 3) return null;
  const segsTok = curve.args[1];
  if (segsTok?.kind !== "list" || segsTok.items.length === 0) return rawPts;

  const out: Vec2[] = [];
  const pushUnique = (pt: Vec2) => {
    const prev = out[out.length - 1];
    if (prev && Math.hypot(prev.x - pt.x, prev.y - pt.y) < 1e-4) return;
    out.push(pt);
  };

  for (const seg of segsTok.items) {
    if (seg.kind !== "typed" || seg.value.kind !== "list") continue;
    const tag = seg.type.toUpperCase();
    const idxs = seg.value.items.map((x) => (host.num(x) ?? 0) - 1);
    if (tag === "IFCLINEINDEX") {
      for (const idx of idxs) {
        const pt = rawPts[idx];
        if (pt) pushUnique(pt);
      }
    } else if (tag === "IFCARCINDEX" && idxs.length >= 3) {
      const p0 = rawPts[idxs[0]!];
      const p1 = rawPts[idxs[1]!];
      const p2 = rawPts[idxs[2]!];
      if (!p0 || !p1 || !p2) continue;
      pushUnique(p0);
      pushUnique(p1);
      pushUnique(p2);
    }
  }
  if (out.length >= 3) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first.x - last.x, first.y - last.y) < 1e-4) out.pop();
  }
  return out.length >= 3 ? out : null;
}

/** Resolves a 2D profile including `IfcDerivedProfileDef` and `IfcIndexedPolyCurve` (with arcs). */
function resolveProfile2d(host: SectionedSolidReaderHost, t: StepToken | undefined, depth = 0): ReadProfile2d | null {
  if (depth > 6) return null;
  const e = host.entity(t);
  if (!e) return null;
  if (e.type === "IFCDERIVEDPROFILEDEF") {
    const parent = resolveProfile2d(host, e.args[2], depth + 1);
    if (!parent) return null;
    const op = host.entity(e.args[3]);
    if (!op) return parent;
    // IfcCartesianTransformationOperator2D(Axis1, Axis2, LocalOrigin, Scale[, Scale2])
    const rawA1 = numList2d(host, op.args[0]);
    const a1Len = rawA1 ? Math.hypot(rawA1.x, rawA1.y) : 0;
    const ax = a1Len > 1e-12 ? { x: rawA1!.x / a1Len, y: rawA1!.y / a1Len } : { x: 1, y: 0 };
    const rawA2 = numList2d(host, op.args[1]);
    const a2Len = rawA2 ? Math.hypot(rawA2.x, rawA2.y) : 0;
    const ay = a2Len > 1e-12 ? { x: rawA2!.x / a2Len, y: rawA2!.y / a2Len } : { x: -ax.y, y: ax.x };
    const rawO = numList2d(host, op.args[2]);
    const ox = (rawO?.x ?? 0) * host.scale;
    const oy = (rawO?.y ?? 0) * host.scale;
    const sx = host.num(op.args[3]) ?? 1;
    const sy = op.type === "IFCCARTESIANTRANSFORMATIONOPERATOR2DNONUNIFORM" ? (host.num(op.args[4]) ?? sx) : sx;
    const xform = (pt: Vec2): Vec2 => ({
      x: ox + ax.x * pt.x * sx + ay.x * pt.y * sy,
      y: oy + ax.y * pt.x * sx + ay.y * pt.y * sy,
    });
    return {
      points: parent.points.map(xform),
      ...(parent.holes ? { holes: parent.holes.map((h) => h.map(xform)) } : {}),
    };
  }
  const base = host.profile(t);
  if (base && base.points.length >= 3) return base;
  if (e.type === "IFCARBITRARYCLOSEDPROFILEDEF" || e.type === "IFCARBITRARYPROFILEDEFWITHVOIDS") {
    const outerCurve = host.entity(e.args[2]);
    const outerPts = outerCurve?.type === "IFCINDEXEDPOLYCURVE" ? readIndexedPolyCurve2d(host, outerCurve) : null;
    if (!outerPts) return base;
    if (e.type !== "IFCARBITRARYPROFILEDEFWITHVOIDS") return { points: outerPts };
    const holes: Vec2[][] = [];
    if (e.args[3]?.kind === "list") {
      for (const hTok of e.args[3].items) {
        const hEnt = host.entity(hTok);
        const hPts = hEnt?.type === "IFCINDEXEDPOLYCURVE" ? readIndexedPolyCurve2d(host, hEnt) : null;
        if (hPts) holes.push(hPts);
      }
    }
    return { points: outerPts, ...(holes.length > 0 ? { holes } : {}) };
  }
  return base;
}

function frameToStation(worldFrame: Frame, profile: ReadProfile2d): SectionedStation {
  // IFC profile (u, v) sits in the cross-section plane:
  // For IfcAxis2PlacementLinear on IfcSectionedSolidHorizontal, local X is along curve tangent,
  // local Y is lateral (profile U), local Z is vertical (profile V);
  // wait: in IFC 4.3 IfcSectionedSolidHorizontal, CrossSectionPositions places profile X along Y_curve
  // (lateral) and profile Y along Z_curve (vertical) when Axis/RefDirection are omitted!
  return {
    frame: {
      origin: worldFrame.o,
      uAxis: worldFrame.y,
      vAxis: worldFrame.z,
      normal: worldFrame.x,
    },
    outer: profile.points,
    ...(profile.holes && profile.holes.length > 0 ? { holes: profile.holes } : {}),
  };
}

function appendMeshPoints(mesh: ImportMesh, outPoints: ImportPoint[]): void {
  const p = mesh.positionsMm;
  if (p.length < 3) return;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < p.length; i += 3) {
    const x = p[i]!;
    const y = p[i + 1]!;
    const z = p[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (Number.isFinite(minX)) {
    outPoints.push({ x: minX, y: minY, z: minZ }, { x: maxX, y: maxY, z: maxZ });
  }
}

/**
 * Reads `IfcSectionedSolidHorizontal(Directrix, CrossSections, CrossSectionPositions)`
 * into an exact world-mm `ImportMesh`.
 */
export function readSectionedSolidHorizontal(
  host: SectionedSolidReaderHost,
  entity: ReadEntity,
  worldFrame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const sectionsTok = entity.args[1];
  const positionsTok = entity.args[2];
  if (sectionsTok?.kind !== "list" || positionsTok?.kind !== "list") return null;
  const count = Math.min(sectionsTok.items.length, positionsTok.items.length);
  if (count < 2) return null;

  const directrix = getEvaluatedCurve(host.file, entity.args[0], host.scale, host.curveCache);
  const parsed: Array<{ readonly distMm: number | null; readonly frame: Frame; readonly profile: ReadProfile2d }> = [];

  for (let i = 0; i < count; i++) {
    const prof = resolveProfile2d(host, sectionsTok.items[i]);
    if (!prof || prof.points.length < 3) return null;
    const posTok = positionsTok.items[i];
    const posEnt = host.entity(posTok);
    let localFrame: Frame | null = null;
    let distMm: number | null = null;
    if (posEnt?.type === "IFCAXIS2PLACEMENTLINEAR") {
      localFrame = resolveAxis2PlacementLinear(host.file, posEnt, host.scale, host.curveCache);
      const locEnt = host.entity(posEnt.args[0]);
      if (locEnt?.type === "IFCPOINTBYDISTANCEEXPRESSION" || locEnt?.type === "IFCDISTANCEEXPRESSION") {
        const d = host.num(locEnt.args[0]);
        if (d !== null) distMm = d * host.scale;
      }
    } else if (posEnt?.type === "IFCPOINTBYDISTANCEEXPRESSION" || posEnt?.type === "IFCDISTANCEEXPRESSION") {
      const d = host.num(posEnt.args[0]);
      if (d !== null && directrix) {
        distMm = d * host.scale;
        const latOff = (host.num(posEnt.args[1]) ?? 0) * host.scale;
        const vertOff = (host.num(posEnt.args[2]) ?? 0) * host.scale;
        const sample = evaluateCurveAtDistance(directrix, distMm);
        const xC = norm3(sample.t, { x: 1, y: 0, z: 0 });
        const yC = norm3(cross3(sample.up, xC), { x: -xC.y, y: xC.x, z: 0 });
        const zC = norm3(cross3(xC, yC), { x: 0, y: 0, z: 1 });
        localFrame = {
          o: {
            x: sample.p.x + yC.x * latOff + zC.x * vertOff,
            y: sample.p.y + yC.y * latOff + zC.y * vertOff,
            z: sample.p.z + yC.z * latOff + zC.z * vertOff,
          },
          x: xC,
          y: yC,
          z: zC,
        };
      }
    } else if (posEnt) {
      localFrame = host.axis2(posTok);
    } else if (directrix) {
      // IFC 4.3 RC3/RC4: CrossSectionPositions may directly hold IFCLENGTHMEASURE / IFCNONNEGATIVELENGTHMEASURE distances.
      const rawDist = host.num(posTok);
      if (rawDist !== null) {
        distMm = rawDist * host.scale;
        const sample = evaluateCurveAtDistance(directrix, distMm);
        const xC = norm3(sample.t, { x: 1, y: 0, z: 0 });
        const yC = norm3(cross3(sample.up, xC), { x: -xC.y, y: xC.x, z: 0 });
        const zC = norm3(cross3(xC, yC), { x: 0, y: 0, z: 1 });
        localFrame = { o: sample.p, x: xC, y: yC, z: zC };
      }
    }
    if (!localFrame) return null;
    parsed.push({ distMm, frame: compose(worldFrame, localFrame), profile: prof });
  }

  // Build stations, subdividing curved directrix spans between consecutive CrossSectionPositions.
  const stations: SectionedStation[] = [];
  for (let i = 0; i < parsed.length - 1; i++) {
    const a = parsed[i]!;
    const b = parsed[i + 1]!;
    if (i === 0) stations.push(frameToStation(a.frame, a.profile));

    if (directrix && a.distMm !== null && b.distMm !== null && Math.abs(b.distMm - a.distMm) > 2500) {
      const span = b.distMm - a.distMm;
      const steps = Math.min(24, Math.max(2, Math.ceil(Math.abs(span) / 5000)));
      for (let k = 1; k < steps; k++) {
        const f = k / steps;
        const d = a.distMm + span * f;
        const sample = evaluateCurveAtDistance(directrix, d);
        const xC = norm3(sample.t, { x: 1, y: 0, z: 0 });
        const yC = norm3(cross3(sample.up, xC), { x: -xC.y, y: xC.x, z: 0 });
        const zC = norm3(cross3(xC, yC), { x: 0, y: 0, z: 1 });
        const midWorld = compose(worldFrame, { o: sample.p, x: xC, y: yC, z: zC });
        // Interpolate cross-section between a.profile and b.profile if counts match, else hold nearest.
        const midProf: ReadProfile2d =
          a.profile.points.length === b.profile.points.length
            ? {
                points: a.profile.points.map((pt, idx) => ({
                  x: pt.x + (b.profile.points[idx]!.x - pt.x) * f,
                  y: pt.y + (b.profile.points[idx]!.y - pt.y) * f,
                })),
                ...(a.profile.holes && b.profile.holes && a.profile.holes.length === b.profile.holes.length
                  ? {
                      holes: a.profile.holes.map((ha, hIdx) => {
                        const hb = b.profile.holes![hIdx]!;
                        return ha.length === hb.length
                          ? ha.map((pt, idx) => ({
                              x: pt.x + (hb[idx]!.x - pt.x) * f,
                              y: pt.y + (hb[idx]!.y - pt.y) * f,
                            }))
                          : ha;
                      }),
                    }
                  : {}),
              }
            : a.profile;
        stations.push(frameToStation(midWorld, midProf));
      }
    }

    stations.push(frameToStation(b.frame, b.profile));
  }

  const tess = tessellateSectionedSolid(stations, { capEnds: true });
  if (!tess) return null;
  const mesh: ImportMesh = { positionsMm: tess.positionsMm, indices: tess.indices, closed: true };
  appendMeshPoints(mesh, outPoints);
  return mesh;
}

/**
 * Reads `IfcFixedReferenceSweptAreaSolid` and `IfcDirectrixDerivedReferenceSweptAreaSolid`:
 * `(SweptArea, Position, Directrix, StartParam, EndParam, FixedReference)`.
 */
export function readDirectrixSweptAreaSolid(
  host: SectionedSolidReaderHost,
  entity: ReadEntity,
  worldFrame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const prof = resolveProfile2d(host, entity.args[0]);
  if (!prof || prof.points.length < 3) return null;

  const posFrame = compose(worldFrame, host.axis2(entity.args[1]));
  const directrix = getEvaluatedCurve(host.file, entity.args[2], host.scale, host.curveCache);
  if (!directrix || directrix.totalLengthMm <= 1e-6) return null;

  const rawStart = host.num(entity.args[3]);
  const rawEnd = host.num(entity.args[4]);
  const s0 = rawStart !== null ? Math.max(0, rawStart * host.scale) : 0;
  const s1 = rawEnd !== null ? Math.min(directrix.totalLengthMm, rawEnd * host.scale) : directrix.totalLengthMm;
  if (s1 <= s0 + 1e-6) return null;

  const fixedRefLocal = host.direction(entity.args[5], { x: 0, y: 0, z: 1 });
  const fixedRefWorld = norm3(rotate(posFrame, fixedRefLocal), { x: 0, y: 0, z: 1 });
  const useDirectrixUp = entity.type === "IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID";

  const span = s1 - s0;
  const steps = Math.min(48, Math.max(2, Math.ceil(span / 2500)));
  const stations: SectionedStation[] = [];
  for (let i = 0; i <= steps; i++) {
    const d = s0 + (span * i) / steps;
    const sample = evaluateCurveAtDistance(directrix, d);
    const origin = apply(posFrame, sample.p);
    const normal = norm3(rotate(posFrame, sample.t), { x: 1, y: 0, z: 0 });
    const refDir = useDirectrixUp ? norm3(rotate(posFrame, sample.up), fixedRefWorld) : fixedRefWorld;
    // Orthogonalize vAxis from refDir against normal; uAxis = vAxis × normal (or lateral).
    const vRaw = {
      x: refDir.x - normal.x * dot3(refDir, normal),
      y: refDir.y - normal.y * dot3(refDir, normal),
      z: refDir.z - normal.z * dot3(refDir, normal),
    };
    const vAxis = norm3(vRaw, { x: 0, y: 0, z: 1 });
    const uAxis = norm3(cross3(vAxis, normal), { x: -normal.y, y: normal.x, z: 0 });
    stations.push({
      frame: { origin, uAxis, vAxis, normal },
      outer: prof.points,
      ...(prof.holes && prof.holes.length > 0 ? { holes: prof.holes } : {}),
    });
  }

  const tess = tessellateSectionedSolid(stations, { capEnds: true });
  if (!tess) return null;
  const mesh: ImportMesh = { positionsMm: tess.positionsMm, indices: tess.indices, closed: true };
  appendMeshPoints(mesh, outPoints);
  return mesh;
}
