import { qty, to } from "@permitzip/bim-units";
import type { BimElement, RuleContext, RuleDef } from "@permitzip/bim-pack/runtime";
import {
  decodeBridgeBearing,
  decodeBridgeDeckSegment,
  decodeBridgePile,
  decodeBridgeSubstructure,
  decodeBridgeTendon,
  type BridgeAssetMetadata,
} from "./elements";
import { BRIDGE_KIND, BRIDGE_LINT, BRIDGE_PACK_ID } from "./ids";

/**
 * Five deterministic, incremental bridge engineering & HS2 Asset Data lint rules:
 * 1. `bridge.uniclass_asset_data` — HS2 / ISO 19650 Asset Data Dictionary (Uniclass 2015 + Asset ID)
 * 2. `bridge.pile_rock_socket` — pile founding toe depth into rockhead & horizontal eccentricity limit
 * 3. `bridge.tendon_min_radius` — post-tensioning duct/tendon minimum bend radius check
 * 4. `bridge.bearing_seating_level` — bearing temperature preset vs. movement range check
 * 5. `bridge.deck_clearance` — deck soffit vertical clearance headroom check
 */

const ft = (mm: number): number => to(qty("length", mm, "mm"), "ft");
const UNICLASS_PATTERN = /^(Ac|Co|En|EF|Pr|SL|Ss|Te|PM|FI|Ro|ZZ|Ci)_[0-9]{2}(_[0-9]{2}){0,3}$/;

function emitPoint(
  ctx: RuleContext,
  el: BimElement,
  rule: string,
  severity: "error" | "warning",
  xMm: number,
  yMm: number,
  zMm: number,
  message: string,
): void {
  ctx.emit({
    rule,
    severity,
    elementIds: [el.id],
    at: { level: ctx.levelNameOf(el), x_ft: ft(xMm), y_ft: ft(yMm), z_ft: ft(zMm) },
    message,
  });
}

function metaOf(el: BimElement): { readonly meta?: BridgeAssetMetadata; readonly x: number; readonly y: number; readonly z: number } | null {
  const deck = decodeBridgeDeckSegment(el);
  if (deck) {
    const b = deck.bridgeDeck.boundsMm;
    return { meta: deck.bridgeDeck.meta, x: b ? (b.minX + b.maxX) / 2 : 0, y: b ? (b.minY + b.maxY) / 2 : 0, z: b?.minZ ?? 0 };
  }
  const sub = decodeBridgeSubstructure(el);
  if (sub) {
    const p = sub.bridgeSubstructure.baseOutlineMm?.[0];
    return { meta: sub.bridgeSubstructure.meta, x: p?.x ?? 0, y: p?.y ?? 0, z: sub.bridgeSubstructure.baseZMm };
  }
  const pile = decodeBridgePile(el);
  if (pile) {
    return { meta: pile.bridgePile.meta, x: pile.bridgePile.xMm, y: pile.bridgePile.yMm, z: pile.bridgePile.cutOffElevationMm };
  }
  const bearing = decodeBridgeBearing(el);
  if (bearing) {
    return { meta: bearing.bridgeBearing.meta, x: bearing.bridgeBearing.xMm, y: bearing.bridgeBearing.yMm, z: bearing.bridgeBearing.seatingElevationMm };
  }
  const tendon = decodeBridgeTendon(el);
  if (tendon) {
    const p = tendon.bridgeTendon.paths[0]?.pointsMm[0];
    return { meta: tendon.bridgeTendon.meta, x: p?.x ?? 0, y: p?.y ?? 0, z: p?.z ?? 0 };
  }
  return null;
}

const uniclassAssetDataRule: RuleDef = {
  id: BRIDGE_LINT.uniclassAssetData,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "error",
  title: "Bridge HS2 Uniclass 2015 & Asset ID completeness",
  scope: "element",
  kinds: [BRIDGE_KIND.deckSegment, BRIDGE_KIND.substructure, BRIDGE_KIND.pile, BRIDGE_KIND.bearing, BRIDGE_KIND.tendon],
  run(ctx, el) {
    const info = metaOf(el);
    if (!info?.meta?.requireAssetData) return;
    if (!info.meta.assetId || info.meta.assetId.trim().length === 0) {
      emitPoint(ctx, el, BRIDGE_LINT.uniclassAssetData, "error", info.x, info.y, info.z, `Bridge element ${el.id} is missing a required Asset ID (ISO 19650 / ADD).`);
    }
    if (!info.meta.uniclassCode || !UNICLASS_PATTERN.test(info.meta.uniclassCode)) {
      emitPoint(
        ctx,
        el,
        BRIDGE_LINT.uniclassAssetData,
        "error",
        info.x,
        info.y,
        info.z,
        `Bridge element ${el.id} has missing or invalid Uniclass 2015 code "${info.meta.uniclassCode ?? ""}".`,
      );
    }
  },
};

const pileRockSocketRule: RuleDef = {
  id: BRIDGE_LINT.pileRockSocket,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "error",
  title: "Pile founding toe rock socket & as-built eccentricity",
  scope: "element",
  kinds: [BRIDGE_KIND.pile],
  run(ctx, el) {
    const rec = decodeBridgePile(el);
    if (!rec) return;
    const p = rec.bridgePile;
    const toe = p.actualToeElevationMm ?? p.designToeElevationMm;
    if (p.rockheadElevationMm !== undefined && p.requiredRockSocketMm !== undefined) {
      const providedSocket = p.rockheadElevationMm - toe;
      if (providedSocket < p.requiredRockSocketMm - 1e-6) {
        emitPoint(
          ctx,
          el,
          BRIDGE_LINT.pileRockSocket,
          "error",
          p.xMm,
          p.yMm,
          toe,
          `Pile ${p.mark} rock socket ${Math.round(providedSocket)} mm is less than required ${Math.round(p.requiredRockSocketMm)} mm (toe ${Math.round(toe)} mm vs rockhead ${Math.round(p.rockheadElevationMm)} mm).`,
        );
      }
    }
    if (p.asBuiltEccentricityMm !== undefined) {
      const limit = p.maxEccentricityMm ?? 75;
      if (p.asBuiltEccentricityMm > limit + 1e-6) {
        emitPoint(
          ctx,
          el,
          BRIDGE_LINT.pileRockSocket,
          "error",
          p.xMm,
          p.yMm,
          p.cutOffElevationMm,
          `Pile ${p.mark} as-built horizontal eccentricity ${Math.round(p.asBuiltEccentricityMm)} mm exceeds tolerance ±${Math.round(limit)} mm.`,
        );
      }
    }
  },
};

const tendonMinRadiusRule: RuleDef = {
  id: BRIDGE_LINT.tendonMinRadius,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "warning",
  title: "Prestressing tendon minimum bend radius",
  scope: "element",
  kinds: [BRIDGE_KIND.tendon],
  run(ctx, el) {
    const rec = decodeBridgeTendon(el);
    if (!rec) return;
    const t = rec.bridgeTendon;
    const minReq = t.minBendRadiusMm ?? Math.max(1500, (t.ductDiameterMm ?? t.nominalDiameterMm * 3) * 40);
    for (const path of t.paths) {
      const pts = path.pointsMm;
      if (path.filletRadiusMm !== undefined && path.filletRadiusMm < minReq - 1e-6) {
        const p = pts[1] ?? pts[0]!;
        emitPoint(
          ctx,
          el,
          BRIDGE_LINT.tendonMinRadius,
          "error",
          p.x,
          p.y,
          p.z,
          `Tendon ${t.mark} fillet radius ${Math.round(path.filletRadiusMm)} mm is below minimum bend radius ${Math.round(minReq)} mm.`,
        );
      }
      for (let i = 1; i < pts.length - 1; i++) {
        const a = pts[i - 1]!;
        const b = pts[i]!;
        const c = pts[i + 1]!;
        const ab = Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
        const bc = Math.hypot(c.x - b.x, c.y - b.y, c.z - b.z);
        const ac = Math.hypot(c.x - a.x, c.y - a.y, c.z - a.z);
        const ux = b.x - a.x;
        const uy = b.y - a.y;
        const uz = b.z - a.z;
        const vx = c.x - a.x;
        const vy = c.y - a.y;
        const vz = c.z - a.z;
        const crossLen = Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);
        if (crossLen > 1e-3 && ab > 50 && bc > 50) {
          const R = (ab * bc * ac) / (2 * crossLen);
          if (R < minReq - 1e-3) {
            emitPoint(
              ctx,
              el,
              BRIDGE_LINT.tendonMinRadius,
              "warning",
              b.x,
              b.y,
              b.z,
              `Tendon ${t.mark} local curvature radius ${Math.round(R)} mm is tighter than minimum ${Math.round(minReq)} mm.`,
            );
            break;
          }
        }
      }
    }
  },
};

const bearingSeatingRule: RuleDef = {
  id: BRIDGE_LINT.bearingSeatingLevel,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "error",
  title: "Bridge bearing preset vs. movement range",
  scope: "element",
  kinds: [BRIDGE_KIND.bearing],
  run(ctx, el) {
    const rec = decodeBridgeBearing(el);
    if (!rec) return;
    const b = rec.bridgeBearing;
    if (b.dof === "fixed" && b.presetOffsetMm !== undefined && Math.abs(b.presetOffsetMm) > 1e-3) {
      emitPoint(
        ctx,
        el,
        BRIDGE_LINT.bearingSeatingLevel,
        "error",
        b.xMm,
        b.yMm,
        b.seatingElevationMm,
        `Fixed bearing ${b.mark} cannot have a non-zero temperature preset offset (${b.presetOffsetMm} mm).`,
      );
    }
    if (b.maxMovementMm !== undefined && b.presetOffsetMm !== undefined && Math.abs(b.presetOffsetMm) > b.maxMovementMm) {
      emitPoint(
        ctx,
        el,
        BRIDGE_LINT.bearingSeatingLevel,
        "error",
        b.xMm,
        b.yMm,
        b.seatingElevationMm,
        `Bearing ${b.mark} preset offset ${b.presetOffsetMm} mm exceeds maximum movement capacity ±${b.maxMovementMm} mm.`,
      );
    }
  },
};

const deckClearanceRule: RuleDef = {
  id: BRIDGE_LINT.deckClearance,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "error",
  title: "Bridge deck soffit vertical clearance",
  scope: "element",
  kinds: [BRIDGE_KIND.deckSegment],
  run(ctx, el) {
    const rec = decodeBridgeDeckSegment(el);
    if (!rec) return;
    const d = rec.bridgeDeck;
    if (d.minClearanceMm === undefined || d.soffitElevationMm === undefined || d.groundReferenceElevationMm === undefined) return;
    const provided = d.soffitElevationMm - d.groundReferenceElevationMm;
    if (provided < d.minClearanceMm - 1e-3) {
      const b = d.boundsMm;
      emitPoint(
        ctx,
        el,
        BRIDGE_LINT.deckClearance,
        "error",
        b ? (b.minX + b.maxX) / 2 : 0,
        b ? (b.minY + b.maxY) / 2 : 0,
        d.soffitElevationMm,
        `Deck "${d.name}" soffit headroom ${Math.round(provided)} mm is below required clearance ${Math.round(d.minClearanceMm)} mm.`,
      );
    }
  },
};

const precamberSoffitRule: RuleDef = {
  id: BRIDGE_LINT.precamberSoffit,
  version: 1,
  pack: BRIDGE_PACK_ID,
  severity: "warning",
  title: "Bridge deck soffit deviation vs. design precamber",
  scope: "element",
  kinds: [BRIDGE_KIND.deckSegment],
  run(ctx, el) {
    const rec = decodeBridgeDeckSegment(el);
    if (!rec) return;
    const d = rec.bridgeDeck;
    if (d.soffitElevationMm === undefined || d.designSoffitElevationMm === undefined) return;
    const delta = d.soffitElevationMm - d.designSoffitElevationMm;
    const limit = d.maxSoffitDeviationMm ?? 25;
    if (Math.abs(delta) > limit + 1e-3) {
      const b = d.boundsMm;
      emitPoint(
        ctx,
        el,
        BRIDGE_LINT.precamberSoffit,
        "warning",
        b ? (b.minX + b.maxX) / 2 : 0,
        b ? (b.minY + b.maxY) / 2 : 0,
        d.soffitElevationMm,
        `Deck "${d.name}" soffit elevation ${Math.round(d.soffitElevationMm)} mm deviates by ${Math.round(delta)} mm from design precamber ${Math.round(d.designSoffitElevationMm)} mm (limit ±${Math.round(limit)} mm).`,
      );
    }
  },
};

export const BRIDGE_LINT_RULES: readonly RuleDef[] = [
  uniclassAssetDataRule,
  pileRockSocketRule,
  tendonMinRadiusRule,
  bearingSeatingRule,
  deckClearanceRule,
  precamberSoffitRule,
];
