import { MESH_GEOMETRY, type ImportMesh, type ImportProduct } from "./types";

/** False when even a valid mesh would account for only part of the product.
 * Callers showing a partial surface can still use mergeImportMeshes for display. */
export function isMeshOnlyBody({ geometry, openings }: Pick<ImportProduct, "geometry" | "openings">): boolean {
  return !!geometry.meshes?.length && !openings && !geometry.sweptDisks?.length && !geometry.extrusions.length
    && (geometry.unread === null || geometry.unread === MESH_GEOMETRY);
}

/** Combine triangle buffers in world mm. Validate each index in its original
 * buffer before rebasing, so a missing vertex cannot point into the next item.
 * A concatenation does not prove closure, volume or complete source coverage.
 * Use record storage before adding the mesh to a model. Typed arrays turn
 * into objects without a length when a snapshot crosses a JSON boundary. */
export function mergeImportMeshes(meshes: readonly ImportMesh[] | undefined, storage: "buffer" | "record" = "buffer"): ImportMesh | undefined {
  if (!meshes?.length) return undefined;
  let coordinates = 0;
  let indices = 0;
  for (const m of meshes) {
    const n = m.positionsMm.length;
    const count = m.indices.length;
    if (n < 9 || n % 3 !== 0 || count < 3 || count % 3 !== 0) return undefined;
    for (let i = 0; i < n; i++) if (!Number.isFinite(m.positionsMm[i])) return undefined;
    for (let i = 0; i < count; i++) {
      const index = m.indices[i]!;
      if (!Number.isInteger(index) || index < 0 || index >= n / 3) return undefined;
    }
    coordinates += n;
    indices += count;
    if (coordinates / 3 > 2 ** 32) return undefined;
  }
  if (meshes.length === 1) {
    const { positionsMm, indices } = meshes[0]!;
    return storage === "record"
      ? { positionsMm: Array.from(positionsMm), indices: Array.from(indices) }
      : { positionsMm, indices };
  }
  const positionsMm = storage === "record" ? new Array<number>(coordinates) : new Float64Array(coordinates);
  const triangles = storage === "record" ? new Array<number>(indices) : new Uint32Array(indices);
  let position = 0;
  let next = 0;
  for (const mesh of meshes) {
    if (positionsMm instanceof Float64Array) positionsMm.set(mesh.positionsMm, position);
    else for (let i = 0; i < mesh.positionsMm.length; i++) positionsMm[position + i] = mesh.positionsMm[i]!;
    const offset = position / 3;
    for (let i = 0; i < mesh.indices.length; i++) triangles[next++] = mesh.indices[i]! + offset;
    position += mesh.positionsMm.length;
  }
  return { positionsMm, indices: triangles };
}
