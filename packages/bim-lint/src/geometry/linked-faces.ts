// SPDX-License-Identifier: Apache-2.0
import { clippedFaceContact, isReferenceTriangle } from "@permitzip/bim-kernel";
import { aabbOfPoints, p3, triangleNormal, type Aabb, type Convex, type P3 } from "./convex";

const dot = (p: P3, n: P3) => p.x * n.x + p.y * n.y + p.z * n.z;

function pointAt(xyz: readonly number[], i: number): P3 | undefined {
  const x = xyz[i], y = xyz[i + 1], z = xyz[i + 2];
  return x === undefined || y === undefined || z === undefined ? undefined : p3(x, y, z);
}

// Slices supply immutable occurrence arrays. Validate the whole occurrence
// once, including triangles outside this particular candidate run.
const usable = new WeakMap<readonly number[], boolean>();
function validFaces(xyz: readonly number[]): boolean {
  const known = usable.get(xyz);
  if (known !== undefined) return known;
  for (let i = 0; i < xyz.length; i += 9) {
    const a = pointAt(xyz, i), b = pointAt(xyz, i + 3), c = pointAt(xyz, i + 6);
    if (!a || !b || !c || !isReferenceTriangle([a, b, c])) {
      usable.set(xyz, false);
      return false;
    }
  }
  usable.set(xyz, true);
  return true;
}

/** A point on a crossing, null for a miss, undefined if the bounds review
 * must stand. An entire run inside the bounds could lie inside material
 * without crossing a face. Never call that clear on surface evidence alone. */
export function linkedFaceCrossing(pieces: readonly Convex[], box: Aabb, xyz: readonly number[], tolerance: number): P3 | null | undefined {
  if (!pieces.length || !xyz.length || xyz.length % 9 || !validFaces(xyz)) return undefined;
  let enclosed = false;
  for (const piece of pieces) {
    const { min, max } = aabbOfPoints(piece.points);
    if (min.x >= box.min.x && min.y >= box.min.y && min.z >= box.min.z &&
        max.x <= box.max.x && max.y <= box.max.y && max.z <= box.max.z) enclosed = true;
    const ranges = piece.normals.map(n => {
      const values = piece.points.map(p => dot(p, n));
      return { n, lo: Math.min(...values) + tolerance, hi: Math.max(...values) - tolerance };
    });
    if (ranges.length < 3 || ranges.some(({ lo, hi }) => lo >= hi)) return undefined;
    const planes = ranges.flatMap(({ n, lo, hi }) => [
      { normal: n, constant: -lo }, { normal: p3(-n.x, -n.y, -n.z), constant: hi },
    ]);
    for (let i = 0; i < xyz.length; i += 9) {
      // Most faces are clear on the first axis, so read one axis at a time.
      // A missing number is incomplete evidence, as above: the review must stand.
      const x = xyz[i], bx = xyz[i + 3], cx = xyz[i + 6];
      if (x === undefined || bx === undefined || cx === undefined) return undefined;
      if (Math.max(x, bx, cx) <= min.x || Math.min(x, bx, cx) >= max.x) continue;
      const y = xyz[i + 1], by = xyz[i + 4], cy = xyz[i + 7];
      if (y === undefined || by === undefined || cy === undefined) return undefined;
      if (Math.max(y, by, cy) <= min.y || Math.min(y, by, cy) >= max.y) continue;
      const z = xyz[i + 2], bz = xyz[i + 5], cz = xyz[i + 8];
      if (z === undefined || bz === undefined || cz === undefined) return undefined;
      if (Math.max(z, bz, cz) <= min.z || Math.min(z, bz, cz) >= max.z) continue;
      const contact = clippedFaceContact([p3(x, y, z), p3(bx, by, bz), p3(cx, cy, cz)], planes);
      if (contact?.kind === "interior") return contact.pointMm;
    }
  }
  return enclosed ? undefined : null;
}

// Only suppress a clearance review when the occurrence is a closed shell.
// An open subset of valid triangles can miss the zone. Require one reverse
// edge per edge, without snapping cracks shut, and the exact indexed bounds.
// Cache by the immutable occurrence so many zones can share the same roof.
const closedBounds = new WeakMap<readonly number[], Aabb | null>();
function shellBounds(xyz: readonly number[]): Aabb | null {
  const edges = new Map<string, P3>();
  const points: P3[] = [];
  const vertex = (p: P3) => `${p.x},${p.y},${p.z}`;
  for (let i = 0; i < xyz.length; i += 9) {
    const a = pointAt(xyz, i), b = pointAt(xyz, i + 3), c = pointAt(xyz, i + 6);
    if (!a || !b || !c) return null;
    const normal = triangleNormal(a, b, c);
    if (!normal) return null;
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) {
      const edge = `${vertex(from)}|${vertex(to)}`;
      if (edges.has(edge)) return null;
      edges.set(edge, normal);
    }
    points.push(a, b, c);
  }
  for (const [edge, normal] of edges) {
    const [a, b] = edge.split("|");
    const adjacent = edges.get(`${b}|${a}`);
    // Reversed copies and double-sided sheets also pair every edge.
    // Faces folded flat onto one another give no evidence of a solid.
    if (!adjacent || dot(normal, adjacent) <= -1 + 1e-9) return null;
  }
  return aabbOfPoints(points);
}

/** The zone is already inset by the clearance tolerance. A face crossing,
 * possible containment, or incomplete evidence leaves the review in place. */
export function linkedClearanceMiss(zone: Convex, box: Aabb, xyz: readonly number[]): boolean {
  if (linkedFaceCrossing([zone], box, xyz, 0) !== null) return false;
  let bounds = closedBounds.get(xyz);
  if (bounds === undefined) {
    bounds = shellBounds(xyz);
    closedBounds.set(xyz, bounds);
  }
  return bounds !== null && (["x", "y", "z"] as const).every(axis =>
    bounds.min[axis] === box.min[axis] && bounds.max[axis] === box.max[axis]);
}

/** Highest face at the placement point in world mm. Same projected triangle
 * test as linked point samples. Never assume a height for a vertical face,
 * an invalid occurrence, or a point outside the measured surface. */
export function linkedTopAt(xyz: readonly number[], x: number, y: number): number | undefined {
  if (!xyz.length || xyz.length % 9 || !validFaces(xyz)) return undefined;
  let top: number | undefined;
  for (let i = 0; i < xyz.length; i += 9) {
    const ax = xyz[i], ay = xyz[i + 1];
    const x1 = xyz[i + 3], y1 = xyz[i + 4];
    const x2 = xyz[i + 6], y2 = xyz[i + 7];
    if (ax === undefined || ay === undefined || x1 === undefined || y1 === undefined || x2 === undefined || y2 === undefined) return undefined;
    const bx = x1 - ax, by = y1 - ay;
    const cx = x2 - ax, cy = y2 - ay;
    const det = bx * cy - cx * by;
    if (Math.abs(det) < 1e-9) continue;
    const u = ((x - ax) * cy - (y - ay) * cx) / det;
    const v = (bx * (y - ay) - by * (x - ax)) / det;
    if (!(u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9)) continue;
    const az = xyz[i + 2], z1 = xyz[i + 5], z2 = xyz[i + 8];
    if (az === undefined || z1 === undefined || z2 === undefined) return undefined;
    const z = az + u * (z1 - az) + v * (z2 - az);
    if (top === undefined || z > top) top = z;
  }
  return top;
}
