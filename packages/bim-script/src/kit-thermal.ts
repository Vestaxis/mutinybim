// SPDX-License-Identifier: Apache-2.0

import { asElementId, type ElementId, type ModelState } from "@permitzip/bim-kernel";
import {
  EPJSON_VERSION,
  compileModelToEpJson,
  validateEpJsonDocument,
  type BuildingTerrain,
  type EpJsonCompileCounts,
  type EpJsonCompileOptions,
  type ThermalMassMode,
} from "@permitzip/bim-pack-thermal";
import { ScriptRunError, type ScriptContext } from "./context";
import type { ScriptAnalysisRequest, ScriptExportRequest } from "./output";
import { onWorking, onWorkingIfAny } from "./working";

/**
 * `thermal`: script-first EnergyPlus 26.1 epJSON compilation, export, and
 * host-executed native simulation helpers (permitzip/mutinybim#852).
 *
 * - `thermal.compileEpJson(ctx, opts?)`: pure synchronous in-script epJSON
 *   compilation returning `{ epJson, summary, warnings, surfaceThermalAssemblies,
 *   buildingNorthAxisDeg }` safe for inspection and `ctx.report`.
 * - `thermal.exportEpJson(ctx, opts?)`: queues an `"epjson"` export through
 *   `EXPORT_TARGET_POINT` so any script can download the EnergyPlus 26.1 file.
 * - `thermal.runEnergyPlus(ctx, opts?)`: queues a host-executed
 *   `"energyplus_native"` analysis via `ctx.analyze` with optional per-space
 *   load writeback (`calculationMethod: "energyplus_native"`).
 */

const DEFAULT_MAX_REPORTED_ASSEMBLIES = 50;
const MAX_REPORTED_ASSEMBLIES_CAP = 500;
const DEFAULT_MAX_REPORTED_WARNINGS = 50;
const MAX_REPORTED_WARNINGS_CAP = 200;

export interface CompileEpJsonSpec {
  /** Override EnergyPlus `Version.version_identifier` (default `"26.1"`). */
  readonly version?: string;
  /** Building terrain roughness class (default `"Suburbs"`). */
  readonly terrain?: BuildingTerrain;
  /** Simulation timesteps per hour (default `4`). */
  readonly timestepsPerHour?: number;
  /** Set `run_simulation_for_weather_file_run_periods: "Yes"` when an EPW file will be attached. */
  readonly runWeatherFilePeriod?: boolean;
  /** Optional level id or name to scope the epJSON compilation. */
  readonly level?: string;
  /** Default cooling setpoint in °C (default `23.9`). */
  readonly coolingSetpointC?: number;
  /** Default heating setpoint in °C (default `21.1`). */
  readonly heatingSetpointC?: number;
  /** Include the full epJSON document object in the result (default `true`; pass `false` for compact `ctx.report` payloads). */
  readonly includeEpJson?: boolean;
  /** Maximum number of `surfaceThermalAssemblies` entries returned (default `50`, max `500`). */
  readonly maxAssemblies?: number;
  /** Maximum number of warnings returned (default `50`, max `200`). */
  readonly maxWarnings?: number;
}

export interface CompiledSurfaceThermalAssemblySummary {
  readonly constructionName: string;
  readonly thermalMassMode: ThermalMassMode;
  readonly layerCount: number;
  readonly materialRSiM2KPerW: number;
  readonly totalRSiM2KPerW: number;
  readonly uValueWPerM2K: number;
  readonly heatCapacityJPerM2K: number;
  readonly massThicknessMm: number;
  readonly primaryMaterialId?: string;
}

export interface CompileEpJsonSummary {
  readonly version: string;
  readonly digest: string;
  readonly jsonBytes: number;
  readonly valid: boolean;
  readonly validationErrors: readonly string[];
  readonly counts: EpJsonCompileCounts;
  readonly solarDistribution: "FullExterior" | "FullInteriorAndExterior";
  readonly buildingNorthAxisDeg: number;
  readonly zoneNames: readonly string[];
  readonly designDayIds: readonly string[];
  readonly totalSurfaceAssemblies: number;
  readonly truncatedAssemblies: boolean;
}

export interface CompileEpJsonResult {
  readonly epJson?: Record<string, unknown>;
  readonly summary: CompileEpJsonSummary;
  readonly warnings: readonly string[];
  readonly surfaceThermalAssemblies: Readonly<Record<string, CompiledSurfaceThermalAssemblySummary>>;
  readonly buildingNorthAxisDeg: number;
}

export interface ExportEpJsonSpec {
  /** Optional level id or name to export a single storey (default: whole model). */
  readonly level?: string;
  /** Optional human-readable label for the export manifest and download card. */
  readonly label?: string;
  /** Optional output file name (`.epjson` suffix appended when omitted). */
  readonly fileName?: string;
}

export interface EnergyPlusRunPeriodSpec {
  readonly beginMonth: number;
  readonly beginDay: number;
  readonly endMonth: number;
  readonly endDay: number;
}

export interface RunEnergyPlusSpec {
  /** Optional human-readable label for the simulation run. */
  readonly label?: string;
  /** Optional weather station or EPW identifier resolved by the host/worker. */
  readonly weatherId?: string;
  /** Optional inline EPW weather file content. */
  readonly epwText?: string;
  /** When `true` (default), run design-day sizing only; set `false` for weather-file run periods. */
  readonly designDayOnly?: boolean;
  /** Optional calendar run period when running weather-file simulations. */
  readonly runPeriod?: EnergyPlusRunPeriodSpec;
  /** Optional level id or name to scope the EnergyPlus compilation. */
  readonly level?: string;
  /** Cooling indoor design setpoint in °C. */
  readonly indoorCoolingTempC?: number;
  /** Heating indoor design setpoint in °C. */
  readonly indoorHeatingTempC?: number;
  /** Indoor design relative humidity fraction in `(0, 1)`. */
  readonly indoorRelativeHumidity?: number;
  /** Supply-air cooling ΔT across zone in K. */
  readonly supplyAirDeltaTC?: number;
  /** Envelope infiltration rate in air changes per hour (ACH). */
  readonly infiltrationAch?: number;
  /** Worker request timeout in milliseconds. */
  readonly timeoutMs?: number;
  /** When `true`, write verified EnergyPlus per-space loads back to the model (`calculationMethod: "energyplus_native"`). Default `false`. */
  readonly writeback?: boolean;
}

function resolveLevelIdInModel(model: ModelState, ref: string, helper: string): ElementId {
  const wanted = ref.trim();
  if (!wanted) throw new ScriptRunError(`${helper}: level must be a non-empty level id or name.`);
  const direct = model.elements[wanted];
  if (direct?.kind === "level") return direct.id;
  const lower = wanted.toLowerCase();
  for (const el of Object.values(model.elements)) {
    if (el.kind === "level" && el.name.trim().toLowerCase() === lower) {
      return el.id;
    }
  }
  throw new ScriptRunError(`${helper}: level "${ref}" was not found in the working model.`);
}

function assertFiniteOptional(value: number | undefined, field: string, opts?: { readonly min?: number; readonly max?: number; readonly exclusiveMin?: number; readonly exclusiveMax?: number }): void {
  if (value === undefined) return;
  if (typeof value !== "number" || !Number.isFinite(value)) {
    throw new ScriptRunError(`thermal.runEnergyPlus: ${field} must be a finite number.`);
  }
  if (opts?.min !== undefined && value < opts.min) {
    throw new ScriptRunError(`thermal.runEnergyPlus: ${field} must be >= ${opts.min} (got ${value}).`);
  }
  if (opts?.max !== undefined && value > opts.max) {
    throw new ScriptRunError(`thermal.runEnergyPlus: ${field} must be <= ${opts.max} (got ${value}).`);
  }
  if (opts?.exclusiveMin !== undefined && !(value > opts.exclusiveMin)) {
    throw new ScriptRunError(`thermal.runEnergyPlus: ${field} must be > ${opts.exclusiveMin} (got ${value}).`);
  }
  if (opts?.exclusiveMax !== undefined && !(value < opts.exclusiveMax)) {
    throw new ScriptRunError(`thermal.runEnergyPlus: ${field} must be < ${opts.exclusiveMax} (got ${value}).`);
  }
}

function validateRunPeriod(period: EnergyPlusRunPeriodSpec | undefined): EnergyPlusRunPeriodSpec | undefined {
  if (!period) return undefined;
  const checkInt = (v: number, name: string, min: number, max: number): number => {
    if (!Number.isInteger(v) || v < min || v > max) {
      throw new ScriptRunError(`thermal.runEnergyPlus: runPeriod.${name} must be an integer between ${min} and ${max} (got ${v}).`);
    }
    return v;
  };
  return {
    beginMonth: checkInt(period.beginMonth, "beginMonth", 1, 12),
    beginDay: checkInt(period.beginDay, "beginDay", 1, 31),
    endMonth: checkInt(period.endMonth, "endMonth", 1, 12),
    endDay: checkInt(period.endDay, "endDay", 1, 31),
  };
}

function ensureEpJsonFileName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "model.epjson";
  return trimmed.toLowerCase().endsWith(".epjson") ? trimmed : `${trimmed}.epjson`;
}

export const thermal = {
  /**
   * Pure synchronous in-script EnergyPlus 26.1 epJSON compilation on the script's
   * working model. Returns `{ epJson, summary, warnings, surfaceThermalAssemblies,
   * buildingNorthAxisDeg }` with capped JSON-safe assembly & warning summaries
   * suitable for `ctx.report`.
   */
  compileEpJson(ctx: ScriptContext, opts: CompileEpJsonSpec = {}): CompileEpJsonResult {
    return onWorking(ctx, "thermal.compileEpJson", (model): CompileEpJsonResult => {
      const levelId = opts.level !== undefined ? resolveLevelIdInModel(model, opts.level, "thermal.compileEpJson") : undefined;
      const compileOpts: EpJsonCompileOptions = {
        ...(opts.version !== undefined ? { version: opts.version } : {}),
        ...(opts.terrain !== undefined ? { terrain: opts.terrain } : {}),
        ...(opts.timestepsPerHour !== undefined ? { timestepsPerHour: opts.timestepsPerHour } : {}),
        ...(opts.runWeatherFilePeriod !== undefined ? { runWeatherFilePeriod: opts.runWeatherFilePeriod } : {}),
        ...(levelId !== undefined ? { levelId } : {}),
        ...(opts.coolingSetpointC !== undefined ? { coolingSetpointC: opts.coolingSetpointC } : {}),
        ...(opts.heatingSetpointC !== undefined ? { heatingSetpointC: opts.heatingSetpointC } : {}),
      };
      const compiled = compileModelToEpJson(model, compileOpts);
      const validation = validateEpJsonDocument(compiled.epJson);

      const maxAssemblies = Math.max(
        1,
        Math.min(
          opts.maxAssemblies !== undefined && Number.isFinite(opts.maxAssemblies) ? Math.floor(opts.maxAssemblies) : DEFAULT_MAX_REPORTED_ASSEMBLIES,
          MAX_REPORTED_ASSEMBLIES_CAP,
        ),
      );
      const maxWarnings = Math.max(
        1,
        Math.min(
          opts.maxWarnings !== undefined && Number.isFinite(opts.maxWarnings) ? Math.floor(opts.maxWarnings) : DEFAULT_MAX_REPORTED_WARNINGS,
          MAX_REPORTED_WARNINGS_CAP,
        ),
      );

      const surfaceThermalAssemblies: Record<string, CompiledSurfaceThermalAssemblySummary> = {};
      let assemblyCount = 0;
      for (const [surfaceId, assembly] of compiled.surfaceThermalAssemblies.entries()) {
        if (assemblyCount >= maxAssemblies) break;
        surfaceThermalAssemblies[surfaceId] = {
          constructionName: assembly.constructionName,
          thermalMassMode: assembly.thermalMassMode,
          layerCount: assembly.layers.length,
          materialRSiM2KPerW: assembly.materialRSiM2KPerW,
          totalRSiM2KPerW: assembly.totalRSiM2KPerW,
          uValueWPerM2K: assembly.uValueWPerM2K,
          heatCapacityJPerM2K: assembly.heatCapacityJPerM2K,
          massThicknessMm: assembly.massThicknessMm,
          ...(assembly.primaryMaterialId !== undefined ? { primaryMaterialId: assembly.primaryMaterialId } : {}),
        };
        assemblyCount += 1;
      }

      const allWarnings = [...compiled.warnings, ...validation.warnings.map((w) => `${w.path}: ${w.message}`)];
      const warnings =
        allWarnings.length <= maxWarnings
          ? allWarnings
          : [...allWarnings.slice(0, maxWarnings - 1), `${allWarnings.length - (maxWarnings - 1)} additional warning(s) omitted.`];

      const summary: CompileEpJsonSummary = {
        version: opts.version?.trim() || EPJSON_VERSION,
        digest: compiled.digest,
        jsonBytes: new TextEncoder().encode(compiled.jsonText).byteLength,
        valid: validation.ok,
        validationErrors: validation.errors.slice(0, 20).map((e) => `${e.path}: ${e.message}`),
        counts: compiled.counts,
        solarDistribution: compiled.solarDistribution,
        buildingNorthAxisDeg: compiled.buildingNorthAxisDeg,
        zoneNames: [...compiled.zoneNameToSpaceId.keys()].slice(0, 100),
        designDayIds: compiled.designConditions.map((d) => d.id),
        totalSurfaceAssemblies: compiled.surfaceThermalAssemblies.size,
        truncatedAssemblies: compiled.surfaceThermalAssemblies.size > assemblyCount,
      };

      return {
        ...(opts.includeEpJson === false ? {} : { epJson: compiled.epJson }),
        summary,
        warnings,
        surfaceThermalAssemblies,
        buildingNorthAxisDeg: compiled.buildingNorthAxisDeg,
      };
    });
  },

  /**
   * Queues an EnergyPlus 26.1 epJSON file export (`target: "epjson"`) through
   * `EXPORT_TARGET_POINT` so the host writes and returns a downloadable `.epjson`
   * file.
   */
  exportEpJson(ctx: ScriptContext, opts: ExportEpJsonSpec = {}): ScriptExportRequest {
    let scope: ScriptExportRequest["scope"] = { kind: "model" };
    let defaultLabel = "EnergyPlus 26.1 epJSON export";
    let modelStem = "model";

    if (opts.level !== undefined) {
      const resolved = onWorking(ctx, "thermal.exportEpJson", (model) => {
        const levelId = resolveLevelIdInModel(model, opts.level!, "thermal.exportEpJson");
        const lv = model.elements[levelId];
        const levelName = lv?.kind === "level" ? lv.name : String(levelId);
        return { levelId, levelName, modelId: model.modelId };
      });
      scope = { kind: "level", levelId: resolved.levelId };
      defaultLabel = `${resolved.levelName} (EPJSON)`;
      modelStem = resolved.modelId || "model";
    } else {
      const modelId = onWorkingIfAny(ctx, (model) => model.modelId);
      if (modelId) modelStem = modelId;
    }

    const safeStem = modelStem.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "") || "model";
    const fileName = opts.fileName !== undefined ? ensureEpJsonFileName(opts.fileName) : `${safeStem}-energyplus-${EPJSON_VERSION}.epjson`;
    const label = opts.label?.trim().slice(0, 160) || defaultLabel;

    const req: ScriptExportRequest = {
      target: "epjson",
      scope,
      label,
      fileName,
    };
    ctx.export(req);
    return req;
  },

  /**
   * Queues a host-executed native EnergyPlus 26.1 simulation (`engine: "energyplus_native"`)
   * via `ctx.analyze`. When `writeback: true`, the host proposes/applies verified
   * per-space heating/cooling `load_point` writeback tagged with
   * `calculationMethod: "energyplus_native"` through the host approval gate.
   */
  runEnergyPlus(ctx: ScriptContext, opts: RunEnergyPlusSpec = {}): ScriptAnalysisRequest {
    assertFiniteOptional(opts.indoorCoolingTempC, "indoorCoolingTempC", { min: 10, max: 40 });
    assertFiniteOptional(opts.indoorHeatingTempC, "indoorHeatingTempC", { min: 5, max: 35 });
    assertFiniteOptional(opts.indoorRelativeHumidity, "indoorRelativeHumidity", { exclusiveMin: 0, exclusiveMax: 1 });
    assertFiniteOptional(opts.supplyAirDeltaTC, "supplyAirDeltaTC", { exclusiveMin: 0, max: 40 });
    assertFiniteOptional(opts.infiltrationAch, "infiltrationAch", { min: 0, max: 50 });
    assertFiniteOptional(opts.timeoutMs, "timeoutMs", { min: 1_000, max: 600_000 });
    const runPeriod = validateRunPeriod(opts.runPeriod);

    let levelId: ElementId | undefined;
    if (opts.level !== undefined) {
      levelId = onWorking(ctx, "thermal.runEnergyPlus", (model) => resolveLevelIdInModel(model, opts.level!, "thermal.runEnergyPlus"));
    }

    const writeback = opts.writeback === true;
    const designDayOnly = opts.designDayOnly ?? (runPeriod === undefined && opts.weatherId === undefined && opts.epwText === undefined);
    const weatherId = opts.weatherId?.trim() || undefined;
    const options: Record<string, unknown> = {
      designDayOnly,
      writeback,
      ...(weatherId ? { weatherId } : {}),
      ...(opts.epwText !== undefined ? { epwText: opts.epwText } : {}),
      ...(runPeriod ? { runPeriod } : {}),
      ...(levelId !== undefined ? { levelId: asElementId(levelId) } : {}),
      ...(opts.indoorCoolingTempC !== undefined ? { indoorCoolingTempC: opts.indoorCoolingTempC } : {}),
      ...(opts.indoorHeatingTempC !== undefined ? { indoorHeatingTempC: opts.indoorHeatingTempC } : {}),
      ...(opts.indoorRelativeHumidity !== undefined ? { indoorRelativeHumidity: opts.indoorRelativeHumidity } : {}),
      ...(opts.supplyAirDeltaTC !== undefined ? { supplyAirDeltaTC: opts.supplyAirDeltaTC } : {}),
      ...(opts.infiltrationAch !== undefined ? { infiltrationAch: opts.infiltrationAch } : {}),
      ...(opts.timeoutMs !== undefined ? { timeoutMs: Math.round(opts.timeoutMs) } : {}),
    };

    const label =
      opts.label?.trim().slice(0, 160) ||
      (writeback ? `EnergyPlus ${EPJSON_VERSION} simulation (writeback)` : `EnergyPlus ${EPJSON_VERSION} simulation`);

    const req: ScriptAnalysisRequest = {
      engine: "energyplus_native",
      label,
      options,
      writeback,
    };
    ctx.analyze(req);
    return req;
  },
};
