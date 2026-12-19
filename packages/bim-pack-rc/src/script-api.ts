import type { Command } from "@permitzip/bim-kernel";
import { measureIn, type Measure } from "@permitzip/bim-units";

/** Minimal script-context surface required by the rc helper API (structurally compatible with @permitzip/bim-script ScriptContext). */
export interface RcScriptContext {
  readonly model: {
    levels(): readonly { readonly id: string; readonly name: string }[];
  };
  edit(command: Command): void;
  read(id: string, input?: Readonly<Record<string, unknown>>): unknown;
  calc(request: { readonly calc: string; readonly inputs: Readonly<Record<string, unknown>> }): unknown;
}

function resolveLevelId(ctx: RcScriptContext, nameOrId: string): string {
  const levels = ctx.model.levels();
  const exact = levels.find((l) => l.id === nameOrId || l.name === nameOrId);
  if (exact) return exact.id;
  const lower = nameOrId.toLowerCase();
  const ci = levels.find((l) => l.name.toLowerCase() === lower);
  if (ci) return ci.id;
  throw new Error(`Unknown level "${nameOrId}". Available: ${levels.map((l) => l.name).join(", ") || "(none)"}.`);
}

/**
 * `rc`: Cast-in-place reinforced concrete assemblies, construction joints
 * (kickers), penetrations/spigots, BS 8666 / ISO 3766 3D rebar sets,
 * greenline/redline structural edits, Bar Bending Schedule takeoffs, and
 * cover/clash/lap calculations.
 *
 * Keeps `@permitzip/bim-script` strictly free of direct pack imports by
 * issuing registered `@permitzip/bim-pack-rc` commands (`rc.*`), reads
 * (`rc.bbs_schedule`, `rc.structure_summary`), and calcs
 * (`rc.steel_concrete_ratio`, `rc.lap_length_check`).
 */

function lengthMm(value: Measure | number, what: string): number {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${what} must be a finite number.`);
    return Math.round(value * 1000) / 1000;
  }
  if (value.kind !== "length") throw new Error(`${what} must be a length measure, got ${value.kind}.`);
  return Math.round(measureIn(value, "mm") * 1000) / 1000;
}

function slugId(prefix: string, name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
  return `${prefix}-${slug || "item"}`;
}

export type RcConcreteRole =
  | "apron_slab"
  | "cutoff_toe"
  | "back_wall"
  | "wingwall"
  | "haunch"
  | "footing"
  | "pier"
  | "abutment"
  | "culvert_wall"
  | "culvert_roof"
  | "generic";

export type RcRebarShapeCode = "00" | "11" | "12" | "13" | "21" | "25" | "26" | "31" | "32" | "33" | "51" | "63" | "99";
export type RcRebarLayer = "T1" | "T2" | "B1" | "B2" | "NF1" | "NF2" | "NF3" | "FF1" | "FF2" | "FF3" | "SF" | "EF" | "LINK" | "OTHER";

export interface RcVec3Input {
  readonly x: Measure | number;
  readonly y: Measure | number;
  readonly z: Measure | number;
}

export interface RcDir3Input {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface RcConcreteRegionInput {
  readonly id: string;
  readonly name: string;
  readonly role: RcConcreteRole;
  readonly minX: Measure | number;
  readonly maxX: Measure | number;
  readonly minY: Measure | number;
  readonly maxY: Measure | number;
  readonly baseZ: Measure | number;
  readonly topZ: Measure | number;
  readonly topSlope?: {
    readonly axis: "x" | "y";
    readonly startZ: Measure | number;
    readonly endZ: Measure | number;
  };
}

export interface RcConcreteStructureSpec {
  readonly id?: string;
  readonly level?: string;
  readonly name: string;
  readonly concreteGrade?: string;
  readonly nominalCover: Measure | number;
  readonly translucent?: boolean;
  readonly note?: string;
  readonly regions: readonly RcConcreteRegionInput[];
}

export interface RcUpdateConcreteStructurePatch {
  readonly name?: string;
  readonly concreteGrade?: string;
  readonly nominalCover?: Measure | number;
  readonly translucent?: boolean;
  readonly note?: string;
  readonly regions?: readonly RcConcreteRegionInput[];
}

export interface RcConstructionJointSpec {
  readonly id?: string;
  readonly level?: string;
  readonly hostId: string;
  readonly name?: string;
  readonly label?: string;
  readonly elevation: Measure | number;
  readonly baseSlabTopZ?: Measure | number;
  readonly regionIds?: readonly string[];
  readonly note?: string;
}

export interface RcMoveConstructionJointSpec {
  readonly deltaZ?: Measure | number;
  readonly elevation?: Measure | number;
  readonly kickerHeight?: Measure | number;
  readonly note?: string;
}

export interface RcPenetrationSpec {
  readonly id?: string;
  readonly level?: string;
  readonly hostId: string;
  readonly regionId: string;
  readonly name: string;
  readonly shape: "circle" | "rectangle";
  readonly throughAxis: "x" | "y";
  readonly centerU: Measure | number;
  readonly centerZ: Measure | number;
  readonly diameter?: Measure | number;
  readonly width?: Measure | number;
  readonly height?: Measure | number;
  readonly note?: string;
}

export interface RcUpdatePenetrationPatch {
  readonly name?: string;
  readonly centerU?: Measure | number;
  readonly centerZ?: Measure | number;
  readonly diameter?: Measure | number;
  readonly width?: Measure | number;
  readonly height?: Measure | number;
  readonly note?: string;
}

export interface RcRebarDimsInput {
  readonly A?: Measure | number;
  readonly B?: Measure | number;
  readonly C?: Measure | number;
  readonly D?: Measure | number;
  readonly E?: Measure | number;
  readonly R?: Measure | number;
}

export interface RcRebarFrameInput {
  readonly origin: RcVec3Input;
  readonly uAxis: RcDir3Input;
  readonly vAxis: RcDir3Input;
  readonly distributionAxis: RcDir3Input;
}

export interface RcRebarSetSpec {
  readonly id?: string;
  readonly level?: string;
  readonly hostId: string;
  readonly barMark: string;
  readonly markRange?: string;
  readonly shapeCode: RcRebarShapeCode;
  readonly diameter: Measure | number;
  readonly steelGrade?: string;
  readonly barSurface?: "PLAIN" | "TEXTURED";
  readonly layer: RcRebarLayer;
  readonly cover?: Measure | number;
  readonly bendRadius?: Measure | number;
  readonly dims: RcRebarDimsInput;
  readonly dimsEnd?: RcRebarDimsInput;
  readonly customLocalPoints?: readonly RcVec3Input[];
  readonly frame: RcRebarFrameInput;
  readonly count: number;
  readonly spacing: Measure | number;
  readonly inverted?: boolean;
  readonly lapWithMark?: string;
  readonly note?: string;
}

export interface RcUpdateRebarSetPatch {
  readonly barMark?: string;
  readonly markRange?: string;
  readonly shapeCode?: RcRebarShapeCode;
  readonly diameter?: Measure | number;
  readonly layer?: RcRebarLayer;
  readonly cover?: Measure | number;
  readonly bendRadius?: Measure | number;
  readonly dims?: RcRebarDimsInput;
  readonly dimsEnd?: RcRebarDimsInput;
  readonly frame?: RcRebarFrameInput;
  readonly count?: number;
  readonly spacing?: Measure | number;
  readonly inverted?: boolean;
  readonly lapWithMark?: string;
  readonly note?: string;
}

export interface RcExtendRebarSetPatch {
  readonly count?: number;
  readonly spacing?: Measure | number;
  readonly originShift?: RcVec3Input;
  readonly dims?: RcRebarDimsInput;
  readonly dimsEnd?: RcRebarDimsInput;
  readonly note?: string;
}

export interface RcMoveRebarBarEntry {
  readonly index: number;
  readonly delta: RcVec3Input;
  readonly dimsOverride?: RcRebarDimsInput;
  readonly layerOverride?: RcRebarLayer;
}

export interface RcAddRebarBarEntry {
  readonly id?: string;
  readonly offsetAlongDist?: Measure | number;
  readonly absoluteOrigin?: RcVec3Input;
  readonly layer?: RcRebarLayer;
  readonly dimsOverride?: RcRebarDimsInput;
}

export interface RcAddRebarBarsSpec {
  readonly bars: readonly RcAddRebarBarEntry[];
  readonly lapWithMark?: string;
  readonly note?: string;
}

export interface RcInvertRebarLayoutSpec {
  readonly inverted?: boolean;
  readonly originShift?: RcVec3Input;
  readonly dims?: RcRebarDimsInput;
  readonly note?: string;
}

function mapVec3(v: RcVec3Input, label: string): { x: number; y: number; z: number } {
  return {
    x: lengthMm(v.x, `${label}.x`),
    y: lengthMm(v.y, `${label}.y`),
    z: lengthMm(v.z, `${label}.z`),
  };
}

function mapDims(dims: RcRebarDimsInput, label: string): Record<string, number> {
  const out: Record<string, number> = {};
  if (dims.A !== undefined) out.A = lengthMm(dims.A, `${label}.A`);
  if (dims.B !== undefined) out.B = lengthMm(dims.B, `${label}.B`);
  if (dims.C !== undefined) out.C = lengthMm(dims.C, `${label}.C`);
  if (dims.D !== undefined) out.D = lengthMm(dims.D, `${label}.D`);
  if (dims.E !== undefined) out.E = lengthMm(dims.E, `${label}.E`);
  if (dims.R !== undefined) out.R = lengthMm(dims.R, `${label}.R`);
  return out;
}

function mapFrame(frame: RcRebarFrameInput, label: string) {
  return {
    originMm: mapVec3(frame.origin, `${label}.origin`),
    uAxis: frame.uAxis,
    vAxis: frame.vAxis,
    distributionAxis: frame.distributionAxis,
  };
}

function mapRegion(r: RcConcreteRegionInput, idx: number) {
  return {
    id: r.id,
    name: r.name,
    role: r.role,
    minXMm: lengthMm(r.minX, `region[${idx}].minX`),
    maxXMm: lengthMm(r.maxX, `region[${idx}].maxX`),
    minYMm: lengthMm(r.minY, `region[${idx}].minY`),
    maxYMm: lengthMm(r.maxY, `region[${idx}].maxY`),
    baseZMm: lengthMm(r.baseZ, `region[${idx}].baseZ`),
    topZMm: lengthMm(r.topZ, `region[${idx}].topZ`),
    ...(r.topSlope
      ? {
          topSlope: {
            axis: r.topSlope.axis,
            startZMm: lengthMm(r.topSlope.startZ, `region[${idx}].topSlope.startZ`),
            endZMm: lengthMm(r.topSlope.endZ, `region[${idx}].topSlope.endZ`),
          },
        }
      : {}),
  };
}

export const rc = {
  /** Creates a cast-in-place reinforced concrete structure host (`rc.create_concrete_structure`). */
  concreteStructure(ctx: RcScriptContext, spec: RcConcreteStructureSpec): string {
    const levelId = resolveLevelId(ctx, spec.level ?? "Level 1");
    const id = spec.id ?? slugId("rc-host", spec.name);
    ctx.edit({
      type: "rc.create_concrete_structure",
      id,
      levelId,
      name: spec.name,
      ...(spec.concreteGrade !== undefined ? { concreteGrade: spec.concreteGrade } : {}),
      nominalCoverMm: lengthMm(spec.nominalCover, "nominalCover"),
      ...(spec.translucent !== undefined ? { translucent: spec.translucent } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
      regions: spec.regions.map(mapRegion),
    } as unknown as Command);
    return id;
  },

  /** Updates regions, cover, or grade on an existing concrete structure (`rc.update_concrete_structure`). */
  updateConcreteStructure(ctx: RcScriptContext, id: string, patch: RcUpdateConcreteStructurePatch): void {
    ctx.edit({
      type: "rc.update_concrete_structure",
      id,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.concreteGrade !== undefined ? { concreteGrade: patch.concreteGrade } : {}),
      ...(patch.nominalCover !== undefined ? { nominalCoverMm: lengthMm(patch.nominalCover, "nominalCover") } : {}),
      ...(patch.translucent !== undefined ? { translucent: patch.translucent } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
      ...(patch.regions !== undefined ? { regions: patch.regions.map(mapRegion) } : {}),
    } as unknown as Command);
  },

  /** Places a construction joint / kicker pour break (`rc.place_construction_joint`). */
  constructionJoint(ctx: RcScriptContext, spec: RcConstructionJointSpec): string {
    const levelId = resolveLevelId(ctx, spec.level ?? "Level 1");
    const label = spec.label ?? spec.name ?? "C.J.";
    const id = spec.id ?? slugId("rc-cj", label);
    ctx.edit({
      type: "rc.place_construction_joint",
      id,
      levelId,
      hostId: spec.hostId,
      label,
      elevationMm: lengthMm(spec.elevation, "elevation"),
      baseSlabTopZMm: spec.baseSlabTopZ !== undefined ? lengthMm(spec.baseSlabTopZ, "baseSlabTopZ") : 0,
      ...(spec.regionIds !== undefined ? { regionIds: spec.regionIds } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
    return id;
  },

  /** Moves a construction joint vertically (e.g. `deltaZ: units.mm(-50)` for a 150 mm kicker) (`rc.move_construction_joint`). */
  moveConstructionJoint(ctx: RcScriptContext, id: string, spec: RcMoveConstructionJointSpec): void {
    ctx.edit({
      type: "rc.move_construction_joint",
      id,
      ...(spec.deltaZ !== undefined ? { deltaZMm: lengthMm(spec.deltaZ, "deltaZ") } : {}),
      ...(spec.elevation !== undefined ? { elevationMm: lengthMm(spec.elevation, "elevation") } : {}),
      ...(spec.kickerHeight !== undefined ? { kickerHeightMm: lengthMm(spec.kickerHeight, "kickerHeight") } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
  },

  /** Places a circular or rectangular through-wall penetration/spigot (`rc.place_penetration`). */
  penetration(ctx: RcScriptContext, spec: RcPenetrationSpec): string {
    const levelId = resolveLevelId(ctx, spec.level ?? "Level 1");
    const id = spec.id ?? slugId("rc-pen", spec.name);
    ctx.edit({
      type: "rc.place_penetration",
      id,
      levelId,
      hostId: spec.hostId,
      regionId: spec.regionId,
      name: spec.name,
      shape: spec.shape,
      throughAxis: spec.throughAxis,
      centerUMm: lengthMm(spec.centerU, "centerU"),
      centerZMm: lengthMm(spec.centerZ, "centerZ"),
      ...(spec.diameter !== undefined ? { diameterMm: lengthMm(spec.diameter, "diameter") } : {}),
      ...(spec.width !== undefined ? { widthMm: lengthMm(spec.width, "width") } : {}),
      ...(spec.height !== undefined ? { heightMm: lengthMm(spec.height, "height") } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
    return id;
  },

  /** Updates dimensions or position of a concrete penetration/spigot (`rc.update_penetration`). */
  updatePenetration(ctx: RcScriptContext, id: string, patch: RcUpdatePenetrationPatch): void {
    ctx.edit({
      type: "rc.update_penetration",
      id,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.centerU !== undefined ? { centerUMm: lengthMm(patch.centerU, "centerU") } : {}),
      ...(patch.centerZ !== undefined ? { centerZMm: lengthMm(patch.centerZ, "centerZ") } : {}),
      ...(patch.diameter !== undefined ? { diameterMm: lengthMm(patch.diameter, "diameter") } : {}),
      ...(patch.width !== undefined ? { widthMm: lengthMm(patch.width, "width") } : {}),
      ...(patch.height !== undefined ? { heightMm: lengthMm(patch.height, "height") } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
    } as unknown as Command);
  },

  /** Places a BS 8666 / ISO 3766 3D rebar set (`rc.place_rebar_set`). */
  rebarSet(ctx: RcScriptContext, spec: RcRebarSetSpec): string {
    const levelId = resolveLevelId(ctx, spec.level ?? "Level 1");
    const id = spec.id ?? slugId("rc-bar", spec.barMark);
    ctx.edit({
      type: "rc.place_rebar_set",
      id,
      levelId,
      hostId: spec.hostId,
      barMark: spec.barMark,
      ...(spec.markRange !== undefined ? { markRange: spec.markRange } : {}),
      shapeCode: spec.shapeCode,
      diameterMm: lengthMm(spec.diameter, "diameter"),
      ...(spec.steelGrade !== undefined ? { steelGrade: spec.steelGrade } : {}),
      ...(spec.barSurface !== undefined ? { barSurface: spec.barSurface } : {}),
      layer: spec.layer,
      ...(spec.cover !== undefined ? { coverMm: lengthMm(spec.cover, "cover") } : {}),
      ...(spec.bendRadius !== undefined ? { bendRadiusMm: lengthMm(spec.bendRadius, "bendRadius") } : {}),
      dims: mapDims(spec.dims, "dims"),
      ...(spec.dimsEnd !== undefined ? { dimsEnd: mapDims(spec.dimsEnd, "dimsEnd") } : {}),
      ...(spec.customLocalPoints !== undefined
        ? { customLocalPointsMm: spec.customLocalPoints.map((p, i) => mapVec3(p, `customLocalPoints[${i}]`)) }
        : {}),
      frame: mapFrame(spec.frame, "frame"),
      count: spec.count,
      spacingMm: lengthMm(spec.spacing, "spacing"),
      ...(spec.inverted !== undefined ? { inverted: spec.inverted } : {}),
      ...(spec.lapWithMark !== undefined ? { lapWithMark: spec.lapWithMark } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
    return id;
  },

  /** Updates properties of an existing rebar set (`rc.update_rebar_set`). */
  updateRebarSet(ctx: RcScriptContext, id: string, patch: RcUpdateRebarSetPatch): void {
    ctx.edit({
      type: "rc.update_rebar_set",
      id,
      ...(patch.barMark !== undefined ? { barMark: patch.barMark } : {}),
      ...(patch.markRange !== undefined ? { markRange: patch.markRange } : {}),
      ...(patch.shapeCode !== undefined ? { shapeCode: patch.shapeCode } : {}),
      ...(patch.diameter !== undefined ? { diameterMm: lengthMm(patch.diameter, "diameter") } : {}),
      ...(patch.layer !== undefined ? { layer: patch.layer } : {}),
      ...(patch.cover !== undefined ? { coverMm: lengthMm(patch.cover, "cover") } : {}),
      ...(patch.bendRadius !== undefined ? { bendRadiusMm: lengthMm(patch.bendRadius, "bendRadius") } : {}),
      ...(patch.dims !== undefined ? { dims: mapDims(patch.dims, "dims") } : {}),
      ...(patch.dimsEnd !== undefined ? { dimsEnd: mapDims(patch.dimsEnd, "dimsEnd") } : {}),
      ...(patch.frame !== undefined ? { frame: mapFrame(patch.frame, "frame") } : {}),
      ...(patch.count !== undefined ? { count: patch.count } : {}),
      ...(patch.spacing !== undefined ? { spacingMm: lengthMm(patch.spacing, "spacing") } : {}),
      ...(patch.inverted !== undefined ? { inverted: patch.inverted } : {}),
      ...(patch.lapWithMark !== undefined ? { lapWithMark: patch.lapWithMark } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
    } as unknown as Command);
  },

  /** Extends a rebar set's bar count, spacing, or stepped end dimensions (`rc.extend_rebar_set`). */
  extendRebarSet(ctx: RcScriptContext, id: string, patch: RcExtendRebarSetPatch): void {
    ctx.edit({
      type: "rc.extend_rebar_set",
      id,
      ...(patch.count !== undefined ? { count: patch.count } : {}),
      ...(patch.spacing !== undefined ? { spacingMm: lengthMm(patch.spacing, "spacing") } : {}),
      ...(patch.originShift !== undefined ? { originShiftMm: mapVec3(patch.originShift, "originShift") } : {}),
      ...(patch.dims !== undefined ? { dims: mapDims(patch.dims, "dims") } : {}),
      ...(patch.dimsEnd !== undefined ? { dimsEnd: mapDims(patch.dimsEnd, "dimsEnd") } : {}),
      ...(patch.note !== undefined ? { note: patch.note } : {}),
    } as unknown as Command);
  },

  /** Moves specific indexed bars within a rebar set (`rc.move_rebar_bars`). */
  moveRebarBars(ctx: RcScriptContext, id: string, moves: readonly RcMoveRebarBarEntry[], note?: string): void {
    ctx.edit({
      type: "rc.move_rebar_bars",
      id,
      moves: moves.map((m, i) => ({
        index: m.index,
        deltaMm: mapVec3(m.delta, `moves[${i}].delta`),
        ...(m.dimsOverride !== undefined ? { dimsOverride: mapDims(m.dimsOverride, `moves[${i}].dimsOverride`) } : {}),
        ...(m.layerOverride !== undefined ? { layerOverride: m.layerOverride } : {}),
      })),
      ...(note !== undefined ? { note } : {}),
    } as unknown as Command);
  },

  /** Adds individual bars (e.g. `1No. BM12` in `T2` lapping with `BM04`) to a rebar set (`rc.add_rebar_bars`). */
  addRebarBars(ctx: RcScriptContext, id: string, spec: RcAddRebarBarsSpec): void {
    ctx.edit({
      type: "rc.add_rebar_bars",
      id,
      bars: spec.bars.map((b, i) => ({
        ...(b.id !== undefined ? { id: b.id } : {}),
        ...(b.offsetAlongDist !== undefined ? { offsetAlongDistMm: lengthMm(b.offsetAlongDist, `bars[${i}].offsetAlongDist`) } : {}),
        ...(b.absoluteOrigin !== undefined ? { absoluteOriginMm: mapVec3(b.absoluteOrigin, `bars[${i}].absoluteOrigin`) } : {}),
        ...(b.layer !== undefined ? { layer: b.layer } : {}),
        ...(b.dimsOverride !== undefined ? { dimsOverride: mapDims(b.dimsOverride, `bars[${i}].dimsOverride`) } : {}),
      })),
      ...(spec.lapWithMark !== undefined ? { lapWithMark: spec.lapWithMark } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
  },

  /** Inverts a rebar layout (e.g. NCR-2 inverted spigot/inlet detail) (`rc.invert_rebar_layout`). */
  invertRebarLayout(ctx: RcScriptContext, id: string, spec: RcInvertRebarLayoutSpec = {}): void {
    ctx.edit({
      type: "rc.invert_rebar_layout",
      id,
      ...(spec.inverted !== undefined ? { inverted: spec.inverted } : {}),
      ...(spec.originShift !== undefined ? { originShiftMm: mapVec3(spec.originShift, "originShift") } : {}),
      ...(spec.dims !== undefined ? { dims: mapDims(spec.dims, "dims") } : {}),
      ...(spec.note !== undefined ? { note: spec.note } : {}),
    } as unknown as Command);
  },

  /** Reads the live BS 8666 / ISO 3766 Bar Bending Schedule (`rc.bbs_schedule`).
   * Mixed lengths have a null set cut length. Use each row's cuts for quantities by mark, layer and length. */
  bbsSchedule(ctx: RcScriptContext, options: { readonly hostId?: string } = {}): unknown {
    return ctx.read("rc.bbs_schedule", options);
  },

  /** Reads concrete pour volumes (split at C.J.), void deduction, and steel ratio (`rc.structure_summary`). */
  structureSummary(ctx: RcScriptContext, hostId: string): unknown {
    return ctx.read("rc.structure_summary", { hostId });
  },

  /** Computes reinforcement ratio in kg steel per m³ concrete (`rc.steel_concrete_ratio`). */
  steelConcreteRatio(ctx: RcScriptContext, input: { readonly steelMassKg: number; readonly concreteVolumeM3: number }): unknown {
    return ctx.calc({
      calc: "rc.steel_concrete_ratio",
      inputs: { steelMassKg: input.steelMassKg, concreteVolumeM3: input.concreteVolumeM3 },
    });
  },

  /** Screens a lap against the greater of the selected multiple of bar diameter (default 40) and 300 mm. Verify the design lap separately (`rc.lap_length_check`). */
  lapLengthCheck(ctx: RcScriptContext, input: { readonly diameter: Measure | number; readonly multiplierD?: number; readonly providedLap: Measure | number }): unknown {
    return ctx.calc({
      calc: "rc.lap_length_check",
      inputs: {
        diameterMm: lengthMm(input.diameter, "diameter"),
        ...(input.multiplierD !== undefined ? { multiplierD: input.multiplierD } : {}),
        providedLapMm: lengthMm(input.providedLap, "providedLap"),
      },
    });
  },
};
