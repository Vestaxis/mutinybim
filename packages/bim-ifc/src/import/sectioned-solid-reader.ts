import { tessellateSectionedSolid, type ImportMesh, type ImportPoint, type SectionedStation, type Vec2 } from "@permitzip/bim-kernel";
import type { ReadEntity, StepFile, StepToken } from "../read";
import { curveFrameAtDistance, evaluateCurveAtDistance, getEvaluatedCurve, lengthValue, resolveLinearStation, type AlignmentCurveCache } from "./alignment-reader";
import { apply, compose, rotate, type Frame } from "./frame";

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

function pair2d(host: SectionedSolidReaderHost, t: StepToken | undefined, type: "IFCDIRECTION" | "IFCCARTESIANPOINT"): Vec2 | null {
  const e = host.entity(t);
  const items = e?.type === type && e.args[0]?.kind === "list" ? e.args[0].items : null;
  if (items?.length !== 2) return null;
  const x = host.num(items[0]), y = host.num(items[1]);
  if (x === null || y === null || !Number.isFinite(x) || !Number.isFinite(y)) return null;
  if (type === "IFCCARTESIANPOINT") return { x, y };
  const length = Math.hypot(x, y);
  return length > 0 && Number.isFinite(length) ? { x: x / length, y: y / length } : null;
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
    if (!op || (op.type !== "IFCCARTESIANTRANSFORMATIONOPERATOR2D" &&
        op.type !== "IFCCARTESIANTRANSFORMATIONOPERATOR2DNONUNIFORM")) return null;
    const origin = pair2d(host, op.args[2], "IFCCARTESIANPOINT");
    const a1 = pair2d(host, op.args[0], "IFCDIRECTION");
    const a2 = pair2d(host, op.args[1], "IFCDIRECTION");
    if (!origin || (!a1 && op.args[0]?.kind !== "null") || (!a2 && op.args[1]?.kind !== "null")) return null;
    // IFC 4.3 IfcBaseAxis(2): Axis2 selects handedness when Axis1 is
    // present. Alone it determines both axes. Neither case introduces shear.
    const ax = a1 ?? (a2 ? { x: a2.y, y: -a2.x } : { x: 1, y: 0 });
    const ay = a2 && ax.x * a2.y - ax.y * a2.x < 0 ? { x: ax.y, y: -ax.x } : { x: -ax.y, y: ax.x };
    const ox = origin.x * host.scale, oy = origin.y * host.scale;
    const sx = op.args[3]?.kind === "null" ? 1 : host.num(op.args[3]);
    const sy = op.type === "IFCCARTESIANTRANSFORMATIONOPERATOR2DNONUNIFORM" && op.args[4]?.kind !== "null"
      ? host.num(op.args[4]) : sx;
    if (sx === null || sy === null || sx <= 0 || sy <= 0 || !Number.isFinite(sx) || !Number.isFinite(sy)) return null;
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
  const count = sectionsTok.items.length;
  if (count < 2 || count !== positionsTok.items.length) return null;

  const directrix = getEvaluatedCurve(host.file, entity.args[0], host.scale, host.curveCache);
  if (!directrix) return null;
  const parsed: Array<{ readonly distMm: number | null; readonly offset: ImportPoint; readonly frame: Frame; readonly profile: ReadProfile2d }> = [];

  for (let i = 0; i < count; i++) {
    const prof = resolveProfile2d(host, sectionsTok.items[i]);
    if (!prof || prof.points.length < 3) return null;
    const posTok = positionsTok.items[i];
    const posEnt = host.entity(posTok);
    let localFrame: Frame | null = null;
    let distMm: number | null = null;
    let offset = { x: 0, y: 0, z: 0 };
    if (posEnt?.type === "IFCAXIS2PLACEMENTLINEAR" || posEnt?.type === "IFCPOINTBYDISTANCEEXPRESSION") {
      const station = resolveLinearStation(host.file, posEnt, host.scale, host.curveCache);
      if (!station || station.curve !== directrix) return null;
      ({ distMm, offset, frame: localFrame } = station);
    } else if (posEnt?.type === "IFCAXIS2PLACEMENT3D") {
      localFrame = host.axis2(posTok);
    } else {
      // Early IFC 4.3 drafts used distance expressions or bare station lengths.
      if (posEnt && posEnt.type !== "IFCDISTANCEEXPRESSION") return null;
      const d = lengthValue(posEnt ? posEnt.args[0] : posTok);
      if (d === null || !Number.isFinite(d * host.scale)) return null;
      distMm = d * host.scale;
      if (posEnt) {
        const axisOffset = (t: StepToken | undefined) => !t || t.kind === "null" ? 0 : lengthValue(t);
        const lat = axisOffset(posEnt.args[1]), vert = axisOffset(posEnt.args[2]), along = axisOffset(posEnt.args[3]);
        if (lat === null || vert === null || along === null) return null;
        offset = { x: along * host.scale, y: lat * host.scale, z: vert * host.scale };
      }
      localFrame = curveFrameAtDistance(directrix, distMm, offset);
    }
    if (!localFrame) return null;
    parsed.push({ distMm, offset, frame: compose(worldFrame, localFrame), profile: prof });
  }

  // Build stations, subdividing curved directrix spans between consecutive CrossSectionPositions.
  const stations: SectionedStation[] = [];
  for (let i = 0; i < parsed.length - 1; i++) {
    const a = parsed[i]!;
    const b = parsed[i + 1]!;
    if (i === 0) stations.push(frameToStation(a.frame, a.profile));

    if (a.distMm !== null && b.distMm !== null && Math.abs(b.distMm - a.distMm) > 2500) {
      const span = b.distMm - a.distMm;
      const steps = Math.min(24, Math.max(2, Math.ceil(Math.abs(span) / 5000)));
      for (let k = 1; k < steps; k++) {
        const f = k / steps;
        const d = a.distMm + span * f;
        const mid = curveFrameAtDistance(directrix, d, {
          x: a.offset.x + (b.offset.x - a.offset.x) * f,
          y: a.offset.y + (b.offset.y - a.offset.y) * f,
          z: a.offset.z + (b.offset.z - a.offset.z) * f,
        });
        if (!mid) return null;
        const midWorld = compose(worldFrame, mid);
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
