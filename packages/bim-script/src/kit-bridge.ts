import type { Command } from "@permitzip/bim-kernel";
import { BRIDGE_COMMAND, type BridgeAssetMetadata, type BridgeBearingDof, type BridgeBearingType } from "@permitzip/bim-pack-bridge";
import type { AlignmentProfileStation, CantAlignmentSegment, HorizontalAlignmentSegment, StationEquation, SweptDiskPath, Vec2, VerticalAlignmentSegment } from "@permitzip/bim-kernel";

/**
 * Pure, deterministic `bridge.*` script-kit command builders for authoring and
 * updating IFC 4.3 bridges and HS2-style viaducts from MutinyBIM scripts.
 */

export const bridgeKit = {
  createAlignment(input: {
    readonly id: string;
    readonly levelId: string;
    readonly name: string;
    readonly startStationMm?: number;
    readonly railHeadDistanceMm?: number;
    readonly horizontal: readonly HorizontalAlignmentSegment[];
    readonly vertical?: readonly VerticalAlignmentSegment[];
    readonly cant?: readonly CantAlignmentSegment[];
    readonly stationEquations?: readonly StationEquation[];
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.createAlignment, ...input } as unknown as Command;
  },

  createDeckSegment(input: {
    readonly id: string;
    readonly levelId: string;
    readonly name: string;
    readonly alignmentId: string;
    readonly profileStations: readonly AlignmentProfileStation[];
    readonly stepMm?: number;
    readonly concreteGrade?: string;
    readonly minClearanceMm?: number;
    readonly groundReferenceElevationMm?: number;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.createDeckSegment, ...input } as unknown as Command;
  },

  createCompositeGirder(input: {
    readonly id: string;
    readonly levelId: string;
    readonly name: string;
    readonly alignmentId: string;
    readonly startDistanceMm: number;
    readonly endDistanceMm: number;
    readonly deckWidthMm: number;
    readonly topSlabThicknessMm: number;
    readonly girderCount?: number;
    readonly webDepthMm: number;
    readonly flangeWidthMm?: number;
    readonly doubleCompositeBottomSlabMm?: number;
    readonly steelGrade?: string;
    readonly concreteGrade?: string;
    readonly shearStudCount?: number;
    readonly stiffenerSpacingMm?: number;
    readonly designSoffitElevationMm?: number;
    readonly maxSoffitDeviationMm?: number;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.createCompositeGirder, ...input } as unknown as Command;
  },

  placeSubstructure(input: {
    readonly id: string;
    readonly levelId: string;
    readonly name: string;
    readonly role: "pier" | "pier_cap" | "abutment" | "wingwall" | "pile_cap" | "bearing_plinth" | "diaphragm" | "other";
    readonly baseOutlineMm: readonly Vec2[];
    readonly topOutlineMm?: readonly Vec2[];
    readonly baseZMm: number;
    readonly topZMm: number;
    readonly concreteGrade?: string;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.placeSubstructure, ...input } as unknown as Command;
  },

  placePile(input: {
    readonly id: string;
    readonly levelId: string;
    readonly mark: string;
    readonly pileType?: "bored" | "driven" | "cfa" | "caisson" | "micropile";
    readonly xMm: number;
    readonly yMm: number;
    readonly cutOffElevationMm: number;
    readonly designToeElevationMm: number;
    readonly actualToeElevationMm?: number;
    readonly diameterMm: number;
    readonly toeOffsetMm?: Vec2;
    readonly asBuiltEccentricityMm?: number;
    readonly maxEccentricityMm?: number;
    readonly requiredRockSocketMm?: number;
    readonly rockheadElevationMm?: number;
    readonly concreteGrade?: string;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.placePile, ...input } as unknown as Command;
  },

  updatePileAsBuilt(input: {
    readonly id: string;
    readonly actualToeElevationMm?: number;
    readonly cutOffElevationMm?: number;
    readonly asBuiltEccentricityMm?: number;
  }): Command {
    return { type: BRIDGE_COMMAND.updatePileAsBuilt, ...input } as unknown as Command;
  },

  placeBearing(input: {
    readonly id: string;
    readonly levelId: string;
    readonly mark: string;
    readonly bearingType: BridgeBearingType;
    readonly dof: BridgeBearingDof;
    readonly xMm: number;
    readonly yMm: number;
    readonly seatingElevationMm: number;
    readonly heightMm: number;
    readonly widthMm: number;
    readonly lengthMm: number;
    readonly designLoadKn?: number;
    readonly presetOffsetMm?: number;
    readonly maxMovementMm?: number;
    readonly pierId?: string;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.placeBearing, ...input } as unknown as Command;
  },

  updateBearing(input: {
    readonly id: string;
    readonly seatingElevationMm?: number;
    readonly presetOffsetMm?: number;
    readonly dof?: BridgeBearingDof;
  }): Command {
    return { type: BRIDGE_COMMAND.updateBearing, ...input } as unknown as Command;
  },

  placeTendon(input: {
    readonly id: string;
    readonly levelId: string;
    readonly mark: string;
    readonly paths: readonly SweptDiskPath[];
    readonly nominalDiameterMm: number;
    readonly ductDiameterMm?: number;
    readonly strandCount?: number;
    readonly steelGrade?: string;
    readonly jackingForceKn?: number;
    readonly minBendRadiusMm?: number;
    readonly hostId?: string;
    readonly meta?: BridgeAssetMetadata;
  }): Command {
    return { type: BRIDGE_COMMAND.placeTendon, ...input } as unknown as Command;
  },
};
