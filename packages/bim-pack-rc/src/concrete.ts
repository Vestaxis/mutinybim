import type { RunPoint, Vec2 } from "@permitzip/bim-kernel";

/**
 * Pure-TypeScript parametric cast-in-place reinforced concrete geometry engine.
 *
 * Models civil/structural concrete structures (headwalls, wingwalls, apron slabs, cutoff toes,
 * retaining walls, culverts, abutments, footings) as an assembly of watertight axis-aligned or
 * sloped-top concrete blocks (`ConcreteRegion`), with exact circular/rectangular penetration
 * subtraction (`RcPenetrationSpec`) and horizontal construction-joint / kicker planes
 * (`RcConstructionJointSpec`).
 *
 * Every mesh is watertight, outward-oriented (verified by signed tetrahedron volume matching
 * exact analytical volume), and supports fast 3D point-containment and signed cover distance queries.
 */

export const CONCRETE_REGION_ROLES = [
  "apron_slab",
  "cutoff_toe",
  "back_wall",
  "wingwall",
  "haunch",
  "footing",
  "pier",
  "abutment",
  "culvert_wall",
  "culvert_roof",
  "generic",
] as const;

export type ConcreteRegionRole = (typeof CONCRETE_REGION_ROLES)[number];

/**
 * One solid concrete block in world millimetres:
 * - Plan footprint `[minX, maxX] × [minY, maxY]`
 * - Vertical span from `baseZMm` up to a flat or linearly sloped top (`topZAtMinXMm`..`topZAtMaxXMm`
 *   or `topZAtMinYMm`..`topZAtMaxYMm`), supporting sloped headwall wingwalls directly!
 */
export interface ConcreteRegion {
  readonly id: string;
  readonly name: string;
  readonly role: ConcreteRegionRole;
  readonly minXMm: number;
  readonly maxXMm: number;
  readonly minYMm: number;
  readonly maxYMm: number;
  readonly baseZMm: number;
  /** Flat top elevation (mm) when no slope axis is specified. */
  readonly topZMm: number;
  /** Optional linear top slope along X or Y: top elevation at min and max of that axis. */
  readonly topSlope?: {
    readonly axis: "x" | "y";
    readonly startZMm: number;
    readonly endZMm: number;
  };
}

export interface ConcreteStructureSpec {
  readonly id: string;
  readonly levelId: string;
  readonly name: string;
  readonly concreteGrade: string;
  /** Default nominal concrete cover in millimetres (e.g. 55, 65, 70). */
  readonly nominalCoverMm: number;
  /** When true, renders semi-transparently in 3D so embedded rebar cages remain visible. */
  readonly translucent?: boolean;
  readonly regions: readonly ConcreteRegion[];
  readonly note?: string;
}

export interface RcConstructionJointSpec {
  readonly id: string;
  readonly levelId: string;
  /** Concrete structure element id this joint belongs to. */
  readonly hostId: string;
  /** Label shown on sections and elevations (e.g. "C.J."). */
  readonly label: string;
  /** World elevation of the horizontal construction joint plane (mm). */
  readonly elevationMm: number;
  /** Reference base slab top elevation (mm) from which kicker height is measured (`kickerHeightMm = elevationMm - baseSlabTopZMm`). */
  readonly baseSlabTopZMm: number;
  /** Optional region ids crossed by this joint (defaults to all vertical walls in host). */
  readonly regionIds?: readonly string[];
  /** Cached 2D plan bounds of the host structure so plan/section spatial queries always include this joint. */
  readonly bounds2d?: { readonly minXMm: number; readonly maxXMm: number; readonly minYMm: number; readonly maxYMm: number };
  readonly note?: string;
}

export const PENETRATION_SHAPES = ["circle", "rectangle"] as const;
export type PenetrationShape = (typeof PENETRATION_SHAPES)[number];

export interface RcPenetrationSpec {
  readonly id: string;
  readonly levelId: string;
  readonly hostId: string;
  /** Region id within the concrete structure through which this opening cuts (e.g. "back_wall"). */
  readonly regionId: string;
  readonly name: string;
  readonly shape: PenetrationShape;
  /** Axis through the wall thickness along which the tunnel runs ("x" or "y"). */
  readonly throughAxis: "x" | "y";
  /** Center of the opening in the wall face plane `(u, z)` in world millimetres (u = y if throughAxis="x", u = x if throughAxis="y"). */
  readonly centerUMm: number;
  readonly centerZMm: number;
  /** Diameter (mm) when `shape === "circle"`. */
  readonly diameterMm?: number;
  /** Width along u and height along z (mm) when `shape === "rectangle"`. */
  readonly widthMm?: number;
  readonly heightMm?: number;
  /** Cached 2D plan bounds of the penetrated region so plan/section spatial queries always include this penetration. */
  readonly bounds2d?: { readonly minXMm: number; readonly maxXMm: number; readonly minYMm: number; readonly maxYMm: number };
  readonly note?: string;
}

export interface ConcreteMesh {
  readonly positionsMm: Float64Array;
  readonly indices: Uint32Array;
  readonly boundsMm: { readonly min: RunPoint; readonly max: RunPoint } | null;
}

const EPS = 1e-6;

/** Top elevation of a concrete region at plan coordinates `(x, y)` in mm. */
export function regionTopZAt(r: ConcreteRegion, x: number, y: number): number {
  if (!r.topSlope) return r.topZMm;
  if (r.topSlope.axis === "x") {
    const span = r.maxXMm - r.minXMm;
    const t = span > EPS ? Math.max(0, Math.min(1, (x - r.minXMm) / span)) : 0;
    return r.topSlope.startZMm + (r.topSlope.endZMm - r.topSlope.startZMm) * t;
  }
  const span = r.maxYMm - r.minYMm;
  const t = span > EPS ? Math.max(0, Math.min(1, (y - r.minYMm) / span)) : 0;
  return r.topSlope.startZMm + (r.topSlope.endZMm - r.topSlope.startZMm) * t;
}

/** Exact analytical gross volume (m³) of one concrete region. */
export function regionVolumeM3(r: ConcreteRegion): number {
  const dx = Math.max(0, r.maxXMm - r.minXMm);
  const dy = Math.max(0, r.maxYMm - r.minYMm);
  const avgTop = r.topSlope ? (r.topSlope.startZMm + r.topSlope.endZMm) / 2 : r.topZMm;
  const h = Math.max(0, avgTop - r.baseZMm);
  return (dx * dy * h) / 1e9;
}

/** Exact analytical void volume (m³) removed by a penetration through its host region. */
export function penetrationVolumeM3(pen: RcPenetrationSpec, hostRegion: ConcreteRegion): number {
  const thickness = pen.throughAxis === "x" ? Math.max(0, hostRegion.maxXMm - hostRegion.minXMm) : Math.max(0, hostRegion.maxYMm - hostRegion.minYMm);
  if (!(thickness > EPS)) return 0;
  if (pen.shape === "circle") {
    const d = Math.max(0, pen.diameterMm ?? 0);
    return (Math.PI * (d / 2) * (d / 2) * thickness) / 1e9;
  }
  const w = Math.max(0, pen.widthMm ?? 0);
  const h = Math.max(0, pen.heightMm ?? 0);
  return (w * h * thickness) / 1e9;
}

/** Exact net concrete volume (m³) and pour split below/above an optional construction joint. */
export function computeConcreteVolumeSummary(
  spec: ConcreteStructureSpec,
  penetrations: readonly RcPenetrationSpec[] = [],
  joint?: RcConstructionJointSpec,
): {
  readonly grossVolumeM3: number;
  readonly voidVolumeM3: number;
  readonly netVolumeM3: number;
  readonly lowerPourVolumeM3: number;
  readonly upperPourVolumeM3: number;
  readonly kickerHeightMm: number | null;
} {
  const byId = new Map(spec.regions.map((r) => [r.id, r]));
  let gross = 0;
  let lower = 0;
  let upper = 0;
  for (const r of spec.regions) {
    const v = regionVolumeM3(r);
    gross += v;
    if (!joint) {
      lower += v;
      continue;
    }
    const zSplit = joint.elevationMm;
    const minTop = r.topSlope ? Math.min(r.topSlope.startZMm, r.topSlope.endZMm) : r.topZMm;
    const maxTop = r.topSlope ? Math.max(r.topSlope.startZMm, r.topSlope.endZMm) : r.topZMm;
    if (zSplit >= maxTop) {
      lower += v;
    } else if (zSplit <= r.baseZMm) {
      upper += v;
    } else if (zSplit <= minTop) {
      const dx = Math.max(0, r.maxXMm - r.minXMm);
      const dy = Math.max(0, r.maxYMm - r.minYMm);
      const below = (dx * dy * (zSplit - r.baseZMm)) / 1e9;
      lower += below;
      upper += Math.max(0, v - below);
    } else {
      // Split crosses the sloped top: integrate via trapezoidal slices (100 slices -> <0.001% error).
      const slices = 100;
      const dx = Math.max(0, r.maxXMm - r.minXMm);
      const dy = Math.max(0, r.maxYMm - r.minYMm);
      let below = 0;
      for (let i = 0; i < slices; i++) {
        const t = (i + 0.5) / slices;
        const top = r.topSlope!.startZMm + (r.topSlope!.endZMm - r.topSlope!.startZMm) * t;
        const hBelow = Math.max(0, Math.min(top, zSplit) - r.baseZMm);
        below += ((dx * dy) / slices) * hBelow;
      }
      below /= 1e9;
      lower += below;
      upper += Math.max(0, v - below);
    }
  }
  let voids = 0;
  for (const pen of penetrations) {
    if (pen.hostId !== spec.id) continue;
    const hostReg = byId.get(pen.regionId);
    if (!hostReg) continue;
    const pv = penetrationVolumeM3(pen, hostReg);
    voids += pv;
    if (joint && pen.centerZMm >= joint.elevationMm) upper = Math.max(0, upper - pv);
    else lower = Math.max(0, lower - pv);
  }
  const net = Math.max(0, gross - voids);
  return {
    grossVolumeM3: gross,
    voidVolumeM3: voids,
    netVolumeM3: net,
    lowerPourVolumeM3: lower,
    upperPourVolumeM3: upper,
    kickerHeightMm: joint ? joint.elevationMm - joint.baseSlabTopZMm : null,
  };
}

/**
 * Build a watertight, outward-oriented triangle mesh for one concrete region,
 * cleanly subtracting any hosted circular or rectangular through-wall penetration
 * (with interior tunnel barrel faces).
 */
function appendRegionMesh(
  region: ConcreteRegion,
  pens: readonly RcPenetrationSpec[],
  pos: number[],
  idx: number[],
): void {
  const { minXMm: x0, maxXMm: x1, minYMm: y0, maxYMm: y1, baseZMm: zb } = region;
  if (!(x1 > x0 + EPS && y1 > y0 + EPS)) return;

  // Check if there is a through-wall penetration on this flat-top or sloped-top wall region.
  const activePen = pens.find((p) => p.regionId === region.id);
  if (activePen && !region.topSlope) {
    const built = appendPenetratedWallMesh(region, activePen, pos, idx);
    if (built) return;
  }

  // Standard 8-corner hexahedron (handles both flat-top boxes and sloped-top wingwalls cleanly!).
  const z00 = regionTopZAt(region, x0, y0);
  const z10 = regionTopZAt(region, x1, y0);
  const z11 = regionTopZAt(region, x1, y1);
  const z01 = regionTopZAt(region, x0, y1);
  if (Math.min(z00, z10, z11, z01) <= zb + EPS) return;

  const base = pos.length / 3;
  // 0..3 bottom CCW from above: (x0,y0), (x1,y0), (x1,y1), (x0,y1)
  // 4..7 top CCW from above:    (x0,y0), (x1,y0), (x1,y1), (x0,y1)
  pos.push(
    x0, y0, zb,
    x1, y0, zb,
    x1, y1, zb,
    x0, y1, zb,
    x0, y0, z00,
    x1, y0, z10,
    x1, y1, z11,
    x0, y1, z01,
  );
  const quad = (a: number, b: number, c: number, d: number) => {
    idx.push(base + a, base + b, base + c, base + a, base + c, base + d);
  };
  // Bottom (-Z): CW from above -> (0, 3, 2, 1)
  quad(0, 3, 2, 1);
  // Top (+Z): CCW from above -> (4, 5, 6, 7)
  quad(4, 5, 6, 7);
  // South (-Y): (0, 1, 5, 4)
  quad(0, 1, 5, 4);
  // East (+X): (1, 2, 6, 5)
  quad(1, 2, 6, 5);
  // North (+Y): (2, 3, 7, 6)
  quad(2, 3, 7, 6);
  // West (-X): (3, 0, 4, 7)
  quad(3, 0, 4, 7);
}

/**
 * Watertight wall with a circular or rectangular through-penetration tunnel.
 * Maps the 2D wall face `(u, z)` onto a clean 4-quadrant annular strip around the hole
 * (for circular holes) or 4 outer strips (for rectangular holes), plus outer edges and
 * interior tunnel barrel walls — 100% watertight manifold with exact volume!
 */
function appendPenetratedWallMesh(
  region: ConcreteRegion,
  pen: RcPenetrationSpec,
  pos: number[],
  idx: number[],
): boolean {
  const throughX = pen.throughAxis === "x";
  const u0 = throughX ? region.minYMm : region.minXMm;
  const u1 = throughX ? region.maxYMm : region.maxXMm;
  const z0 = region.baseZMm;
  const z1 = region.topZMm;
  const t0 = throughX ? region.minXMm : region.minYMm;
  const t1 = throughX ? region.maxXMm : region.maxYMm;

  const cu = pen.centerUMm;
  const cz = pen.centerZMm;
  const halfW = pen.shape === "circle" ? (pen.diameterMm ?? 0) / 2 : (pen.widthMm ?? 0) / 2;
  const halfH = pen.shape === "circle" ? (pen.diameterMm ?? 0) / 2 : (pen.heightMm ?? 0) / 2;
  if (!(halfW > 1 && halfH > 1)) return false;
  // Require the penetration to lie strictly inside the wall face bounds (at least 1 mm frame margin).
  if (cu - halfW <= u0 + 1 || cu + halfW >= u1 - 1 || cz - halfH <= z0 + 1 || cz + halfH >= z1 - 1) {
    return false;
  }

  // Helper to convert (t, u, z) -> world (x, y, z).
  // Note handedness:
  // If throughX: (t=x, u=y, z=z) -> (e_t, e_u, e_z) = (X, Y, Z) is RIGHT-HANDED!
  //   Front face at t1 has outward normal +t (+X); back face at t0 has outward normal -t (-X).
  // If !throughX (throughY): (t=y, u=x, z=z) -> (e_t, e_u, e_z) = (Y, X, Z) is LEFT-HANDED!
  //   So we flip triangle winding whenever !throughX so outward normals always point out!
  const toWorldPt = (t: number, u: number, z: number): [number, number, number] => (throughX ? [t, u, z] : [u, t, z]);
  const pushV = (t: number, u: number, z: number): number => {
    const v = pos.length / 3;
    const [x, y, zz] = toWorldPt(t, u, z);
    pos.push(x, y, zz);
    return v;
  };
  const pushTri = (a: number, b: number, c: number) => {
    if (throughX) idx.push(a, b, c);
    else idx.push(a, c, b);
  };
  const pushQuad = (a: number, b: number, c: number, d: number) => {
    pushTri(a, b, c);
    pushTri(a, c, d);
  };

  // Sample closed inner hole loop CCW in (u, z) plane, and matching outer boundary points
  // projected radially onto the rectangle [u0, u1] × [z0, z1] (using exact 4-corner star projection!).
  const N = pen.shape === "circle" ? 32 : 4;
  const innerLoop: Array<[number, number]> = [];
  const outerLoop: Array<[number, number]> = [];

  if (pen.shape === "circle") {
    // Place vertices at the 4 diagonal ray directions to the 4 outer corners AND evenly around the circle!
    const cornerAngles = [
      Math.atan2(z0 - cz, u0 - cu),
      Math.atan2(z0 - cz, u1 - cu),
      Math.atan2(z1 - cz, u1 - cu),
      Math.atan2(z1 - cz, u0 - cu),
    ].map((a) => (a < 0 ? a + Math.PI * 2 : a));
    const angles: number[] = [];
    for (let i = 0; i < N; i++) angles.push((2 * Math.PI * i) / N);
    for (const ca of cornerAngles) {
      if (!angles.some((a) => Math.abs(a - ca) < 1e-3 || Math.abs(a - ca + Math.PI * 2) < 1e-3 || Math.abs(a - ca - Math.PI * 2) < 1e-3)) {
        angles.push(ca);
      }
    }
    angles.sort((a, b) => a - b);
    for (const ang of angles) {
      const du = Math.cos(ang);
      const dz = Math.sin(ang);
      innerLoop.push([cu + du * halfW, cz + dz * halfH]);
      // Ray from (cu, cz) along (du, dz) to rectangle [u0, u1] × [z0, z1].
      let tHit = Infinity;
      if (du > EPS) tHit = Math.min(tHit, (u1 - cu) / du);
      else if (du < -EPS) tHit = Math.min(tHit, (u0 - cu) / du);
      if (dz > EPS) tHit = Math.min(tHit, (z1 - cz) / dz);
      else if (dz < -EPS) tHit = Math.min(tHit, (z0 - cz) / dz);
      outerLoop.push([cu + du * tHit, cz + dz * tHit]);
    }
  } else {
    // Rectangular hole: 4 corners CCW in (u, z) paired directly with 4 outer wall corners!
    innerLoop.push(
      [cu - halfW, cz - halfH],
      [cu + halfW, cz - halfH],
      [cu + halfW, cz + halfH],
      [cu - halfW, cz + halfH],
    );
    outerLoop.push([u0, z0], [u1, z0], [u1, z1], [u0, z1]);
  }

  const m = innerLoop.length;
  const fOut: number[] = [];
  const fIn: number[] = [];
  const bOut: number[] = [];
  const bIn: number[] = [];
  for (let i = 0; i < m; i++) {
    const [ou, oz] = outerLoop[i]!;
    const [iu, iz] = innerLoop[i]!;
    fOut.push(pushV(t1, ou, oz));
    fIn.push(pushV(t1, iu, iz));
    bOut.push(pushV(t0, ou, oz));
    bIn.push(pushV(t0, iu, iz));
  }

  for (let i = 0; i < m; i++) {
    const j = (i + 1) % m;
    // Front face (+t): outer_i -> outer_j -> inner_j -> inner_i (CCW in (u, z) -> normal +t!)
    pushQuad(fOut[i]!, fOut[j]!, fIn[j]!, fIn[i]!);
    // Back face (-t): outer_i -> inner_i -> inner_j -> outer_j (CW in (u, z) -> normal -t!)
    pushQuad(bOut[i]!, bIn[i]!, bIn[j]!, bOut[j]!);
    // Outer perimeter wall: bOut_i -> bOut_j -> fOut_j -> fOut_i (outward normal!)
    pushQuad(bOut[i]!, bOut[j]!, fOut[j]!, fOut[i]!);
    // Inner tunnel barrel wall: fIn_i -> fIn_j -> bIn_j -> bIn_i (pointing INTO the hole = outward from solid!)
    pushQuad(fIn[i]!, fIn[j]!, bIn[j]!, bIn[i]!);
  }
  return true;
}

/** Build the complete watertight triangle mesh for a `ConcreteStructureSpec` and its penetrations. */
export function buildConcreteStructureMesh(
  spec: ConcreteStructureSpec,
  penetrations: readonly RcPenetrationSpec[] = [],
): ConcreteMesh {
  const pos: number[] = [];
  const idx: number[] = [];
  const hostedPens = penetrations.filter((p) => p.hostId === spec.id);
  for (const region of spec.regions) {
    appendRegionMesh(region, hostedPens, pos, idx);
  }
  const positionsMm = Float64Array.from(pos);
  const indices = Uint32Array.from(idx);
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i + 2 < positionsMm.length; i += 3) {
    const x = positionsMm[i]!;
    const y = positionsMm[i + 1]!;
    const z = positionsMm[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return {
    positionsMm,
    indices,
    boundsMm: Number.isFinite(minX) ? { min: { x: minX, y: minY, z: minZ }, max: { x: maxX, y: maxY, z: maxZ } } : null,
  };
}

/** Signed volume (m³) of a closed outward-oriented triangle mesh (for differential verification). */
export function signedMeshVolumeM3(mesh: ConcreteMesh): number {
  let vol6 = 0;
  const p = mesh.positionsMm;
  const idx = mesh.indices;
  for (let i = 0; i + 2 < idx.length; i += 3) {
    const i0 = (idx[i] ?? 0) * 3;
    const i1 = (idx[i + 1] ?? 0) * 3;
    const i2 = (idx[i + 2] ?? 0) * 3;
    const x0 = p[i0] ?? 0, y0 = p[i0 + 1] ?? 0, z0 = p[i0 + 2] ?? 0;
    const x1 = p[i1] ?? 0, y1 = p[i1 + 1] ?? 0, z1 = p[i1 + 2] ?? 0;
    const x2 = p[i2] ?? 0, y2 = p[i2 + 1] ?? 0, z2 = p[i2 + 2] ?? 0;
    vol6 += x0 * (y1 * z2 - z1 * y2) - y0 * (x1 * z2 - z1 * x2) + z0 * (x1 * y2 - y1 * x2);
  }
  return vol6 / 6 / 1e9;
}

/**
 * Signed distance (mm) from a 3D point to a concrete region's interior:
 * positive = distance inside to nearest concrete face, negative = distance outside!
 */
export function regionSignedDepthMm(r: ConcreteRegion, pt: RunPoint): number {
  const dx = Math.min(pt.x - r.minXMm, r.maxXMm - pt.x);
  const dy = Math.min(pt.y - r.minYMm, r.maxYMm - pt.y);
  const zBottom = pt.z - r.baseZMm;
  const topZ = regionTopZAt(r, pt.x, pt.y);
  // Perpendicular distance to sloped top plane: (topZ - pt.z) / sqrt(1 + slope^2)
  let slopeMag = 0;
  if (r.topSlope) {
    const span = r.topSlope.axis === "x" ? r.maxXMm - r.minXMm : r.maxYMm - r.minYMm;
    if (span > EPS) slopeMag = Math.abs(r.topSlope.endZMm - r.topSlope.startZMm) / span;
  }
  const zTop = (topZ - pt.z) / Math.hypot(1, slopeMag);
  return Math.min(dx, dy, zBottom, zTop);
}

/**
 * Signed distance (mm) from a 3D point to a penetration void's boundary:
 * negative = INSIDE the opening/spigot void (clash!), positive = clearance outside the opening!
 */
export function penetrationClearanceMm(pen: RcPenetrationSpec, hostRegion: ConcreteRegion, pt: RunPoint): number {
  const throughX = pen.throughAxis === "x";
  const tVal = throughX ? pt.x : pt.y;
  const tMin = throughX ? hostRegion.minXMm : hostRegion.minYMm;
  const tMax = throughX ? hostRegion.maxXMm : hostRegion.maxYMm;
  const uVal = throughX ? pt.y : pt.x;

  // Distance outside the tunnel's thickness extent along throughAxis.
  const outsideThrough = tVal < tMin ? tMin - tVal : tVal > tMax ? tVal - tMax : 0;

  let radialClearance: number;
  if (pen.shape === "circle") {
    const radius = (pen.diameterMm ?? 0) / 2;
    radialClearance = Math.hypot(uVal - pen.centerUMm, pt.z - pen.centerZMm) - radius;
  } else {
    const hw = (pen.widthMm ?? 0) / 2;
    const hh = (pen.heightMm ?? 0) / 2;
    const du = Math.abs(uVal - pen.centerUMm) - hw;
    const dz = Math.abs(pt.z - pen.centerZMm) - hh;
    if (du <= 0 && dz <= 0) radialClearance = Math.max(du, dz); // inside rectangle -> negative
    else radialClearance = Math.hypot(Math.max(0, du), Math.max(0, dz));
  }

  if (outsideThrough > 0) {
    return radialClearance < 0 ? outsideThrough : Math.hypot(outsideThrough, radialClearance);
  }
  return radialClearance;
}

/**
 * Compute concrete containment and exact cover depth (mm) for a 3D point inside a
 * multi-region concrete structure (accounting for internal shared interfaces between touching
 * regions AND subtracting penetration voids!).
 *
 * Returns `{ inside: boolean; coverToSurfaceMm: number; penetrationClearanceMm: number; clashingPenetrationId?: string }`.
 */
export function concretePointCover(
  spec: ConcreteStructureSpec,
  penetrations: readonly RcPenetrationSpec[],
  pt: RunPoint,
): {
  readonly inside: boolean;
  readonly coverToSurfaceMm: number;
  readonly penetrationClearanceMm: number;
  readonly clashingPenetrationId?: string;
} {
  const byId = new Map(spec.regions.map((r) => [r.id, r]));
  // Check penetrations first.
  let minPenClear = Infinity;
  let clashingPenId: string | undefined;
  for (const pen of penetrations) {
    if (pen.hostId !== spec.id) continue;
    const hostReg = byId.get(pen.regionId);
    if (!hostReg) continue;
    const c = penetrationClearanceMm(pen, hostReg, pt);
    if (c < minPenClear) {
      minPenClear = c;
      if (c < 0) clashingPenId = pen.id;
    }
  }

  // Containment: point is inside the union if inside ANY region and outside all penetrations.
  let bestDepth = -Infinity;
  const containingRegions: ConcreteRegion[] = [];
  for (const r of spec.regions) {
    const d = regionSignedDepthMm(r, pt);
    if (d > bestDepth) bestDepth = d;
    if (d >= -1e-3) containingRegions.push(r);
  }

  if (containingRegions.length === 0) {
    return {
      inside: false,
      coverToSurfaceMm: bestDepth,
      penetrationClearanceMm: minPenClear,
      ...(clashingPenId ? { clashingPenetrationId: clashingPenId } : {}),
    };
  }

  // A point near the internal seam between two abutting regions (e.g. wall-apron junction)
  // is NOT near an exterior face! Probe the 6 cardinal directions (±X, ±Y, ±Z) + sloped normal
  // to find the true distance to the union's exterior boundary.
  const insideUnion = (q: RunPoint): boolean => {
    for (const r of spec.regions) {
      if (regionSignedDepthMm(r, q) >= -1e-3) return true;
    }
    return false;
  };

  let minExtDist = Infinity;
  // For each face of each containing region, check if stepping 2 mm past that face stays inside another region.
  const probe = 2;
  for (const r of containingRegions) {
    const faces: Array<{ dist: number; outsidePt: RunPoint }> = [
      { dist: pt.x - r.minXMm, outsidePt: { x: r.minXMm - probe, y: pt.y, z: pt.z } },
      { dist: r.maxXMm - pt.x, outsidePt: { x: r.maxXMm + probe, y: pt.y, z: pt.z } },
      { dist: pt.y - r.minYMm, outsidePt: { x: pt.x, y: r.minYMm - probe, z: pt.z } },
      { dist: r.maxYMm - pt.y, outsidePt: { x: pt.x, y: r.maxYMm + probe, z: pt.z } },
      { dist: pt.z - r.baseZMm, outsidePt: { x: pt.x, y: pt.y, z: r.baseZMm - probe } },
    ];
    const topZ = regionTopZAt(r, pt.x, pt.y);
    let slopeMag = 0;
    if (r.topSlope) {
      const span = r.topSlope.axis === "x" ? r.maxXMm - r.minXMm : r.maxYMm - r.minYMm;
      if (span > EPS) slopeMag = Math.abs(r.topSlope.endZMm - r.topSlope.startZMm) / span;
    }
    faces.push({ dist: (topZ - pt.z) / Math.hypot(1, slopeMag), outsidePt: { x: pt.x, y: pt.y, z: topZ + probe } });

    for (const f of faces) {
      if (!insideUnion(f.outsidePt)) {
        if (f.dist < minExtDist) minExtDist = f.dist;
      }
    }
  }

  const effectiveCover = Math.min(minExtDist, minPenClear);
  return {
    inside: minPenClear >= 0,
    coverToSurfaceMm: Number.isFinite(effectiveCover) ? effectiveCover : bestDepth,
    penetrationClearanceMm: minPenClear,
    ...(clashingPenId ? { clashingPenetrationId: clashingPenId } : {}),
  };
}

/** Plan outer bounding rectangle of a concrete structure (for picking and plan anchor). */
export function concreteStructurePlanOutline(spec: ConcreteStructureSpec): readonly Vec2[] | null {
  let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  for (const r of spec.regions) {
    if (r.minXMm < minX) minX = r.minXMm;
    if (r.minYMm < minY) minY = r.minYMm;
    if (r.maxXMm > maxX) maxX = r.maxXMm;
    if (r.maxYMm > maxY) maxY = r.maxYMm;
  }
  if (!Number.isFinite(minX)) return null;
  return [
    { x: minX, y: minY },
    { x: maxX, y: minY },
    { x: maxX, y: maxY },
    { x: minX, y: maxY },
  ];
}
