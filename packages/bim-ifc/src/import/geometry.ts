import { MESH_GEOMETRY, OUTLINE_WITH_HOLES, sampleSweptDiskCenterline, type ImportExtrusion, type ImportMesh, type ImportPoint, type ImportSweptDisk } from "@permitzip/bim-kernel";
import type { ReadEntity, StepFile, StepToken } from "../read";
import { readFacetedBrep, readPolygonalFaceSet, readShellBasedSurfaceModel, readTriangulatedFaceSet } from "./mesh-geometry";
import { resolveAxis2PlacementLinear, resolveLinearPlacement, type AlignmentCurveCache } from "./alignment-reader";
import { readDirectrixSweptAreaSolid, readSectionedSolidHorizontal } from "./sectioned-solid-reader";

/**
 * Placements and the solids the importer reads exactly (round 9 I9): local
 * placements, extruded area solids of rectangle, circle and polyline
 * profiles (and the bounding rectangle of a standard steel section), mapped
 * items, bounding boxes, and the bounds of meshes. Everything else is
 * reported in words and kept on the linked model.
 */

export interface Frame {
  readonly o: ImportPoint;
  readonly x: ImportPoint;
  readonly y: ImportPoint;
  readonly z: ImportPoint;
}

export const IDENTITY: Frame = { o: { x: 0, y: 0, z: 0 }, x: { x: 1, y: 0, z: 0 }, y: { x: 0, y: 1, z: 0 }, z: { x: 0, y: 0, z: 1 } };

const add = (a: ImportPoint, b: ImportPoint): ImportPoint => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z });
const mul = (a: ImportPoint, k: number): ImportPoint => ({ x: a.x * k, y: a.y * k, z: a.z * k });
const dot = (a: ImportPoint, b: ImportPoint): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: ImportPoint, b: ImportPoint): ImportPoint => ({ x: a.y * b.z - a.z * b.y, y: a.z * b.x - a.x * b.z, z: a.x * b.y - a.y * b.x });
const norm = (a: ImportPoint): ImportPoint => {
  const l = Math.hypot(a.x, a.y, a.z);
  return l > 0 ? mul(a, 1 / l) : a;
};

/** A vector through a frame's axes (no translation). */
export function rotate(f: Frame, v: ImportPoint): ImportPoint {
  return add(add(mul(f.x, v.x), mul(f.y, v.y)), mul(f.z, v.z));
}

export function apply(f: Frame, p: ImportPoint): ImportPoint {
  return add(f.o, rotate(f, p));
}

/** `outer` then `inner`: a point in `inner`'s frame, placed by `outer`. */
export function compose(outer: Frame, inner: Frame): Frame {
  return { o: apply(outer, inner.o), x: rotate(outer, inner.x), y: rotate(outer, inner.y), z: rotate(outer, inner.z) };
}

/** The host's turn about z and offset, applied after units. */
export function hostFrame(placement: { readonly dx: number; readonly dy: number; readonly dz: number; readonly rotationDeg: number } | undefined): Frame {
  if (!placement) return IDENTITY;
  const a = (placement.rotationDeg * Math.PI) / 180;
  return { o: { x: placement.dx, y: placement.dy, z: placement.dz }, x: { x: Math.cos(a), y: Math.sin(a), z: 0 }, y: { x: -Math.sin(a), y: Math.cos(a), z: 0 }, z: { x: 0, y: 0, z: 1 } };
}

export interface ShapeReading {
  readonly extrusions: ImportExtrusion[];
  readonly sweptDisks: ImportSweptDisk[];
  readonly meshes: ImportMesh[];
  readonly points: ImportPoint[];
  unread: string | null;
  /** An outline with holes was read, holes and all. Only that: `unread` says anything else that wasn't read. */
  holed?: boolean;
}

function numberList(token: StepToken | undefined, dimensions: 2 | 3): token is { readonly kind: "list"; readonly items: readonly Extract<StepToken, { kind: "number" }>[] } {
  return token?.kind === "list" && token.items.length === dimensions && token.items.every((v) => v.kind === "number" && Number.isFinite(v.value));
}

/** Reads entity graph geometry in file units times `scale` (mm per file unit). */
export class GeometryReader {
  private readonly placements = new Map<number, Frame>();
  private readonly measuredPlacements = new Map<number, boolean>();
  readonly curveCache: AlignmentCurveCache = new Map();

  constructor(
    readonly file: StepFile,
    readonly scale: number,
  ) {}

  entity(t: StepToken | undefined): ReadEntity | null {
    return t?.kind === "ref" ? (this.file.entities.get(t.id) ?? null) : null;
  }

  num(t: StepToken | undefined): number | null {
    if (!t) return null;
    if (t.kind === "number") return t.value;
    if (t.kind === "typed") return this.num(t.value);
    return null;
  }

  point(t: StepToken | undefined): ImportPoint | null {
    const e = this.entity(t);
    if (!e || e.type !== "IFCCARTESIANPOINT") return null;
    const c = e.args[0];
    if (c?.kind !== "list") return null;
    const [x, y, z] = c.items.map((i) => this.num(i) ?? 0);
    return { x: (x ?? 0) * this.scale, y: (y ?? 0) * this.scale, z: (z ?? 0) * this.scale };
  }

  direction(t: StepToken | undefined, fallback: ImportPoint): ImportPoint {
    const e = this.entity(t);
    if (!e || e.type !== "IFCDIRECTION") return fallback;
    const c = e.args[0];
    if (c?.kind !== "list") return fallback;
    const [x, y, z] = c.items.map((i) => this.num(i) ?? 0);
    return norm({ x: x ?? 0, y: y ?? 0, z: z ?? 0 });
  }

  /** IfcAxis2Placement3D / 2D / Linear as a frame (absent: identity). */
  axis2(t: StepToken | undefined): Frame {
    const e = this.entity(t);
    if (!e) return IDENTITY;
    if (e.type === "IFCAXIS2PLACEMENTLINEAR") {
      return resolveAxis2PlacementLinear(this.file, e, this.scale, this.curveCache) ?? IDENTITY;
    }
    const o = this.point(e.args[0]) ?? { x: 0, y: 0, z: 0 };
    if (e.type === "IFCAXIS2PLACEMENT2D") {
      const x = this.direction(e.args[1], { x: 1, y: 0, z: 0 });
      return { o, x, y: { x: -x.y, y: x.x, z: 0 }, z: { x: 0, y: 0, z: 1 } };
    }
    const z = this.direction(e.args[1], { x: 0, y: 0, z: 1 });
    const ref = this.direction(e.args[2], Math.abs(z.x) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 });
    const x = norm(add(ref, mul(z, -dot(ref, z))));
    return { o, x, y: cross(z, x), z };
  }

  /** An object placement in the file's world frame (`IfcLocalPlacement` and IFC 4.3 `IfcLinearPlacement`). */
  placement(t: StepToken | undefined): Frame {
    const e = this.entity(t);
    if (!e || (e.type !== "IFCLOCALPLACEMENT" && e.type !== "IFCLINEARPLACEMENT")) return IDENTITY;
    const memo = this.placements.get(e.id);
    if (memo) return memo;
    const world =
      e.type === "IFCLINEARPLACEMENT"
        ? resolveLinearPlacement(this.file, e, this.scale, this.curveCache, (p) => this.placement(p), (a) => this.axis2(a))
        : compose(this.entity(e.args[0]) ? this.placement(e.args[0]) : IDENTITY, this.axis2(e.args[1]));
    this.placements.set(e.id, world);
    return world;
  }

  /** Evidence only: do not attest a centre if reading the placement could have substituted an identity or default frame. */
  readsLocalPlacement(t: StepToken | undefined): boolean {
    const local = this.entity(t);
    if (local?.type !== "IFCLOCALPLACEMENT") return false;
    const measured = this.measuredPlacements.get(local.id);
    if (measured !== undefined) return measured;
    this.measuredPlacements.set(local.id, false);
    if (!this.readsAxisPlacement(local.args[1], 3)) return false;
    const placed = local.args[0]?.kind === "null" || this.readsLocalPlacement(local.args[0]);
    this.measuredPlacements.set(local.id, placed);
    return placed;
  }

  /** Evidence only: check that neither body frame nor profile frame needed a reading fallback. */
  readsRectangularBody(t: StepToken | undefined): boolean {
    const shape = this.entity(t);
    if (shape?.type !== "IFCPRODUCTDEFINITIONSHAPE" || shape.args[2]?.kind !== "list") return false;
    const bodies = shape.args[2].items.map((rep) => this.entity(rep)).filter((rep) => {
      const label = rep?.args[1];
      return label?.kind === "string" && label.value.toLowerCase() === "body";
    });
    const [rep] = bodies;
    if (bodies.length !== 1 || rep?.type !== "IFCSHAPEREPRESENTATION") return false;
    const items = rep.args[3];
    if (items?.kind !== "list" || items.items.length !== 1) return false;
    const solid = this.entity(items.items[0]);
    if (solid?.type !== "IFCEXTRUDEDAREASOLID" || solid.args.length !== 4) return false;
    if (solid.args[1]?.kind !== "null" && !this.readsAxisPlacement(solid.args[1], 3)) return false;
    if (!this.readsDirection(solid.args[2], 3) || !this.positive(solid.args[3])) return false;
    const profile = this.entity(solid.args[0]);
    return profile?.type === "IFCRECTANGLEPROFILEDEF" && profile.args.length === 5
      && (profile.args[2]?.kind === "null" || this.readsAxisPlacement(profile.args[2], 2))
      && this.positive(profile.args[3]) && this.positive(profile.args[4]);
  }

  private positive(t: StepToken | undefined): boolean {
    const value = this.num(t);
    return value !== null && Number.isFinite(value) && value > 0;
  }

  private readsDirection(t: StepToken | undefined, dimensions: 2 | 3): boolean {
    const direction = this.entity(t);
    const ratios = direction?.args[0];
    return direction?.type === "IFCDIRECTION" && numberList(ratios, dimensions)
      && Number.isFinite(Math.hypot(...ratios.items.map((v) => v.value))) && ratios.items.some((v) => v.value !== 0);
  }

  private readsAxisPlacement(t: StepToken | undefined, dimensions: 2 | 3): boolean {
    const axis = this.entity(t);
    if (axis?.type !== (dimensions === 3 ? "IFCAXIS2PLACEMENT3D" : "IFCAXIS2PLACEMENT2D") || axis.args.length !== dimensions) return false;
    const point = this.entity(axis.args[0]);
    if (point?.type !== "IFCCARTESIANPOINT" || !numberList(point.args[0], dimensions)) return false;
    if (axis.args.slice(1).some((dir) => dir.kind !== "null" && !this.readsDirection(dir, dimensions))) return false;
    if (dimensions === 2) return true;
    const z = this.direction(axis.args[1], { x: 0, y: 0, z: 1 });
    const x = this.direction(axis.args[2], Math.abs(z.x) > 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 });
    return Math.abs(dot(x, z)) <= 1 - 1e-12;
  }

  /** Read a product's (or a type's) representation items under `frame`. */
  readShape(representation: StepToken | undefined, frame: Frame): ShapeReading {
    const out: ShapeReading = { extrusions: [], sweptDisks: [], meshes: [], points: [], unread: null };
    const shape = this.entity(representation);
    if (!shape) return out;
    const reps = shape.args[2]?.kind === "list" ? shape.args[2].items : [];
    for (const rep of this.bodyFirst(reps)) this.readRepresentation(rep, frame, out);
    return out;
  }

  /** One IfcShapeRepresentation's items under `frame`, into `out`. */
  readRepresentation(rep: StepToken | undefined, frame: Frame, out: ShapeReading): void {
    const r = this.entity(rep);
    const items = r?.args[3]?.kind === "list" ? r.args[3].items : [];
    for (const item of items) this.item(item, frame, out, 0);
  }

  /** Representations to read: the Body ones (else Box, else every one). */
  bodyFirst(reps: readonly StepToken[]): readonly StepToken[] {
    const id = (rep: StepToken) => {
      const r = this.entity(rep);
      const v = r?.args[1];
      return v?.kind === "string" ? v.value.toLowerCase() : "";
    };
    const body = reps.filter((r) => id(r) === "body");
    if (body.length > 0) return body;
    const box = reps.filter((r) => id(r) === "box");
    return box.length > 0 ? box : reps.filter((r) => !["axis", "footprint", "annotation", "plan"].includes(id(r)));
  }

  private item(t: StepToken, frame: Frame, out: ShapeReading, depth: number): void {
    const e = this.entity(t);
    if (!e || depth > 8) return;
    switch (e.type) {
      case "IFCEXTRUDEDAREASOLID": {
        const local = compose(frame, this.axis2(e.args[1]));
        const dir = this.direction(e.args[2], { x: 0, y: 0, z: 1 });
        const length = (this.num(e.args[3]) ?? 0) * this.scale;
        const profile = this.profile(e.args[0]);
        if (!profile) {
          out.unread ??= "a section that couldn't be read";
          return;
        }
        if (profile.unread) out.unread ??= profile.unread;
        if (profile.holes) out.holed = true;
        const base = profile.points.map((p) => apply(local, { x: p.x, y: p.y, z: 0 }));
        const along = rotate(local, mul(dir, length));
        const extrusion: ImportExtrusion = {
          base,
          along,
          ...(profile.circle ? { circle: { centre: apply(local, { x: profile.circle.cx, y: profile.circle.cy, z: 0 }), radius: profile.circle.r } } : {}),
          ...(profile.rectangle ? { rectangle: profile.rectangle } : {}),
          ...(profile.holes ? { holes: profile.holes.map((hole) => hole.map((p) => apply(local, { x: p.x, y: p.y, z: 0 }))) } : {}),
          ...(profile.outerBound ? { outerBound: true as const } : {}),
        };
        out.extrusions.push(extrusion);
        for (const p of base) out.points.push(p, add(p, along));
        return;
      }
      case "IFCSWEPTDISKSOLID":
      case "IFCSWEPTDISKSOLIDPOLYGONAL": {
        const frameScale = Math.hypot(frame.x.x, frame.x.y, frame.x.z) || 1;
        const rawRadius = this.num(e.args[1]);
        const radiusMm = rawRadius !== null && rawRadius > 0 ? rawRadius * this.scale * frameScale : 0;
        const rawInner = this.num(e.args[2]);
        const innerRadiusMm = rawInner !== null && rawInner > 0 ? rawInner * this.scale * frameScale : undefined;
        const rawFillet = e.type === "IFCSWEPTDISKSOLIDPOLYGONAL" ? this.num(e.args[5]) : null;
        const filletRadiusMm = rawFillet !== null && rawFillet > 0 ? rawFillet * this.scale * frameScale : undefined;
        const curve = this.readCurve3d(e.args[0], frame, 0);
        if (!curve || curve.points.length < 2 || !(radiusMm > 0)) {
          out.unread ??= "a swept disk whose directrix or radius couldn't be read";
          return;
        }
        const disk: ImportSweptDisk = {
          pointsMm: curve.points,
          radiusMm,
          ...(innerRadiusMm !== undefined ? { innerRadiusMm } : {}),
          ...(filletRadiusMm !== undefined ? { filletRadiusMm } : {}),
          ...(curve.closed ? { closed: true } : {}),
        };
        out.sweptDisks.push(disk);
        const sampled = sampleSweptDiskCenterline(disk, 3);
        for (const p of sampled) {
          out.points.push({ x: p.x - radiusMm, y: p.y - radiusMm, z: p.z - radiusMm });
          out.points.push({ x: p.x + radiusMm, y: p.y + radiusMm, z: p.z + radiusMm });
        }
        return;
      }
      case "IFCBOOLEANCLIPPINGRESULT":
      case "IFCBOOLEANRESULT": {
        this.item(e.args[1] ?? { kind: "null" }, frame, out, depth + 1);
        out.unread ??= "cut by another shape";
        return;
      }
      case "IFCMAPPEDITEM": {
        const map = this.entity(e.args[0]);
        if (!map) return;
        const target = this.operator(e.args[1]);
        const origin = this.axis2(map.args[0]);
        const placed = compose(compose(frame, target), origin);
        const rep = this.entity(map.args[1]);
        const items = rep?.args[3]?.kind === "list" ? rep.args[3].items : [];
        for (const item of items) this.item(item, placed, out, depth + 1);
        return;
      }
      case "IFCBOUNDINGBOX": {
        const c = this.point(e.args[0]) ?? { x: 0, y: 0, z: 0 };
        const [dx, dy, dz] = [1, 2, 3].map((i) => (this.num(e.args[i]) ?? 0) * this.scale);
        for (const sx of [0, 1]) for (const sy of [0, 1]) for (const sz of [0, 1]) out.points.push(apply(frame, { x: c.x + sx * (dx ?? 0), y: c.y + sy * (dy ?? 0), z: c.z + sz * (dz ?? 0) }));
        out.unread ??= "a box only";
        return;
      }
      case "IFCTRIANGULATEDFACESET":
      case "IFCTRIANGULATEDIRREGULARNETWORK": {
        const mesh = readTriangulatedFaceSet(this.file, e, this.scale, frame, out.points);
        if (mesh) out.meshes.push(mesh);
        out.unread ??= MESH_GEOMETRY;
        return;
      }
      case "IFCPOLYGONALFACESET": {
        const mesh = readPolygonalFaceSet(this.file, e, this.scale, frame, out.points);
        if (mesh) out.meshes.push(mesh);
        out.unread ??= MESH_GEOMETRY;
        return;
      }
      case "IFCFACETEDBREP": {
        const mesh = readFacetedBrep(this.file, e, this.scale, frame, out.points);
        if (mesh) out.meshes.push(mesh);
        else this.brepPoints(e.args[0], frame, out);
        out.unread ??= MESH_GEOMETRY;
        return;
      }
      case "IFCSHELLBASEDSURFACEMODEL":
      case "IFCFACEBASEDSURFACEMODEL": {
        const mesh = readShellBasedSurfaceModel(this.file, e, this.scale, frame, out.points);
        if (mesh) out.meshes.push(mesh);
        out.unread ??= MESH_GEOMETRY;
        return;
      }
      case "IFCSECTIONEDSOLIDHORIZONTAL": {
        const mesh = readSectionedSolidHorizontal(this, e, frame, out.points);
        if (mesh) {
          out.meshes.push(mesh);
          out.unread ??= MESH_GEOMETRY;
        } else {
          out.unread ??= "a sectionedsolidhorizontal shape";
        }
        return;
      }
      case "IFCFIXEDREFERENCESWEPTAREASOLID":
      case "IFCDIRECTRIXDERIVEDREFERENCESWEPTAREASOLID": {
        const mesh = readDirectrixSweptAreaSolid(this, e, frame, out.points);
        if (mesh) {
          out.meshes.push(mesh);
          out.unread ??= MESH_GEOMETRY;
        } else {
          out.unread ??= `a ${e.type.replace(/^IFC/, "").toLowerCase()} shape`;
        }
        return;
      }
      default:
        out.unread ??= `a ${e.type.replace(/^IFC/, "").toLowerCase()} shape`;
    }
  }

  private brepPoints(shellRef: StepToken | undefined, frame: Frame, out: ShapeReading): void {
    const shell = this.entity(shellRef);
    const faces = shell?.args[0]?.kind === "list" ? shell.args[0].items : [];
    for (const f of faces) {
      const face = this.entity(f);
      const bounds = face?.args[0]?.kind === "list" ? face.args[0].items : [];
      for (const b of bounds) {
        const loop = this.entity(this.entity(b)?.args[0]);
        const pts = loop?.args[0]?.kind === "list" ? loop.args[0].items : [];
        for (const p of pts) {
          const q = this.point(p);
          if (q) out.points.push(apply(frame, q));
        }
      }
    }
  }

  /** IfcCartesianTransformationOperator3D (uniform scale) as a frame. */
  private operator(t: StepToken | undefined): Frame {
    const e = this.entity(t);
    if (!e) return IDENTITY;
    const o = this.point(e.args[2]) ?? { x: 0, y: 0, z: 0 };
    const k = this.num(e.args[3]) ?? 1;
    const x = this.direction(e.args[0], { x: 1, y: 0, z: 0 });
    const zGiven = this.direction(e.args[4], { x: 0, y: 0, z: 1 });
    const y = this.direction(e.args[1], cross(zGiven, x));
    const z = e.args[4] && e.args[4].kind !== "null" ? zGiven : cross(x, y);
    return { o, x: mul(x, k), y: mul(y, k), z: mul(z, k) };
  }

  /**
   * A profile in its own plane: points (closed, in order), and whether it is a rectangle or a circle. `holes`: the
   * outlines cut through it, when every one was read. `outerBound`: the points are only the profile's outer bound (a
   * hollow section, a rounded rectangle, a rolled shape as its box).
   */
  profile(t: StepToken | undefined): { points: { x: number; y: number }[]; rectangle?: { x: number; y: number }; circle?: { cx: number; cy: number; r: number }; holes?: { x: number; y: number }[][]; outerBound?: true; unread?: string } | null {
    const e = this.entity(t);
    if (!e) return null;
    const pos = this.axis2(e.args[2]);
    const at = (x: number, y: number) => {
      const p = apply(pos, { x, y, z: 0 });
      return { x: p.x, y: p.y };
    };
    const rect = (xd: number, yd: number) => ({ points: [at(-xd / 2, -yd / 2), at(xd / 2, -yd / 2), at(xd / 2, yd / 2), at(-xd / 2, yd / 2)], rectangle: { x: xd, y: yd } });
    switch (e.type) {
      case "IFCRECTANGLEPROFILEDEF": {
        const a = (this.num(e.args[3]) ?? 0) * this.scale;
        const b = (this.num(e.args[4]) ?? 0) * this.scale;
        return a > 0 && b > 0 ? rect(a, b) : null;
      }
      // The box around the section: its size, not its outline.
      case "IFCRECTANGLEHOLLOWPROFILEDEF":
      case "IFCROUNDEDRECTANGLEPROFILEDEF":
      case "IFCISHAPEPROFILEDEF":
      case "IFCLSHAPEPROFILEDEF":
      case "IFCTSHAPEPROFILEDEF":
      case "IFCUSHAPEPROFILEDEF":
      case "IFCCSHAPEPROFILEDEF":
      case "IFCZSHAPEPROFILEDEF": {
        const a = (this.num(e.args[3]) ?? 0) * this.scale;
        const b = (this.num(e.args[4]) ?? 0) * this.scale;
        return a > 0 && b > 0 ? { ...rect(a, b), outerBound: true } : null;
      }
      case "IFCCIRCLEPROFILEDEF":
      case "IFCCIRCLEHOLLOWPROFILEDEF": {
        const r = (this.num(e.args[3]) ?? 0) * this.scale;
        if (!(r > 0)) return null;
        const points = Array.from({ length: 16 }, (_, i) => at(r * Math.cos((i * Math.PI) / 8), r * Math.sin((i * Math.PI) / 8)));
        const c = at(0, 0);
        return { points, circle: { cx: c.x, cy: c.y, r }, ...(e.type === "IFCCIRCLEHOLLOWPROFILEDEF" ? { outerBound: true as const } : {}) };
      }
      case "IFCARBITRARYCLOSEDPROFILEDEF":
      case "IFCARBITRARYPROFILEDEFWITHVOIDS": {
        const curve = this.entity(e.args[2]);
        const points = this.curvePoints(curve);
        if (!points) return { points: [], unread: this.curveProblem(curve) };
        if (e.type !== "IFCARBITRARYPROFILEDEFWITHVOIDS") return { points };
        // Every hole read: they go with the outline. One that has arcs or isn't a closed line: the outline alone, and the reason.
        const inner = e.args[3]?.kind === "list" ? e.args[3].items.map((item) => this.curvePoints(this.entity(item))) : [];
        const holes = inner.filter((hole): hole is { x: number; y: number }[] => hole !== null);
        return holes.length === inner.length ? { points, holes } : { points, unread: OUTLINE_WITH_HOLES };
      }
      default:
        return null;
    }
  }

  /**
   * A straight-edged closed curve's points (2D), in the order the curve runs through them, or null when it has arcs
   * or isn't one this reads.
   */
  curvePoints(curve: ReadEntity | null): { x: number; y: number }[] | null {
    if (!curve) return null;
    if (curve.type === "IFCPOLYLINE") {
      const pts = curve.args[0]?.kind === "list" ? curve.args[0].items : [];
      const out = pts.map((p) => this.point(p)).filter((p): p is ImportPoint => p !== null).map((p) => ({ x: p.x, y: p.y }));
      return out.length >= 3 ? out : null;
    }
    if (curve.type === "IFCINDEXEDPOLYCURVE") {
      const segments = curve.args[1]?.kind === "list" ? curve.args[1].items : null;
      if (hasArcs(segments)) return null;
      const list = this.entity(curve.args[0]);
      const coords = list?.args[0]?.kind === "list" ? list.args[0].items : [];
      const stored = coords.flatMap((c) => {
        if (c.kind !== "list") return [];
        const [x, y] = c.items.map((i) => (this.num(i) ?? 0) * this.scale);
        return [{ x: x ?? 0, y: y ?? 0 }];
      });
      // No segments: a line through the points as stored. With segments: through them in the order the segments say.
      if (!segments) return stored.length >= 3 ? stored : null;
      const path = stored.length === coords.length ? indexedPath(segments, stored.length) : null;
      const out = path?.flatMap((i) => stored[i - 1] ?? []) ?? [];
      return path && out.length === path.length && out.length >= 3 ? out : null;
    }
    return null;
  }

  /** Why `curvePoints` read nothing of an outline, in a report's words. */
  private curveProblem(curve: ReadEntity | null): string {
    const segments = curve?.type === "IFCINDEXEDPOLYCURVE" && curve.args[1]?.kind === "list" ? curve.args[1].items : null;
    return segments && !hasArcs(segments) ? "an outline whose segments don't join up" : "a curved outline";
  }

  /**
   * Read a 3D curve (used as a swept-disk directrix) in world millimetres under `frame`:
   * supports `IFCPOLYLINE`, `IFCINDEXEDPOLYCURVE` (both `IFCLINEINDEX` and 3-point `IFCARCINDEX`),
   * `IFCCOMPOSITECURVE`, and `IFCTRIMMEDCURVE` on `IFCCIRCLE` / `IFCLINE`.
   */
  private readCurve3d(t: StepToken | undefined, frame: Frame, depth: number): { readonly points: ImportPoint[]; readonly closed: boolean } | null {
    const curve = this.entity(t);
    if (!curve || depth > 8) return null;
    const appendPoint = (into: ImportPoint[], p: ImportPoint) => {
      const prev = into[into.length - 1];
      if (!prev || Math.hypot(p.x - prev.x, p.y - prev.y, p.z - prev.z) > 1e-3) into.push(p);
    };
    switch (curve.type) {
      case "IFCPOLYLINE": {
        const items = curve.args[0]?.kind === "list" ? curve.args[0].items : [];
        const pts: ImportPoint[] = [];
        for (const item of items) {
          const p = this.point(item);
          if (p) appendPoint(pts, apply(frame, p));
        }
        if (pts.length < 2) return null;
        const closed = pts.length >= 4 && Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y, pts[0]!.z - pts[pts.length - 1]!.z) <= 1e-2;
        return { points: closed ? pts.slice(0, -1) : pts, closed };
      }
      case "IFCINDEXEDPOLYCURVE": {
        const list = this.entity(curve.args[0]);
        const coords = list?.args[0]?.kind === "list" ? list.args[0].items : [];
        const stored: ImportPoint[] = [];
        for (const c of coords) {
          if (c.kind !== "list") continue;
          const x = (this.num(c.items[0]) ?? 0) * this.scale;
          const y = (this.num(c.items[1]) ?? 0) * this.scale;
          const z = (this.num(c.items[2]) ?? 0) * this.scale;
          stored.push(apply(frame, { x, y, z }));
        }
        if (stored.length < 2) return null;
        const segments = curve.args[1]?.kind === "list" ? curve.args[1].items : null;
        const pts: ImportPoint[] = [];
        if (!segments || segments.length === 0) {
          for (const p of stored) appendPoint(pts, p);
        } else {
          for (const seg of segments) {
            if (seg.kind !== "typed" || seg.value.kind !== "list") continue;
            const ids = seg.value.items.flatMap((i) => (i.kind === "number" && Number.isInteger(i.value) && i.value >= 1 && i.value <= stored.length ? [i.value - 1] : []));
            if (seg.type === "IFCLINEINDEX") {
              for (const idx of ids) appendPoint(pts, stored[idx]!);
            } else if (seg.type === "IFCARCINDEX" && ids.length === 3) {
              const arcPts = sampleArc3Points(stored[ids[0]!]!, stored[ids[1]!]!, stored[ids[2]!]!, 24);
              for (const p of arcPts) appendPoint(pts, p);
            }
          }
        }
        if (pts.length < 2) return null;
        const closed = pts.length >= 4 && Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y, pts[0]!.z - pts[pts.length - 1]!.z) <= 1e-2;
        return { points: closed ? pts.slice(0, -1) : pts, closed };
      }
      case "IFCCOMPOSITECURVE": {
        const segRefs = curve.args[0]?.kind === "list" ? curve.args[0].items : [];
        const pts: ImportPoint[] = [];
        for (const ref of segRefs) {
          const seg = this.entity(ref);
          if (!seg || seg.type !== "IFCCOMPOSITECURVESEGMENT") continue;
          const sameSense = seg.args[1]?.kind === "enum" ? seg.args[1].value !== "F" : true;
          const sub = this.readCurve3d(seg.args[2], frame, depth + 1);
          if (!sub || sub.points.length < 2) continue;
          const ordered = sameSense ? sub.points : [...sub.points].reverse();
          for (const p of ordered) appendPoint(pts, p);
        }
        if (pts.length < 2) return null;
        const closed = pts.length >= 4 && Math.hypot(pts[0]!.x - pts[pts.length - 1]!.x, pts[0]!.y - pts[pts.length - 1]!.y, pts[0]!.z - pts[pts.length - 1]!.z) <= 1e-2;
        return { points: closed ? pts.slice(0, -1) : pts, closed };
      }
      case "IFCTRIMMEDCURVE": {
        const basis = this.entity(curve.args[0]);
        if (!basis) return null;
        const sense = curve.args[3]?.kind === "enum" ? curve.args[3].value !== "F" : true;
        const readTrim = (arg: StepToken | undefined): { point?: ImportPoint; param?: number } => {
          const items = arg?.kind === "list" ? arg.items : arg ? [arg] : [];
          let point: ImportPoint | undefined;
          let param: number | undefined;
          for (const it of items) {
            if (it.kind === "ref") {
              const p = this.point(it);
              if (p) point = apply(frame, p);
            } else if (it.kind === "typed" && it.type === "IFCPARAMETERVALUE") {
              const n = this.num(it.value);
              if (n !== null) param = n;
            }
          }
          return { ...(point ? { point } : {}), ...(param !== undefined ? { param } : {}) };
        };
        const trim1 = readTrim(curve.args[1]);
        const trim2 = readTrim(curve.args[2]);
        if (basis.type === "IFCLINE") {
          const p0 = this.point(basis.args[0]);
          const vecEnt = this.entity(basis.args[1]);
          const dir = vecEnt?.type === "IFCVECTOR" ? this.direction(vecEnt.args[0], { x: 1, y: 0, z: 0 }) : { x: 1, y: 0, z: 0 };
          const mag = vecEnt?.type === "IFCVECTOR" ? (this.num(vecEnt.args[1]) ?? 1) * this.scale : this.scale;
          const a = trim1.point ?? (p0 && trim1.param !== undefined ? apply(frame, add(p0, mul(dir, trim1.param * mag))) : null);
          const b = trim2.point ?? (p0 && trim2.param !== undefined ? apply(frame, add(p0, mul(dir, trim2.param * mag))) : null);
          if (!a || !b) return null;
          return { points: sense ? [a, b] : [b, a], closed: false };
        }
        if (basis.type === "IFCCIRCLE") {
          const local = compose(frame, this.axis2(basis.args[0]));
          const r = (this.num(basis.args[1]) ?? 0) * this.scale;
          if (!(r > 0)) return null;
          const angleOf = (trim: { point?: ImportPoint; param?: number }): number | null => {
            if (trim.point) {
              const d = { x: trim.point.x - local.o.x, y: trim.point.y - local.o.y, z: trim.point.z - local.o.z };
              return Math.atan2(dot(d, local.y), dot(d, local.x));
            }
            if (trim.param !== undefined) {
              // IFC angle parameter may be in degrees (if > 2*pi) or radians.
              return Math.abs(trim.param) > Math.PI * 2 + 0.01 ? (trim.param * Math.PI) / 180 : trim.param;
            }
            return null;
          };
          const a1 = angleOf(trim1);
          const a2 = angleOf(trim2);
          if (a1 === null || a2 === null) return null;
          let delta = sense ? a2 - a1 : a1 - a2;
          while (delta <= 0) delta += Math.PI * 2;
          while (delta > Math.PI * 2 + 1e-5) delta -= Math.PI * 2;
          const dirSign = sense ? 1 : -1;
          const steps = Math.max(3, Math.ceil((delta / (Math.PI / 2)) * 6));
          const pts: ImportPoint[] = [];
          for (let i = 0; i <= steps; i++) {
            const ang = a1 + dirSign * (delta * i) / steps;
            pts.push(apply(local, { x: Math.cos(ang) * r, y: Math.sin(ang) * r, z: 0 }));
          }
          return { points: pts, closed: false };
        }
        if (basis.type === "IFCPOLYLINE" || basis.type === "IFCINDEXEDPOLYCURVE") {
          return this.readCurve3d(curve.args[0], frame, depth + 1);
        }
        return null;
      }
      default:
        return null;
    }
  }
}

/** Sample a 3-point circular arc in 3D from `a` through `mid` to `b`. Falls back to `[a, mid, b]` if collinear. */
function sampleArc3Points(a: ImportPoint, mid: ImportPoint, b: ImportPoint, segments: number): ImportPoint[] {
  const u = { x: mid.x - a.x, y: mid.y - a.y, z: mid.z - a.z };
  const v = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z };
  const n = cross(u, v);
  const n2 = dot(n, n);
  if (n2 < 1e-8) return [a, mid, b];
  const u2 = dot(u, u);
  const v2 = dot(v, v);
  // Circumcenter of triangle (a, mid, b) in 3D: a + (u2*(v×n) + v2*(n×u)) / (2*n2)
  const term1 = mul(cross(v, n), u2);
  const term2 = mul(cross(n, u), v2);
  const center = add(a, mul(add(term1, term2), 1 / (2 * n2)));
  const rVec = { x: a.x - center.x, y: a.y - center.y, z: a.z - center.z };
  const r = Math.hypot(rVec.x, rVec.y, rVec.z);
  if (!(r > 1e-4)) return [a, mid, b];
  const e1 = mul(rVec, 1 / r);
  const normal = norm(n);
  const e2 = norm(cross(normal, e1));
  const angOf = (p: ImportPoint): number => {
    const d = { x: p.x - center.x, y: p.y - center.y, z: p.z - center.z };
    let ang = Math.atan2(dot(d, e2), dot(d, e1));
    if (ang < 0) ang += Math.PI * 2;
    return ang;
  };
  const aMid = angOf(mid);
  const aEnd = angOf(b);
  // Choose arc direction from 0 to aEnd that passes through aMid.
  const ccwSweep = aMid <= aEnd ? aEnd : -(Math.PI * 2 - aEnd);
  const steps = Math.max(2, segments);
  const out: ImportPoint[] = [];
  for (let i = 0; i <= steps; i++) {
    const ang = (ccwSweep * i) / steps;
    out.push(add(center, add(mul(e1, Math.cos(ang) * r), mul(e2, Math.sin(ang) * r))));
  }
  return out;
}

function hasArcs(segments: readonly StepToken[] | null): boolean {
  return segments?.some((s) => s.kind === "typed" && s.type === "IFCARCINDEX") ?? false;
}

/**
 * The points (1-based) an IfcIndexedPolyCurve's straight segments run through, in order, the closing point left off.
 * Null when the segments don't run on from one another as one line through each point once, or name a point that
 * isn't there: the points as stored are then not the outline.
 */
function indexedPath(segments: readonly StepToken[], count: number): number[] | null {
  const path: number[] = [];
  for (const segment of segments) {
    if (segment.kind !== "typed" || segment.type !== "IFCLINEINDEX" || segment.value.kind !== "list") return null;
    const run: number[] = [];
    for (const item of segment.value.items) {
      if (item.kind !== "number" || !Number.isInteger(item.value) || item.value < 1 || item.value > count) return null;
      run.push(item.value);
    }
    if (run.length < 2) return null;
    if (path.length === 0) path.push(...run);
    else if (run[0] === path[path.length - 1]) path.push(...run.slice(1));
    else return null;
  }
  if (path.length > 1 && path[0] === path[path.length - 1]) path.pop();
  return new Set(path).size === path.length ? path : null;
}

export function boundsOf(points: readonly ImportPoint[]): { min: ImportPoint; max: ImportPoint } | null {
  if (points.length === 0) return null;
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const p of points) {
    min.x = Math.min(min.x, p.x);
    min.y = Math.min(min.y, p.y);
    min.z = Math.min(min.z, p.z);
    max.x = Math.max(max.x, p.x);
    max.y = Math.max(max.y, p.y);
    max.z = Math.max(max.z, p.z);
  }
  return { min, max };
}

/**
 * The box of host-frame points as `frame` sees them: from its origin, along
 * its own axes (`apply` undone; a frame's axes are unit vectors at right
 * angles). One pass and no second list of points, since a mesh has many.
 */
export function boundsIn(frame: Frame, points: readonly ImportPoint[]): { min: ImportPoint; max: ImportPoint } | null {
  if (points.length === 0) return null;
  const { o, x: ax, y: ay, z: az } = frame;
  const min = { x: Infinity, y: Infinity, z: Infinity };
  const max = { x: -Infinity, y: -Infinity, z: -Infinity };
  for (const p of points) {
    const dx = p.x - o.x;
    const dy = p.y - o.y;
    const dz = p.z - o.z;
    const x = ax.x * dx + ax.y * dy + ax.z * dz;
    const y = ay.x * dx + ay.y * dy + ay.z * dz;
    const z = az.x * dx + az.y * dy + az.z * dz;
    min.x = Math.min(min.x, x);
    min.y = Math.min(min.y, y);
    min.z = Math.min(min.z, z);
    max.x = Math.max(max.x, x);
    max.y = Math.max(max.y, y);
    max.z = Math.max(max.z, z);
  }
  return { min, max };
}
