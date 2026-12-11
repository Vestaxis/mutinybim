import type { Alignment3dSpec, BimElement, CantAlignmentSegment, HorizontalAlignmentSegment, Vec2, VerticalAlignmentSegment } from "@permitzip/bim-kernel";
import { $, en, list, real, str, typed, type StepGraph, type StepRef, type StepValue } from "./step";

/**
 * Parametric IFC 4.3 alignment, linear placement, sectioned-solid, and tendon
 * attribute writer.
 *
 * Isolated in its own module so upstream `export.ts` only requires minimal
 * additive hooks while supporting full IFC 4.3 round-trip export of:
 *   - `IfcAlignment` + `IfcAlignmentHorizontal` / `Vertical` / `Cant` + `IfcAlignmentSegment`
 *   - `IfcCompositeCurve` / `IfcGradientCurve` / `IfcSegmentedReferenceCurve`
 *   - `IfcLinearPlacement` / `IfcAxis2PlacementLinear` / `IfcPointByDistanceExpression`
 *   - `IfcSectionedSolidHorizontal` (multi-station outer + void profiles)
 *   - `IfcTendon` own prestress attributes (`SteelGrade`, `NominalDiameter`, `CrossSectionArea`, `TensionForce`, `MinCurvatureRadius`)
 */

export interface ExportedAlignmentInfo {
  readonly elementId: string;
  readonly productRef: StepRef;
  readonly productGuid: string;
  readonly directrixRef: StepRef;
  readonly frameRef: StepRef;
  readonly floorMm: number;
  readonly spec: Alignment3dSpec;
}

export interface AlignmentProfileStation {
  readonly distanceAlongMm: number;
  readonly outer: readonly Vec2[];
  readonly holes?: readonly (readonly Vec2[])[];
}

export interface LinearPlacementSpec {
  readonly alignmentId: string;
  readonly distanceAlongMm: number;
  readonly offsetLateralMm?: number;
  readonly offsetVerticalMm?: number;
}

export interface AlignmentExportContext {
  readonly g: StepGraph;
  readonly context: StepRef;
  readonly derivedGuid: (key: string) => string;
  readonly relGuid: (entity: string, ends: readonly string[]) => string;
}

function pt2(g: StepGraph, x: number, y: number): StepRef {
  return g.add("IFCCARTESIANPOINT", [list([real(x), real(y)])]);
}

function dir2(g: StepGraph, x: number, y: number): StepRef {
  const l = Math.hypot(x, y);
  return g.add("IFCDIRECTION", [list([real(l > 1e-12 ? x / l : 1), real(l > 1e-12 ? y / l : 0)])]);
}

function axis2d(g: StepGraph, x: number, y: number, angleRad: number): StepRef {
  return g.add("IFCAXIS2PLACEMENT2D", [pt2(g, x, y), dir2(g, Math.cos(angleRad), Math.sin(angleRad))]);
}

function writeHorizontalSegmentCurve(g: StepGraph, seg: HorizontalAlignmentSegment, isLast: boolean): StepRef {
  const placement = axis2d(g, seg.startPoint.x, seg.startPoint.y, seg.startDirectionRad);
  const transition = en(isLast ? "DISCONTINUOUS" : "CONTSAMEGRADIENTSAMECURVATURE");
  let parentCurve: StepRef;
  let segStart = 0;
  let segLen = seg.lengthMm;

  if (seg.kind === "line") {
    const origin = pt2(g, 0, 0);
    const vec = g.add("IFCVECTOR", [dir2(g, 1, 0), real(1)]);
    parentCurve = g.add("IFCLINE", [origin, vec]);
  } else if (seg.kind === "circular_arc") {
    const r = seg.startRadiusMm ?? seg.endRadiusMm ?? 1e6;
    const absR = Math.abs(r);
    const sign = r >= 0 ? 1 : -1;
    // Circle centered at (0, +sign*R) in segment local frame so start tangent is +X and curves toward +sign*Y.
    const circlePos = axis2d(g, 0, sign * absR, sign > 0 ? -Math.PI / 2 : Math.PI / 2);
    parentCurve = g.add("IFCCIRCLE", [circlePos, real(absR)]);
    segStart = 0;
    segLen = sign * seg.lengthMm;
  } else {
    // Clothoid / cubic spiral: IFC ClothoidConstant A where R * s = A^2 (sign gives curvature direction).
    const r0 = seg.startRadiusMm && Math.abs(seg.startRadiusMm) > 1e-3 && Number.isFinite(seg.startRadiusMm) ? seg.startRadiusMm : 0;
    const r1 = seg.endRadiusMm && Math.abs(seg.endRadiusMm) > 1e-3 && Number.isFinite(seg.endRadiusMm) ? seg.endRadiusMm : 0;
    const k0 = r0 !== 0 ? 1 / r0 : 0;
    const k1 = r1 !== 0 ? 1 / r1 : 0;
    const dk = (k1 - k0) / Math.max(1, seg.lengthMm);
    if (Math.abs(dk) < 1e-15) {
      const origin = pt2(g, 0, 0);
      const vec = g.add("IFCVECTOR", [dir2(g, 1, 0), real(1)]);
      parentCurve = g.add("IFCLINE", [origin, vec]);
    } else {
      const aMag = Math.sqrt(1 / Math.abs(dk));
      const aSigned = dk >= 0 ? aMag : -aMag;
      const clothPos = axis2d(g, 0, 0, 0);
      parentCurve = g.add("IFCCLOTHOID", [clothPos, real(aSigned)]);
      segStart = k0 / dk;
      segLen = seg.lengthMm;
    }
  }

  return g.add("IFCCURVESEGMENT", [
    transition,
    placement,
    typed("IFCLENGTHMEASURE", real(segStart)),
    typed("IFCLENGTHMEASURE", real(segLen)),
    parentCurve,
  ]);
}

function writeVerticalSegmentCurve(g: StepGraph, seg: VerticalAlignmentSegment, floorMm: number, isLast: boolean): StepRef {
  const z0 = seg.startHeightMm - floorMm;
  const g0 = seg.startGradient;
  const g1 = seg.endGradient ?? g0;
  const L = Math.max(1e-3, seg.horizontalLengthMm);
  const transition = en(isLast ? "DISCONTINUOUS" : "CONTSAMEGRADIENT");

  if (seg.kind === "constant_gradient" || Math.abs(g1 - g0) < 1e-9) {
    const slopeAngle = Math.atan(g0);
    const placement = axis2d(g, seg.startDistMm, z0, slopeAngle);
    const vec = g.add("IFCVECTOR", [dir2(g, 1, 0), real(1)]);
    const line = g.add("IFCLINE", [pt2(g, 0, 0), vec]);
    const arcLen = L * Math.hypot(1, g0);
    return g.add("IFCCURVESEGMENT", [
      transition,
      placement,
      typed("IFCLENGTHMEASURE", real(0)),
      typed("IFCLENGTHMEASURE", real(arcLen)),
      line,
    ]);
  }

  // Parabolic (or shallow circular) vertical curve written as an exact IFC 4.3 IfcPolynomialCurve
  // in (s_local, z_local) space: x(u) = u, y(u) = g0*u + ((g1 - g0)/(2*L))*u^2.
  const placement = axis2d(g, seg.startDistMm, z0, 0);
  const c2 = (g1 - g0) / (2 * L);
  const poly = g.add("IFCPOLYNOMIALCURVE", [
    axis2d(g, 0, 0, 0),
    list([real(0), real(1)]),
    list([real(0), real(g0), real(c2)]),
    $,
  ]);
  return g.add("IFCCURVESEGMENT", [
    transition,
    placement,
    typed("IFCPARAMETERVALUE", real(0)),
    typed("IFCPARAMETERVALUE", real(L)),
    poly,
  ]);
}

/**
 * Extracts an `Alignment3dSpec` from any pack element that stores one (e.g. `bridge.alignment`).
 */
export function extractAlignmentSpec(el: BimElement): Alignment3dSpec | null {
  const raw: unknown = Reflect.get(el, "alignmentSpec");
  if (typeof raw !== "object" || raw === null) return null;
  const horiz: unknown = Reflect.get(raw, "horizontal");
  if (!Array.isArray(horiz) || horiz.length === 0) return null;
  return raw as Alignment3dSpec;
}

/**
 * Writes IFC 4.3 `IfcCompositeCurve` -> `IfcGradientCurve` -> `IfcSegmentedReferenceCurve`
 * geometric representation for an `Alignment3dSpec`.
 */
export function writeAlignmentCurveRepresentation(
  ctx: AlignmentExportContext,
  spec: Alignment3dSpec,
  floorMm: number,
): { readonly representation: StepRef; readonly directrixRef: StepRef } {
  const { g, context } = ctx;
  const hSegs = spec.horizontal.map((s, i) => writeHorizontalSegmentCurve(g, s, i === spec.horizontal.length - 1));
  const horizCurve = g.add("IFCCOMPOSITECURVE", [list(hSegs), en("FALSE")]);
  let directrixRef = horizCurve;

  if (spec.vertical && spec.vertical.length > 0) {
    const vSegs = spec.vertical.map((s, i) => writeVerticalSegmentCurve(g, s, floorMm, i === spec.vertical!.length - 1));
    directrixRef = g.add("IFCGRADIENTCURVE", [list(vSegs), en("FALSE"), horizCurve, $]);
  }

  if (spec.cant && spec.cant.length > 0) {
    // Emit a segmented reference curve referencing the vertical/horizontal base curve with cant segment markers.
    const cSegs = spec.cant.map((c, i) => {
      const placement = axis2d(g, c.startDistMm, 0, 0);
      const line = g.add("IFCLINE", [pt2(g, 0, 0), g.add("IFCVECTOR", [dir2(g, 1, 0), real(1)])]);
      return g.add("IFCCURVESEGMENT", [
        en(i === spec.cant!.length - 1 ? "DISCONTINUOUS" : "CONTSAMEGRADIENT"),
        placement,
        typed("IFCLENGTHMEASURE", real(0)),
        typed("IFCLENGTHMEASURE", real(c.horizontalLengthMm)),
        line,
      ]);
    });
    directrixRef = g.add("IFCSEGMENTEDREFERENCECURVE", [list(cSegs), en("FALSE"), directrixRef, $]);
  }

  const axisRep = g.add("IFCSHAPEREPRESENTATION", [context, str("Axis"), str("Curve3D"), list([directrixRef])]);
  const representation = g.add("IFCPRODUCTDEFINITIONSHAPE", [$, $, list([axisRep])]);
  return { representation, directrixRef };
}

/**
 * Emits IFC 4.3 semantic business-logic alignment decomposition
 * (`IfcAlignmentHorizontal`, `IfcAlignmentVertical`, `IfcAlignmentCant`, `IfcAlignmentSegment`)
 * nested under an already-written `IfcAlignment` product via `IfcRelNests`.
 */
export function writeAlignmentSemanticDecomposition(
  ctx: AlignmentExportContext,
  info: ExportedAlignmentInfo,
): void {
  const { g, derivedGuid, relGuid } = ctx;
  const nestedLayouts: StepRef[] = [];

  if (info.spec.horizontal.length > 0) {
    const hGuid = derivedGuid(`alignment-h:${info.elementId}`);
    const hRef = g.add("IFCALIGNMENTHORIZONTAL", [str(hGuid), $, str("Horizontal"), $, $, $, $]);
    nestedLayouts.push(hRef);
    const segRefs = info.spec.horizontal.map((seg, i) => {
      const segGuid = derivedGuid(`alignment-h-seg:${info.elementId}:${i}`);
      const pt = pt2(g, seg.startPoint.x, seg.startPoint.y);
      const kindMap: Record<HorizontalAlignmentSegment["kind"], string> = {
        line: "LINE",
        circular_arc: "CIRCULARARC",
        clothoid: "CLOTHOID",
        cubic_spiral: "CUBIC",
        bloss_curve: "BLOSSCURVE",
        cosine_spiral: "COSINECURVE",
        sine_spiral: "SINECURVE",
      };
      const design = g.add("IFCALIGNMENTHORIZONTALSEGMENT", [
        $,
        $,
        pt,
        real(seg.startDirectionRad),
        real(seg.startRadiusMm ?? 0),
        real(seg.endRadiusMm ?? 0),
        real(seg.lengthMm),
        $,
        en(kindMap[seg.kind] ?? "LINE"),
      ]);
      return g.add("IFCALIGNMENTSEGMENT", [str(segGuid), $, str(`H-${i + 1}`), $, $, $, $, design]);
    });
    g.add("IFCRELNESTS", [str(relGuid("IfcRelNests", [hGuid, ...info.spec.horizontal.map((_, i) => `h${i}`)])), $, $, $, hRef, list(segRefs)]);
  }

  if (info.spec.vertical && info.spec.vertical.length > 0) {
    const vGuid = derivedGuid(`alignment-v:${info.elementId}`);
    const vRef = g.add("IFCALIGNMENTVERTICAL", [str(vGuid), $, str("Vertical"), $, $, $, $]);
    nestedLayouts.push(vRef);
    const segRefs = info.spec.vertical.map((seg, i) => {
      const segGuid = derivedGuid(`alignment-v-seg:${info.elementId}:${i}`);
      const kindMap: Record<VerticalAlignmentSegment["kind"], string> = {
        constant_gradient: "CONSTANTGRADIENT",
        parabolic_arc: "PARABOLICARC",
        circular_arc: "CIRCULARARC",
      };
      const design = g.add("IFCALIGNMENTVERTICALSEGMENT", [
        $,
        $,
        real(seg.startDistMm),
        real(seg.horizontalLengthMm),
        real(seg.startHeightMm - info.floorMm),
        real(seg.startGradient),
        real(seg.endGradient ?? seg.startGradient),
        $,
        en(kindMap[seg.kind] ?? "CONSTANTGRADIENT"),
      ]);
      return g.add("IFCALIGNMENTSEGMENT", [str(segGuid), $, str(`V-${i + 1}`), $, $, $, $, design]);
    });
    g.add("IFCRELNESTS", [str(relGuid("IfcRelNests", [vGuid, ...info.spec.vertical.map((_, i) => `v${i}`)])), $, $, $, vRef, list(segRefs)]);
  }

  if (info.spec.cant && info.spec.cant.length > 0) {
    const cGuid = derivedGuid(`alignment-c:${info.elementId}`);
    const railHeadDist = info.spec.railHeadDistanceMm ?? 1500;
    const cRef = g.add("IFCALIGNMENTCANT", [str(cGuid), $, str("Cant"), $, $, $, $, real(railHeadDist)]);
    nestedLayouts.push(cRef);
    const segRefs = info.spec.cant.map((seg, i) => {
      const segGuid = derivedGuid(`alignment-c-seg:${info.elementId}:${i}`);
      const kindMap: Record<CantAlignmentSegment["kind"], string> = {
        constant_cant: "CONSTANTCANT",
        linear_transition: "LINEARTRANSITION",
        bloss_curve: "BLOSSCURVE",
        cosine_curve: "COSINECURVE",
        sine_curve: "SINECURVE",
      };
      const design = g.add("IFCALIGNMENTCANTSEGMENT", [
        $,
        $,
        real(seg.startDistMm),
        real(seg.horizontalLengthMm),
        real(seg.startCantLeftMm),
        real(seg.endCantLeftMm ?? seg.startCantLeftMm),
        real(seg.startCantRightMm),
        real(seg.endCantRightMm ?? seg.startCantRightMm),
        en(kindMap[seg.kind] ?? "CONSTANTCANT"),
      ]);
      return g.add("IFCALIGNMENTSEGMENT", [str(segGuid), $, str(`C-${i + 1}`), $, $, $, $, design]);
    });
    g.add("IFCRELNESTS", [str(relGuid("IfcRelNests", [cGuid, ...info.spec.cant.map((_, i) => `c${i}`)])), $, $, $, cRef, list(segRefs)]);
  }

  if (nestedLayouts.length > 0) {
    g.add("IFCRELNESTS", [
      str(relGuid("IfcRelNests", [info.productGuid, `layouts:${info.elementId}`])),
      $,
      $,
      $,
      info.productRef,
      list(nestedLayouts),
    ]);
  }
}

function closedPolyline2d(g: StepGraph, pts: readonly Vec2[]): StepRef {
  const refs = pts.map((p) => pt2(g, p.x, p.y));
  if (refs.length > 0) refs.push(refs[0]!);
  return g.add("IFCPOLYLINE", [list(refs)]);
}

/**
 * Extracts parametric alignment-swept profile stations from a deck/corridor record
 * (`bridgeDeck` or `railTrack`), if present.
 */
export function extractSectionedSolidSpec(
  el: BimElement,
): { readonly alignmentId: string; readonly profileStations: readonly AlignmentProfileStation[] } | null {
  for (const prop of ["bridgeDeck", "railTrack"]) {
    const obj: unknown = Reflect.get(el, prop);
    if (typeof obj !== "object" || obj === null) continue;
    const alignmentId: unknown = Reflect.get(obj, "alignmentId");
    const stations: unknown = Reflect.get(obj, "profileStations");
    if (typeof alignmentId === "string" && alignmentId.length > 0 && Array.isArray(stations) && stations.length >= 2) {
      return { alignmentId, profileStations: stations as readonly AlignmentProfileStation[] };
    }
  }
  return null;
}

/**
 * Writes an IFC 4.3 `IfcSectionedSolidHorizontal` body representation along an exported alignment directrix.
 */
export function writeSectionedSolidHorizontalBody(
  g: StepGraph,
  context: StepRef,
  directrixRef: StepRef,
  stations: readonly AlignmentProfileStation[],
): StepRef {
  const profileRefs: StepRef[] = [];
  const positionRefs: StepRef[] = [];

  for (const st of stations) {
    const outerCurve = closedPolyline2d(g, st.outer);
    const profRef =
      st.holes && st.holes.length > 0
        ? g.add("IFCARBITRARYPROFILEDEFWITHVOIDS", [
            en("AREA"),
            $,
            outerCurve,
            list(st.holes.map((h) => closedPolyline2d(g, h))),
          ])
        : g.add("IFCARBITRARYCLOSEDPROFILEDEF", [en("AREA"), $, outerCurve]);
    profileRefs.push(profRef);

    const pde = g.add("IFCPOINTBYDISTANCEEXPRESSION", [
      typed("IFCLENGTHMEASURE", real(st.distanceAlongMm)),
      $,
      $,
      $,
      directrixRef,
    ]);
    const linAxis = g.add("IFCAXIS2PLACEMENTLINEAR", [pde, $, $]);
    positionRefs.push(linAxis);
  }

  const solid = g.add("IFCSECTIONEDSOLIDHORIZONTAL", [directrixRef, list(profileRefs), list(positionRefs)]);
  const rep = g.add("IFCSHAPEREPRESENTATION", [context, str("Body"), str("AdvancedSweptSolid"), list([solid])]);
  return g.add("IFCPRODUCTDEFINITIONSHAPE", [$, $, list([rep])]);
}

/**
 * Extracts linear placement coordinates (`alignmentId`, `distanceAlongMm`, optional lateral/vertical offsets)
 * from any element that stores `linearPlacement` (e.g., OLE masts, signals, balises, referents, bearings).
 */
export function extractLinearPlacement(el: BimElement): LinearPlacementSpec | null {
  const direct: unknown = Reflect.get(el, "linearPlacement");
  const candidate =
    typeof direct === "object" && direct !== null
      ? direct
      : (["railOle", "railSignal", "bridgeBearing", "bridgeAccessory"]
          .map((k) => {
            const sub: unknown = Reflect.get(el, k);
            return typeof sub === "object" && sub !== null ? Reflect.get(sub, "linearPlacement") : undefined;
          })
          .find((v) => typeof v === "object" && v !== null) ?? null);
  if (typeof candidate !== "object" || candidate === null) return null;
  const alignmentId: unknown = Reflect.get(candidate, "alignmentId");
  const distanceAlongMm: unknown = Reflect.get(candidate, "distanceAlongMm");
  if (typeof alignmentId !== "string" || typeof distanceAlongMm !== "number" || !Number.isFinite(distanceAlongMm)) return null;
  const lat: unknown = Reflect.get(candidate, "offsetLateralMm");
  const vert: unknown = Reflect.get(candidate, "offsetVerticalMm");
  return {
    alignmentId,
    distanceAlongMm,
    ...(typeof lat === "number" && Number.isFinite(lat) ? { offsetLateralMm: lat } : {}),
    ...(typeof vert === "number" && Number.isFinite(vert) ? { offsetVerticalMm: vert } : {}),
  };
}

/**
 * Emits `IfcLinearPlacement(PlacementRelTo, RelativePlacement, CartesianPosition)` referencing
 * an exported alignment directrix curve.
 */
export function writeLinearPlacement(
  g: StepGraph,
  placementRelTo: StepRef | null,
  directrixRef: StepRef,
  lp: LinearPlacementSpec,
): StepRef {
  const pde = g.add("IFCPOINTBYDISTANCEEXPRESSION", [
    typed("IFCLENGTHMEASURE", real(lp.distanceAlongMm)),
    lp.offsetLateralMm !== undefined ? real(lp.offsetLateralMm) : $,
    lp.offsetVerticalMm !== undefined ? real(lp.offsetVerticalMm) : $,
    $,
    directrixRef,
  ]);
  const axis = g.add("IFCAXIS2PLACEMENTLINEAR", [pde, $, $]);
  return g.add("IFCLINEARPLACEMENT", [placementRelTo ?? $, axis, $]);
}

/**
 * Extracts `IfcTendon` own attributes (`SteelGrade`, `NominalDiameter`, `CrossSectionArea`,
 * `TensionForce`, `MinCurvatureRadius`) from a tendon record.
 */
export function extractTendonOwnAttributes(el: BimElement): Record<string, number | StepValue> {
  const extra: Record<string, number | StepValue> = {};
  const spec: unknown = Reflect.get(el, "bridgeTendon");
  if (typeof spec !== "object" || spec === null) return extra;
  const dia: unknown = Reflect.get(spec, "nominalDiameterMm");
  const strands: unknown = Reflect.get(spec, "strandCount");
  const grade: unknown = Reflect.get(spec, "steelGrade");
  const forceKn: unknown = Reflect.get(spec, "jackingForceKn");
  const minR: unknown = Reflect.get(spec, "minBendRadiusMm");

  if (typeof grade === "string" && grade.trim()) extra.SteelGrade = str(grade.trim());
  if (typeof dia === "number" && Number.isFinite(dia) && dia > 0) {
    extra.NominalDiameter = dia;
    const count = typeof strands === "number" && Number.isFinite(strands) && strands > 0 ? strands : 1;
    extra.CrossSectionArea = Math.round(((Math.PI * dia * dia) / 4) * count * 100) / 100;
  }
  if (typeof forceKn === "number" && Number.isFinite(forceKn) && forceKn > 0) {
    // IFC Force measure in Newtons (kN -> N).
    extra.TensionForce = Math.round(forceKn * 1000);
  }
  if (typeof minR === "number" && Number.isFinite(minR) && minR > 0) {
    extra.MinCurvatureRadius = minR;
  }
  return extra;
}
