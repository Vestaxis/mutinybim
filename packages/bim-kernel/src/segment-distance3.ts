// SPDX-License-Identifier: Apache-2.0
import { mix, segmentInterval3 } from "./polygon-clip3";
import { dot3, sub3 } from "./routing/geometry";
import type { RunPoint } from "./routing/types";

const clamp = (x: number) => Math.max(0, Math.min(1, x));
const cross = (a: RunPoint, b: RunPoint) => ({
  x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x,
});

/** Minimise the distance on two closed segments, including point and parallel cases. */
export function closestSegmentPair3(a: RunPoint, b: RunPoint, c: RunPoint, d: RunPoint) {
  const u = sub3(b, a), v = sub3(d, c), w = sub3(a, c);
  const uu = dot3(u, u), vv = dot3(v, v), uv = dot3(u, v), uw = dot3(u, w), vw = dot3(v, w);
  const n = cross(u, v), det = dot3(n, n);
  // Solve on infinite lines, clamp to A, then project onto B. When B clamps
  // to an endpoint the optimum on A is that endpoint's projection.
  let s = det > 0 ? clamp(dot3(cross(v, w), n) / det) : 0;
  const t = vv > 0 ? clamp((uv * s + vw) / vv) : 0;
  if (uu > 0 && (t === 0 || t === 1)) s = clamp((uv * t - uw) / uu);
  const first = mix(a, b, s), second = mix(c, d, t);
  const delta = sub3(first, second);
  return { first, second, distanceSquared: dot3(delta, delta) };
}

/** Prepare a convex polygon for repeated segment queries. Corners wind
 * counterclockwise about the outward unit normal. The minimum lies over
 * the face interior, on an edge, or at a vertex. */
export function convexFaceDistance3(corners: readonly RunPoint[], normal: RunPoint) {
  const origin = corners[0];
  if (!origin || corners.length < 3) throw new RangeError("A face needs at least three corners");
  const edges = corners.map((p, i) => {
    const q = corners[(i + 1) % corners.length] ?? origin;
    const inward = cross(normal, sub3(q, p));
    return { p, q, normal: inward, constant: -dot3(inward, p) };
  });
  return (a: RunPoint, b: RunPoint, limitSquared = Infinity) => {
    const da = dot3(normal, sub3(a, origin)), db = dot3(normal, sub3(b, origin));
    const t = da === db ? 0.5 : clamp(da / (da - db));
    const lower = da * db <= 0 ? 0 : Math.min(da * da, db * db);
    if (lower >= limitSquared) return null;
    // If the nearest point on the infinite plane lies on the face, no
    // boundary can improve it. For parallel lines prefer the span midpoint.
    const span = segmentInterval3(a, b, edges);
    if (span && (da === db || (span[0] <= t && t <= span[1]))) {
      return { point: mix(a, b, da === db ? (span[0] + span[1]) / 2 : t), distanceSquared: lower };
    }
    let best: RunPoint | undefined;
    for (const { p, q } of edges) {
      const hit = closestSegmentPair3(a, b, p, q);
      if (hit.distanceSquared < limitSquared) {
        best = hit.first;
        limitSquared = hit.distanceSquared;
      }
    }
    return best ? { point: best, distanceSquared: limitSquared } : null;
  };
}
