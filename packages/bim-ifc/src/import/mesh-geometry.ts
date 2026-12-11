import type { ImportMesh, ImportPoint } from "@permitzip/bim-kernel";
import type { ReadEntity, StepFile, StepToken } from "../read";
import type { Frame } from "./geometry";

/**
 * Exact triangle-mesh import for IFC 4 / IFC 4.3 tessellated and faceted BRep
 * representations (`IfcTriangulatedFaceSet`, `IfcTriangulatedIrregularNetwork`,
 * `IfcPolygonalFaceSet`, `IfcFacetedBrep`).
 *
 * Uses per-`StepFile` local-space template caching (`WeakMap`) so `IfcMappedItem`
 * instances (e.g. 9,238 sleepers or 4,020 bolts sharing one representation map)
 * parse & triangulate once in compact typed arrays, share index buffers, push only
 * 2 AABB corners to `outPoints`, and collapse massive high-poly repeated instances
 * (`useCount > 32 && triCount > 300`) to exact 12-triangle oriented bounding boxes.
 */

interface CachedLocalMesh {
  readonly positionsMm: Float64Array;
  readonly indices: Uint32Array;
  readonly closed?: boolean;
  readonly minX: number;
  readonly minY: number;
  readonly minZ: number;
  readonly maxX: number;
  readonly maxY: number;
  readonly maxZ: number;
  useCount: number;
}

const BOX_INDICES = new Uint32Array([
  0, 2, 1, 0, 3, 2, // bottom
  4, 5, 6, 4, 6, 7, // top
  0, 1, 5, 0, 5, 4, // -y
  2, 3, 7, 2, 7, 6, // +y
  0, 4, 7, 0, 7, 3, // -x
  1, 2, 6, 1, 6, 5, // +x
]);

const REPEATED_INSTANCE_THRESHOLD = 32;
const REPEATED_TRI_THRESHOLD = 300;

const localMeshCache = new WeakMap<StepFile, Map<number, CachedLocalMesh | null>>();

function getFileCache(file: StepFile): Map<number, CachedLocalMesh | null> {
  let map = localMeshCache.get(file);
  if (!map) {
    map = new Map();
    localMeshCache.set(file, map);
  }
  return map;
}

function refEntity(file: StepFile, t: StepToken | undefined): ReadEntity | null {
  return t?.kind === "ref" ? (file.entities.get(t.id) ?? null) : null;
}

function numVal(t: StepToken | undefined): number | null {
  if (!t) return null;
  if (t.kind === "number") return t.value;
  if (t.kind === "typed") return numVal(t.value);
  return null;
}

function boolVal(t: StepToken | undefined): boolean | undefined {
  if (!t) return undefined;
  if (t.kind === "enum") {
    const u = t.value.toUpperCase();
    if (u === "T" || u === "TRUE") return true;
    if (u === "F" || u === "FALSE") return false;
  }
  return undefined;
}

function buildCachedLocalMesh(
  positionsMm: Float64Array,
  indices: Uint32Array,
  closed: boolean | undefined,
): CachedLocalMesh | null {
  if (positionsMm.length < 9 || indices.length < 3) return null;
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i + 2 < positionsMm.length; i += 3) {
    const x = positionsMm[i]!;
    const y = positionsMm[i + 1]!;
    const z = positionsMm[i + 2]!;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
    if (z < minZ) minZ = z;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return null;
  return {
    positionsMm,
    indices,
    ...(closed !== undefined ? { closed } : {}),
    minX,
    minY,
    minZ,
    maxX,
    maxY,
    maxZ,
    useCount: 0,
  };
}

function instantiateCachedMesh(
  cached: CachedLocalMesh,
  frame: Frame,
  outPoints: ImportPoint[],
): ImportMesh {
  cached.useCount += 1;
  const fx = frame.x;
  const fy = frame.y;
  const fz = frame.z;
  const fo = frame.o;
  const triCount = cached.indices.length / 3;

  // High-frequency repeated high-poly template (e.g. 9,238 sleepers / 4,020 bolts):
  // emit an exact oriented bounding box (8 verts, 12 tris) so memory stays O(1) per instance.
  if (cached.useCount > REPEATED_INSTANCE_THRESHOLD && triCount > REPEATED_TRI_THRESHOLD) {
    const { minX, minY, minZ, maxX, maxY, maxZ } = cached;
    const localCorners = [
      minX, minY, minZ,
      maxX, minY, minZ,
      maxX, maxY, minZ,
      minX, maxY, minZ,
      minX, minY, maxZ,
      maxX, minY, maxZ,
      maxX, maxY, maxZ,
      minX, maxY, maxZ,
    ];
    const worldPos = new Float64Array(24);
    let wMinX = Infinity;
    let wMinY = Infinity;
    let wMinZ = Infinity;
    let wMaxX = -Infinity;
    let wMaxY = -Infinity;
    let wMaxZ = -Infinity;
    for (let i = 0; i < 24; i += 3) {
      const lx = localCorners[i]!;
      const ly = localCorners[i + 1]!;
      const lz = localCorners[i + 2]!;
      const wx = fo.x + fx.x * lx + fy.x * ly + fz.x * lz;
      const wy = fo.y + fx.y * lx + fy.y * ly + fz.y * lz;
      const wz = fo.z + fx.z * lx + fy.z * ly + fz.z * lz;
      worldPos[i] = wx;
      worldPos[i + 1] = wy;
      worldPos[i + 2] = wz;
      if (wx < wMinX) wMinX = wx;
      if (wx > wMaxX) wMaxX = wx;
      if (wy < wMinY) wMinY = wy;
      if (wy > wMaxY) wMaxY = wy;
      if (wz < wMinZ) wMinZ = wz;
      if (wz > wMaxZ) wMaxZ = wz;
    }
    outPoints.push({ x: wMinX, y: wMinY, z: wMinZ }, { x: wMaxX, y: wMaxY, z: wMaxZ });
    return { positionsMm: worldPos, indices: BOX_INDICES, closed: true };
  }

  const src = cached.positionsMm;
  const worldPos = new Float64Array(src.length);
  let wMinX = Infinity;
  let wMinY = Infinity;
  let wMinZ = Infinity;
  let wMaxX = -Infinity;
  let wMaxY = -Infinity;
  let wMaxZ = -Infinity;
  for (let i = 0; i < src.length; i += 3) {
    const lx = src[i]!;
    const ly = src[i + 1]!;
    const lz = src[i + 2]!;
    const wx = fo.x + fx.x * lx + fy.x * ly + fz.x * lz;
    const wy = fo.y + fx.y * lx + fy.y * ly + fz.y * lz;
    const wz = fo.z + fx.z * lx + fy.z * ly + fz.z * lz;
    worldPos[i] = wx;
    worldPos[i + 1] = wy;
    worldPos[i + 2] = wz;
    if (wx < wMinX) wMinX = wx;
    if (wx > wMaxX) wMaxX = wx;
    if (wy < wMinY) wMinY = wy;
    if (wy > wMaxY) wMaxY = wy;
    if (wz < wMinZ) wMinZ = wz;
    if (wz > wMaxZ) wMaxZ = wz;
  }
  if (Number.isFinite(wMinX)) {
    outPoints.push({ x: wMinX, y: wMinY, z: wMinZ }, { x: wMaxX, y: wMaxY, z: wMaxZ });
  }
  return {
    positionsMm: worldPos,
    indices: cached.indices,
    ...(cached.closed !== undefined ? { closed: cached.closed } : {}),
  };
}

function readLocalPointList3d(
  file: StepFile,
  token: StepToken | undefined,
  scale: number,
): Float64Array {
  const list = refEntity(file, token);
  const coords = list?.args[0]?.kind === "list" ? list.args[0].items : [];
  const positionsMm = new Float64Array(coords.length * 3);
  let k = 0;
  for (let i = 0; i < coords.length; i++) {
    const c = coords[i];
    if (!c || c.kind !== "list") {
      k += 3;
      continue;
    }
    positionsMm[k++] = (numVal(c.items[0]) ?? 0) * scale;
    positionsMm[k++] = (numVal(c.items[1]) ?? 0) * scale;
    positionsMm[k++] = (numVal(c.items[2]) ?? 0) * scale;
  }
  return positionsMm;
}

/**
 * Triangulates a planar 3D polygon ring (indices into flat `positionsMm`) into
 * `outIndices`. Uses O(1) fan for triangles/quads and Newell-plane ear clipping
 * for arbitrary concave N-gons.
 */
function triangulatePolygonRing(
  ring: readonly number[],
  positionsMm: ArrayLike<number>,
  outIndices: number[],
): void {
  const n = ring.length;
  if (n < 3) return;
  if (n === 3) {
    outIndices.push(ring[0]!, ring[1]!, ring[2]!);
    return;
  }
  if (n === 4) {
    outIndices.push(ring[0]!, ring[1]!, ring[2]!, ring[0]!, ring[2]!, ring[3]!);
    return;
  }

  let nx = 0;
  let ny = 0;
  let nz = 0;
  for (let i = 0; i < n; i++) {
    const ia = ring[i]! * 3;
    const ib = ring[(i + 1) % n]! * 3;
    const ax = positionsMm[ia] ?? 0;
    const ay = positionsMm[ia + 1] ?? 0;
    const az = positionsMm[ia + 2] ?? 0;
    const bx = positionsMm[ib] ?? 0;
    const by = positionsMm[ib + 1] ?? 0;
    const bz = positionsMm[ib + 2] ?? 0;
    nx += (ay - by) * (az + bz);
    ny += (az - bz) * (ax + bx);
    nz += (ax - bx) * (ay + by);
  }
  const anx = Math.abs(nx);
  const any = Math.abs(ny);
  const anz = Math.abs(nz);
  const dropAxis = anz >= anx && anz >= any ? 2 : any >= anx ? 1 : 0;
  const uOff = dropAxis === 0 ? 1 : 0;
  const vOff = dropAxis === 2 ? 1 : 2;
  const u = new Float64Array(n);
  const v = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const base = ring[i]! * 3;
    u[i] = positionsMm[base + uOff] ?? 0;
    v[i] = positionsMm[base + vOff] ?? 0;
  }
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    area2 += u[i]! * v[j]! - u[j]! * v[i]!;
  }
  const sign = area2 >= 0 ? 1 : -1;
  const cross2 = (ia: number, ib: number, ic: number): number =>
    sign * ((u[ib]! - u[ia]!) * (v[ic]! - v[ia]!) - (v[ib]! - v[ia]!) * (u[ic]! - u[ia]!));

  const left: number[] = [];
  for (let i = 0; i < n; i++) left.push(i);

  let guard = n * n;
  while (left.length > 3 && guard-- > 0) {
    let clipped = false;
    for (let k = 0; k < left.length; k++) {
      const ia = left[(k + left.length - 1) % left.length]!;
      const ib = left[k]!;
      const ic = left[(k + 1) % left.length]!;
      if (cross2(ia, ib, ic) <= 1e-9) continue;
      let contains = false;
      for (let m = 0; m < left.length; m++) {
        const ip = left[m]!;
        if (ip === ia || ip === ib || ip === ic) continue;
        if (cross2(ia, ib, ip) >= -1e-9 && cross2(ib, ic, ip) >= -1e-9 && cross2(ic, ia, ip) >= -1e-9) {
          contains = true;
          break;
        }
      }
      if (contains) continue;
      outIndices.push(ring[ia]!, ring[ib]!, ring[ic]!);
      left.splice(k, 1);
      clipped = true;
      break;
    }
    if (!clipped) break;
  }

  if (left.length === 3) {
    outIndices.push(ring[left[0]!]!, ring[left[1]!]!, ring[left[2]!]!);
  } else if (left.length > 3) {
    for (let k = 1; k < left.length - 1; k++) {
      outIndices.push(ring[left[0]!]!, ring[left[k]!]!, ring[left[k + 1]!]!);
    }
  }
}

/** Reads `IfcTriangulatedFaceSet` or `IfcTriangulatedIrregularNetwork` into an exact `ImportMesh`. */
export function readTriangulatedFaceSet(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  frame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const cache = getFileCache(file);
  let cached = cache.get(entity.id);
  if (cached === undefined) {
    const positionsMm = readLocalPointList3d(file, entity.args[0], scale);
    const vertexCount = positionsMm.length / 3;
    const coordIndex = entity.args[3];
    if (vertexCount < 3 || coordIndex?.kind !== "list") {
      cache.set(entity.id, null);
      return null;
    }
    const pnIndexTok = entity.args[4];
    let pnMap: Int32Array | null = null;
    if (pnIndexTok?.kind === "list") {
      pnMap = new Int32Array(pnIndexTok.items.length);
      for (let i = 0; i < pnIndexTok.items.length; i++) {
        const n = numVal(pnIndexTok.items[i]);
        pnMap[i] = n !== null && Number.isInteger(n) ? n - 1 : -1;
      }
    }
    const rawIndices: number[] = [];
    for (const tri of coordIndex.items) {
      if (tri.kind !== "list" || tri.items.length < 3) continue;
      const raw0 = numVal(tri.items[0]);
      const raw1 = numVal(tri.items[1]);
      const raw2 = numVal(tri.items[2]);
      if (raw0 === null || raw1 === null || raw2 === null) continue;
      const i0 = pnMap ? (pnMap[raw0 - 1] ?? -1) : raw0 - 1;
      const i1 = pnMap ? (pnMap[raw1 - 1] ?? -1) : raw1 - 1;
      const i2 = pnMap ? (pnMap[raw2 - 1] ?? -1) : raw2 - 1;
      if (i0 < 0 || i1 < 0 || i2 < 0 || i0 >= vertexCount || i1 >= vertexCount || i2 >= vertexCount) continue;
      rawIndices.push(i0, i1, i2);
    }
    cached = buildCachedLocalMesh(positionsMm, Uint32Array.from(rawIndices), boolVal(entity.args[2]));
    cache.set(entity.id, cached);
  }
  return cached ? instantiateCachedMesh(cached, frame, outPoints) : null;
}

/** Reads `IfcPolygonalFaceSet` into an exact triangulated `ImportMesh`. */
export function readPolygonalFaceSet(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  frame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const cache = getFileCache(file);
  let cached = cache.get(entity.id);
  if (cached === undefined) {
    const positionsMm = readLocalPointList3d(file, entity.args[0], scale);
    const vertexCount = positionsMm.length / 3;
    const facesTok = entity.args[2];
    if (vertexCount < 3 || facesTok?.kind !== "list") {
      cache.set(entity.id, null);
      return null;
    }
    const pnIndexTok = entity.args[3];
    let pnMap: Int32Array | null = null;
    if (pnIndexTok?.kind === "list") {
      pnMap = new Int32Array(pnIndexTok.items.length);
      for (let i = 0; i < pnIndexTok.items.length; i++) {
        const n = numVal(pnIndexTok.items[i]);
        pnMap[i] = n !== null && Number.isInteger(n) ? n - 1 : -1;
      }
    }
    const rawIndices: number[] = [];
    for (const fRef of facesTok.items) {
      const face = refEntity(file, fRef);
      const coordIdx = face?.args[0];
      if (coordIdx?.kind !== "list") continue;
      const ring: number[] = [];
      for (const item of coordIdx.items) {
        const raw = numVal(item);
        if (raw === null || !Number.isInteger(raw)) continue;
        const idx = pnMap ? (pnMap[raw - 1] ?? -1) : raw - 1;
        if (idx >= 0 && idx < vertexCount) ring.push(idx);
      }
      triangulatePolygonRing(ring, positionsMm, rawIndices);
    }
    cached = buildCachedLocalMesh(positionsMm, Uint32Array.from(rawIndices), boolVal(entity.args[1]));
    cache.set(entity.id, cached);
  }
  return cached ? instantiateCachedMesh(cached, frame, outPoints) : null;
}

/** Reads `IfcFacetedBrep` (closed shell of planar faces) into an exact triangulated `ImportMesh`. */
export function readFacetedBrep(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  frame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const cache = getFileCache(file);
  let cached = cache.get(entity.id);
  if (cached === undefined) {
    const shell = refEntity(file, entity.args[0]);
    const faces = shell?.args[0]?.kind === "list" ? shell.args[0].items : [];
    if (faces.length === 0) {
      cache.set(entity.id, null);
      return null;
    }
    const rawPos: number[] = [];
    const rawIndices: number[] = [];
    const pointIndexByStepId = new Map<number, number>();

    const vertexOf = (ptTok: StepToken): number | null => {
      if (ptTok.kind !== "ref") return null;
      const hit = pointIndexByStepId.get(ptTok.id);
      if (hit !== undefined) return hit;
      const ptEnt = file.entities.get(ptTok.id);
      if (!ptEnt || ptEnt.type !== "IFCCARTESIANPOINT") return null;
      const c = ptEnt.args[0];
      if (c?.kind !== "list") return null;
      const idx = rawPos.length / 3;
      rawPos.push(
        (numVal(c.items[0]) ?? 0) * scale,
        (numVal(c.items[1]) ?? 0) * scale,
        (numVal(c.items[2]) ?? 0) * scale,
      );
      pointIndexByStepId.set(ptTok.id, idx);
      return idx;
    };

    for (const fRef of faces) {
      const face = refEntity(file, fRef);
      const bounds = face?.args[0]?.kind === "list" ? face.args[0].items : [];
      for (const bRef of bounds) {
        const bound = refEntity(file, bRef);
        if (!bound) continue;
        if (bounds.length > 1 && bound.type !== "IFCFACEOUTERBOUND") continue;
        const loop = refEntity(file, bound.args[0]);
        const pts = loop?.args[0]?.kind === "list" ? loop.args[0].items : [];
        const orientation = boolVal(bound.args[1]) ?? true;
        const ring: number[] = [];
        for (const pTok of pts) {
          const idx = vertexOf(pTok);
          if (idx !== null) ring.push(idx);
        }
        if (!orientation) ring.reverse();
        triangulatePolygonRing(ring, rawPos, rawIndices);
      }
    }
    cached = buildCachedLocalMesh(Float64Array.from(rawPos), Uint32Array.from(rawIndices), true);
    cache.set(entity.id, cached);
  }
  return cached ? instantiateCachedMesh(cached, frame, outPoints) : null;
}

/** Reads `IfcShellBasedSurfaceModel` / `IfcFaceBasedSurfaceModel` (collection of open/closed face shells). */
export function readShellBasedSurfaceModel(
  file: StepFile,
  entity: ReadEntity,
  scale: number,
  frame: Frame,
  outPoints: ImportPoint[],
): ImportMesh | null {
  const cache = getFileCache(file);
  let cached = cache.get(entity.id);
  if (cached === undefined) {
    const shellsTok = entity.args[0];
    const shellRefs = shellsTok?.kind === "list" ? shellsTok.items : [];
    const rawPos: number[] = [];
    const rawIndices: number[] = [];
    const pointIndexByStepId = new Map<number, number>();

    const vertexOf = (ptTok: StepToken): number | null => {
      if (ptTok.kind !== "ref") return null;
      const hit = pointIndexByStepId.get(ptTok.id);
      if (hit !== undefined) return hit;
      const ptEnt = file.entities.get(ptTok.id);
      if (!ptEnt || ptEnt.type !== "IFCCARTESIANPOINT") return null;
      const c = ptEnt.args[0];
      if (c?.kind !== "list") return null;
      const idx = rawPos.length / 3;
      rawPos.push(
        (numVal(c.items[0]) ?? 0) * scale,
        (numVal(c.items[1]) ?? 0) * scale,
        (numVal(c.items[2]) ?? 0) * scale,
      );
      pointIndexByStepId.set(ptTok.id, idx);
      return idx;
    };

    for (const sRef of shellRefs) {
      const shell = refEntity(file, sRef);
      const faces = shell?.args[0]?.kind === "list" ? shell.args[0].items : [];
      for (const fRef of faces) {
        const face = refEntity(file, fRef);
        const bounds = face?.args[0]?.kind === "list" ? face.args[0].items : [];
        for (const bRef of bounds) {
          const bound = refEntity(file, bRef);
          if (!bound) continue;
          if (bounds.length > 1 && bound.type !== "IFCFACEOUTERBOUND") continue;
          const loop = refEntity(file, bound.args[0]);
          const pts = loop?.args[0]?.kind === "list" ? loop.args[0].items : [];
          const orientation = boolVal(bound.args[1]) ?? true;
          const ring: number[] = [];
          for (const pTok of pts) {
            const idx = vertexOf(pTok);
            if (idx !== null) ring.push(idx);
          }
          if (!orientation) ring.reverse();
          triangulatePolygonRing(ring, rawPos, rawIndices);
        }
      }
    }
    cached = buildCachedLocalMesh(Float64Array.from(rawPos), Uint32Array.from(rawIndices), false);
    cache.set(entity.id, cached);
  }
  return cached ? instantiateCachedMesh(cached, frame, outPoints) : null;
}
