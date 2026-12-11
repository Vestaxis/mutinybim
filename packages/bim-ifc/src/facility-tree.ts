import type { ImportStorey, Level } from "@permitzip/bim-kernel";
import type { Frame } from "./import/geometry";
import { apply } from "./import/geometry";
import type { ReadEntity, StepFile, StepToken } from "./read";
import { $, en, real, str, type StepGraph, type StepRef } from "./step";

/**
 * IFC 4.3 facility spatial hierarchy support (`IfcBridge`, `IfcBridgePart`,
 * `IfcRailway`, `IfcRoad`, `IfcTunnel`, `IfcMarineFacility`, `IfcFacility`).
 *
 * Isolated into its own module so upstream `read-products.ts` and `export.ts`
 * only need minimal hooks, keeping rebases against upstream clean and preserving
 * 100% byte-identical behavior for building models.
 */

export type IfcFacilityKind = "building" | "bridge" | "railway" | "road" | "tunnel" | "marine" | "facility";

export type IfcFacilityUsageType = "LONGITUDINAL" | "LATERAL" | "REGION" | "VERTICAL" | "USERDEFINED" | "NOTDEFINED";

export interface IfcFacilityPartSpec {
  readonly levelId: string;
  /** IFC4X3 PredefinedType (e.g., SUBSTRUCTURE, SUPERSTRUCTURE, ABUTMENT, PIER, DECK, FOUNDATION). */
  readonly predefinedType?: string;
  /** IFC4X3 IfcFacilityPart.UsageType (defaults to LATERAL for bridge parts). */
  readonly usageType?: IfcFacilityUsageType;
}

export interface IfcFacilityExportSpec {
  readonly kind: IfcFacilityKind;
  /** Optional facility PredefinedType (e.g., GIRDER, BOX_GIRDER, ARCHED, CANTILEVER, CULVERT). */
  readonly predefinedType?: string;
  /** Optional per-level mapping to IfcBridgePart / IfcFacilityPart predefined & usage types. */
  readonly parts?: readonly IfcFacilityPartSpec[];
}

/** IFC 4.3 facility part entities that act like spatial containers / levels for infrastructure products. */
export const FACILITY_PART_STEP_TYPES = [
  "IFCBRIDGEPART",
  "IFCRAILWAYPART",
  "IFCROADPART",
  "IFCTUNNELPART",
  "IFCMARINEPART",
  "IFCFACILITYPART",
] as const;

/** IFC 4.3 top-level facility entities (peers of IfcBuilding under IfcSite). */
export const FACILITY_ROOT_STEP_TYPES = [
  "IFCBRIDGE",
  "IFCRAILWAY",
  "IFCROAD",
  "IFCTUNNEL",
  "IFCMARINEFACILITY",
  "IFCFACILITY",
] as const;

const FACILITY_BRIDGE_PART_TYPES = new Set([
  "ABUTMENT",
  "DECK",
  "DECK_SEGMENT",
  "FOUNDATION",
  "PIER",
  "PIER_SEGMENT",
  "PYLON_HEAD",
  "SUBSTRUCTURE",
  "SUPERSTRUCTURE",
  "SURFACESTRUCTURE",
  "USERDEFINED",
  "NOTDEFINED",
]);

const FACILITY_BRIDGE_TYPES = new Set([
  "ARCHED",
  "CABLE_STAYED",
  "CANTILEVER",
  "CULVERT",
  "FRAMEWORK",
  "GIRDER",
  "SUSPENSION",
  "TRUSS",
  "USERDEFINED",
  "NOTDEFINED",
]);

function inferBridgePartPredefinedType(levelName: string): string {
  const lower = levelName.toLowerCase();
  if (/abutment/.test(lower)) return "ABUTMENT";
  if (/pier\s*segment/.test(lower)) return "PIER_SEGMENT";
  if (/pier/.test(lower)) return "PIER";
  if (/foundation|pile|footing/.test(lower)) return "FOUNDATION";
  if (/substructure/.test(lower)) return "SUBSTRUCTURE";
  if (/deck\s*segment/.test(lower)) return "DECK_SEGMENT";
  if (/deck/.test(lower)) return "DECK";
  if (/superstructure|girder|span/.test(lower)) return "SUPERSTRUCTURE";
  if (/surface|wearing|pavement/.test(lower)) return "SURFACESTRUCTURE";
  return "NOTDEFINED";
}

function stepStr(t: StepToken | undefined): string | null {
  if (!t) return null;
  if (t.kind === "string") return t.value;
  if (t.kind === "typed") return stepStr(t.value);
  return null;
}

function stepEnum(t: StepToken | undefined): string | null {
  return t?.kind === "enum" ? t.value.toUpperCase() : null;
}

function stepGlobalId(e: ReadEntity): string | null {
  return stepStr(e.args[0]);
}

export interface CollectedSpatialLevels {
  /** Building storeys plus any IFC 4.3 facility/bridge parts (and site fallback when needed). */
  readonly storeys: ImportStorey[];
  /** STEP entity ids that are valid spatial level targets (building storeys first, then facility parts/roots). */
  readonly spatialLevelIds: ReadonlySet<number>;
}

/**
 * Collects spatial containers that act as MutinyBIM levels during IFC import.
 *
 * - Building models (`IFCBUILDINGSTOREY` present, no IFC 4.3 facility entities) return the exact
 *   same storeys as before.
 * - Infrastructure models (`IFCBRIDGE`, `IFCBRIDGEPART`, `IFCRAILWAY*`, `IFCROAD*`, `IFCTUNNEL*`,
 *   `IFCFACILITY*`, or site-contained infrastructure products with zero storeys) synthesize clean
 *   `ImportStorey` rows so products contained in facility hierarchies land natively instead of
 *   failing with "it isn't on a storey this model has a level for".
 */
export function collectSpatialLevels(
  file: StepFile,
  all: (type: string) => readonly ReadEntity[],
  world: (placement: StepToken | undefined) => Frame,
  containedContainerIds: ReadonlySet<number>,
): CollectedSpatialLevels {
  const storeys: ImportStorey[] = [];
  const spatialLevelIds = new Set<number>();
  const seenGuids = new Set<string>();

  const pushEntity = (e: ReadEntity, fallbackLabel: string): void => {
    const id = stepGlobalId(e);
    if (!id || seenGuids.has(id)) return;
    seenGuids.add(id);
    spatialLevelIds.add(e.id);
    const rawName = stepStr(e.args[2]) ?? stepStr(e.args[7]);
    const predefined =
      e.type === "IFCBRIDGEPART"
        ? stepEnum(e.args[10])
        : e.type === "IFCBRIDGE" || e.type === "IFCRAILWAY" || e.type === "IFCROAD" || e.type === "IFCTUNNEL"
          ? stepEnum(e.args[9])
          : null;
    const name =
      rawName && rawName.trim().length > 0
        ? rawName
        : predefined && predefined !== "NOTDEFINED"
          ? `${fallbackLabel} (${predefined})`
          : fallbackLabel;
    storeys.push({
      sourceId: id,
      name,
      elevationMm: apply(world(e.args[5]), { x: 0, y: 0, z: 0 }).z,
      ...(e.type !== "IFCBUILDINGSTOREY" && e.type !== "IFCBUILDING" ? { facilityKind: e.type } : {}),
    });
  };

  // 1. Standard building storeys (highest priority, unchanged for building models).
  for (const s of all("IFCBUILDINGSTOREY")) {
    pushEntity(s, "Storey");
  }

  // 2. IFC 4.3 facility parts (IfcBridgePart, IfcRailwayPart, etc.).
  for (const partType of FACILITY_PART_STEP_TYPES) {
    for (const part of all(partType)) {
      pushEntity(part, partType.slice(3).replace(/PART$/, " Part"));
    }
  }

  // 3. IFC 4.3 top-level facilities (IfcBridge, IfcRailway, etc.) that directly contain products
  //    or exist in models without finer facility parts.
  for (const rootType of FACILITY_ROOT_STEP_TYPES) {
    for (const root of all(rootType)) {
      if (containedContainerIds.has(root.id) || storeys.length === 0) {
        pushEntity(root, rootType.slice(3));
      }
    }
  }

  // 4. Site/Building fallback ONLY when products are directly contained in IfcSite (or IfcBuilding
  //    when no storeys exist) — common in IFC 4.3 alignment/geotech/culvert/bridge-tunnel files.
  for (const site of all("IFCSITE")) {
    if (containedContainerIds.has(site.id)) {
      pushEntity(site, "Site");
    }
  }
  if (storeys.length === 0) {
    for (const bldg of all("IFCBUILDING")) {
      if (containedContainerIds.has(bldg.id)) {
        pushEntity(bldg, "Building");
      }
    }
  }

  // Suppress unused warning on file (reserved for future IfcRelAggregates hierarchy metadata).
  void file;

  return { storeys, spatialLevelIds };
}

/** Writes the top-level facility node under `IfcSite` (`IfcBuilding` by default, or `IfcBridge` / `IfcRailway` / etc.). */
export function writeFacilityRoot(
  g: StepGraph,
  spec: IfcFacilityExportSpec | undefined,
  guid: string,
  name: string,
  placement: StepRef,
): StepRef {
  const kind = spec?.kind ?? "building";
  if (kind === "building") {
    return g.add("IFCBUILDING", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), $, $, $]);
  }
  if (kind === "bridge") {
    const pt = spec?.predefinedType && FACILITY_BRIDGE_TYPES.has(spec.predefinedType.toUpperCase())
      ? spec.predefinedType.toUpperCase()
      : "NOTDEFINED";
    return g.add("IFCBRIDGE", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), en(pt)]);
  }
  const entityMap: Record<Exclude<IfcFacilityKind, "building" | "bridge">, string> = {
    railway: "IFCRAILWAY",
    road: "IFCROAD",
    tunnel: "IFCTUNNEL",
    marine: "IFCMARINEFACILITY",
    facility: "IFCFACILITY",
  };
  const entity = entityMap[kind];
  const pt = spec?.predefinedType ? en(spec.predefinedType.toUpperCase()) : en("NOTDEFINED");
  if (entity === "IFCFACILITY") {
    return g.add("IFCFACILITY", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT")]);
  }
  return g.add(entity, [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), pt]);
}

/** Writes one spatial level under the facility root (`IfcBuildingStorey` for buildings, `IfcBridgePart` for bridges). */
export function writeFacilityLevel(
  g: StepGraph,
  spec: IfcFacilityExportSpec | undefined,
  level: Level,
  guid: string,
  name: string,
  placement: StepRef,
): StepRef {
  const kind = spec?.kind ?? "building";
  if (kind === "building") {
    return g.add("IFCBUILDINGSTOREY", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), real(level.elevationMm)]);
  }
  const partOverride = spec?.parts?.find((p) => p.levelId === level.id);
  const usage = partOverride?.usageType ?? "LATERAL";
  if (kind === "bridge") {
    const rawPt = partOverride?.predefinedType?.toUpperCase() ?? inferBridgePartPredefinedType(level.name);
    const pt = FACILITY_BRIDGE_PART_TYPES.has(rawPt) ? rawPt : "NOTDEFINED";
    return g.add("IFCBRIDGEPART", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), en(usage), en(pt)]);
  }
  const partEntityMap: Record<Exclude<IfcFacilityKind, "building" | "bridge">, string> = {
    railway: "IFCRAILWAYPART",
    road: "IFCROADPART",
    tunnel: "IFCTUNNELPART",
    marine: "IFCMARINEPART",
    facility: "IFCFACILITYPART",
  };
  const entity = partEntityMap[kind];
  if (entity === "IFCFACILITYPART") {
    return g.add("IFCFACILITYPART", [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), en(usage)]);
  }
  const pt = partOverride?.predefinedType ? en(partOverride.predefinedType.toUpperCase()) : en("NOTDEFINED");
  return g.add(entity, [str(guid), $, str(name), $, $, placement, $, $, en("ELEMENT"), en(usage), pt]);
}
