// SPDX-License-Identifier: Apache-2.0
import { elementsOfKind, measureElement, signedPolygonArea, type BimElement, type UnitSystem } from "@permitzip/bim-kernel";
import { connectorSetOf } from "../connectors/connectors-from-model";
import { isConnectorSet } from "../connectors/connector-settings";
import { fireBlockingOf } from "../fire-blocking/fire-blocking-from-model";
import { isFireBlocking } from "../fire-blocking/fire-blocking-settings";
import { lumberOrderOf } from "../lumber-order/lumber-order-from-model";
import { isLumberOrder } from "../lumber-order/lumber-order-settings";
import { floorFramingOf } from "../wood-floor/floor-framing-from-model";
import { isFloorFraming } from "../wood-floor/floor-framing-settings";
import { wallFramingOf } from "../wood-framing/wall-framing-from-model";
import { isWallFraming } from "../wood-framing/wall-framing-settings";
import { woodOrderOf } from "../wood-order/wood-order";
import { roofFramingOf } from "../wood-roof/roof-framing-from-model";
import { isWoodSet, type Elements } from "./house-scope";

/**
 * Everything a wood house is built from, in one list: lumber, engineered wood,
 * trusses, the faces to sheathe, connectors, anchors, fire blocking and
 * draftstopping. Each line counts what a set or the model already holds, so
 * nothing here is typed and nothing is planned twice: what lumber to buy is
 * the lumber order's own plan (../lumber-order), and only its totals are
 * repeated here.
 *
 * What can't be counted is listed under `missing` with what would supply it. A
 * line is never written as zero for want of knowing.
 */
export const TAKEOFF_GROUPS = ["lumber", "engineered_wood", "trusses", "sheathing", "connectors", "anchors", "fire_blocking"] as const;
export type TakeoffGroup = (typeof TAKEOFF_GROUPS)[number];
export const TAKEOFF_GROUP_LABELS: Readonly<Record<TakeoffGroup, string>> = {
  lumber: "Sawn lumber", engineered_wood: "Engineered wood", trusses: "Trusses", sheathing: "Faces to sheathe", connectors: "Connectors", anchors: "Anchors in concrete", fire_blocking: "Fire blocking and draftstopping",
};
export interface TakeoffLine {
  readonly group: TakeoffGroup;
  readonly item: string;
  readonly unit: "ea" | "mm" | "mm2" | "bd ft";
  readonly quantity: number;
  /** The sets and elements it is counted from. */
  readonly from: readonly string[];
  /** What the quantity is, in words. */
  readonly basis: string;
}
export interface WoodTakeoff {
  readonly lines: readonly TakeoffLine[];
  readonly missing: readonly { readonly group: TakeoffGroup; readonly why: string }[];
  readonly dependsOn: readonly string[];
}
export const TAKEOFF_NOT_COVERED = "Prices, waste beyond the spare sticks a lumber order states, sheathing panel layout, nails and other fasteners, plates and nails of trusses, concrete, and anything saved as loose parts outside these sets.";

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

export function woodTakeoffOf(elements: Elements, framing: readonly string[], units: UnitSystem = "imperial"): WoodTakeoff {
  const ids = [...new Set(framing)];
  const deps = new Set<string>(ids);
  const lines: TakeoffLine[] = [];
  const missing: { group: TakeoffGroup; why: string }[] = [];
  const dep = (list: readonly string[] | undefined) => { for (const d of list ?? []) deps.add(d); };
  const house = new Set(ids);
  const faces: Record<"wall" | "floor" | "roof", { ids: string[]; mm2: number }> = { wall: { ids: [], mm2: 0 }, floor: { ids: [], mm2: 0 }, roof: { ids: [], mm2: 0 } };
  const trusses = new Map<string, { n: number; from: Set<string> }>();
  const seen = new Set<string>();

  const face = (kind: keyof typeof faces, hostId: string | null, key: string) => {
    const host: BimElement | undefined = hostId === null ? undefined : elements[hostId];
    if (!hostId || !host || seen.has(hostId)) return;
    seen.add(hostId);
    house.add(hostId);
    deps.add(hostId);
    const m2 = measureElement(elements, host)?.values[key];
    if (m2 === undefined) { missing.push({ group: "sheathing", why: `The area of ${hostId} can't be measured.` }); return; }
    faces[kind].ids.push(hostId);
    faces[kind].mm2 += m2 * 1e6;
  };
  for (const id of ids) {
    const el = elements[id];
    if (!isWoodSet(el)) { missing.push({ group: "lumber", why: `${id} is not wood framing in the model now.` }); continue; }
    const wall = isWallFraming(el) ? wallFramingOf(elements, el, units) : null;
    const floor = isFloorFraming(el) ? floorFramingOf(elements, el, units) : null;
    const roof = wall || floor ? null : roofFramingOf(elements, el, units);
    const read = wall ?? floor ?? roof;
    dep(read?.dependsOn);
    if (!read || read.duplicateOf) { missing.push({ group: "lumber", why: read?.duplicateOf ? `${id} repeats ${read.duplicateOf} and is not counted twice.` : `${id} can't be read.` }); continue; }
    if (wall) face("wall", wall.wallId, "qto.area_net");
    if (floor) face("floor", floor.floorId, "qto.area");
    if (roof) {
      face("roof", roof.roofId, "qto.area_surface");
      for (const t of roof.trusses) {
        const k = `${t.mark}, ${t.supplier ?? "no supplier stated"}`;
        const row = trusses.get(k) ?? { n: 0, from: new Set<string>() };
        row.n += 1; row.from.add(id); trusses.set(k, row);
      }
    }
  }
  const sets = <T extends { readonly dependsOn: readonly string[] }>(is: (el: BimElement) => boolean, read: (el: BimElement) => T | null): { readonly id: string; readonly r: T }[] =>
    elementsOfKind(elements, "component").filter(is).sort((a, b) => (a.id < b.id ? -1 : 1)).flatMap((el) => {
      const r = read(el);
      if (!r?.dependsOn.some((d) => house.has(d))) return [];
      deps.add(el.id); dep(r.dependsOn);
      return [{ id: el.id, r }];
    });

  // Fire blocks are cut from lumber: the framing's cut list takes them with the rest.
  const fire = sets(isFireBlocking, (el) => fireBlockingOf(elements, el));
  const cut = woodOrderOf(elements, [...ids, ...fire.map((f) => f.id)]);
  dep(cut.dependsOn);
  for (const n of cut.notes) if (/incomplete/.test(n)) missing.push({ group: "lumber", why: n });
  const scope = new Set([...ids, ...fire.map((f) => f.id)]);
  const bought = new Set<string>();
  // A yard order can list more than one house or repeat some framing on a second
  // order. Re-cut only the selected sets, and report any overlap instead of buying twice.
  const orders = sets(isLumberOrder, (el) => lumberOrderOf(elements, el, units)).flatMap(({ id, r }) => {
    const all = r.settings?.sets ?? [];
    const own = all.filter((key) => scope.has(key));
    const selected = new Set(own.filter((key) => !bought.has(key)));
    if (selected.size < own.length) missing.push({ group: "lumber", why: `Order ${id} repeats framing from another order. Each set is counted once, in the first order by ID.` });
    const order = elements[id];
    if (!selected.size || !order) return [];
    for (const key of selected) bought.add(key);
    const scoped = selected.size === all.length ? r : lumberOrderOf(elements, order, units, selected);
    return scoped ? [{ id, r: scoped }] : [];
  });
  if (orders.length === 0) {
    const size = new Map<string, { n: number; mm: number }>();
    for (const c of cut.cuts) { const s = size.get(c.size) ?? { n: 0, mm: 0 }; s.n += c.count; s.mm += c.count * c.lengthMm; size.set(c.size, s); }
    for (const [k, s] of size) lines.push({ group: "lumber", item: k, unit: "mm", quantity: s.mm, from: ids, basis: `cut length of ${plural(s.n, "piece")}, with no saw cuts or offcuts` });
    if (size.size) missing.push({ group: "lumber", why: "No lumber order lists this framing, so its species, grade and the lengths to buy are not stated. The lengths above are net." });
  }
  for (const { id, r } of orders) {
    for (const g of r.groups) lines.push({ group: "lumber", item: `${g.size} ${g.material.species} ${g.material.grade}${g.material.treatment ? `, ${g.material.treatment}` : ""}`, unit: "bd ft", quantity: g.orderedBoardFeet, from: [id], basis: `nominal, ${g.buy.reduce((n, b) => n + b.count + b.spare, 0)} sticks to buy for ${g.pieces.length} pieces, spare included` });
    if (r.count.leftOut) missing.push({ group: "lumber", why: `${r.count.leftOut} of ${r.count.framing} members are left out of lumber order ${id}.` });
  }
  const lost = ids.filter((id) => !bought.has(id));
  if (lost.length && orders.length) missing.push({ group: "lumber", why: `No lumber order lists ${lost.slice(0, 4).join(", ")}${lost.length > 4 ? " and others" : ""}.` });
  const made = new Map<string, { n: number; mm: number }>();
  for (const c of cut.engineered) { const s = made.get(c.size) ?? { n: 0, mm: 0 }; s.n += c.count; s.mm += c.count * c.lengthMm; made.set(c.size, s); }
  for (const [k, s] of made) lines.push({ group: "engineered_wood", item: k, unit: "mm", quantity: s.mm, from: ids, basis: `net length of ${plural(s.n, "piece")}` });
  for (const [k, t] of trusses) lines.push({ group: "trusses", item: k, unit: "ea", quantity: t.n, from: [...t.from], basis: "placed trusses. Their supplier lists the lumber and plates" });

  const where = { wall: ["Framed walls", "one face, less doors and windows"], floor: ["Framed floors", "plan area, less openings"], roof: ["Framed roofs", "along the slope, less openings"] } as const;
  for (const k of ["wall", "floor", "roof"] as const) if (faces[k].ids.length) lines.push({ group: "sheathing", item: where[k][0], unit: "mm2", quantity: faces[k].mm2, from: faces[k].ids, basis: where[k][1] });
  if (seen.size) missing.push({ group: "sheathing", why: "The framing does not say what panel, what thickness, or whether one face or both is sheathed. The areas above are of the faces, not of panels to buy." });

  const connected = sets(isConnectorSet, (el) => connectorSetOf(elements, el, units));
  const products = new Map<string, { n: number; from: Set<string>; what: string }>();
  let anchors = 0;
  // Two sets can hold the same joist end or chord, to check it another way: one piece of hardware goes there.
  const placed = new Map<string, { readonly set: string; readonly model: string }>();
  for (const { id, r } of connected) {
    for (const c of r.connections) {
      if (!c.product || !c.productId) { missing.push({ group: "connectors", why: `No product is chosen for ${c.id} in ${id} (${plural(c.points.length, "place")}).` }); continue; }
      const { model } = c.product;
      const fresh = c.points.filter((p) => {
        const at = `${p.kind}|${p.id}|${Math.round(p.at.x)}|${Math.round(p.at.y)}|${Math.round(p.z)}`;
        const had = placed.get(at);
        if (had && had.model !== model) missing.push({ group: "connectors", why: `${p.label} has ${had.model} in ${had.set} and ${model} in ${id}: only the first is counted.` });
        if (!had) placed.set(at, { set: id, model });
        return !had;
      });
      if (fresh.length === 0) continue;
      const k = [c.product.maker, c.product.model].filter(Boolean).join(" ");
      const p = products.get(k) ?? { n: 0, from: new Set<string>(), what: c.product.origin === "manufacturer" ? c.product.source : `engineer-defined: ${c.product.source}` };
      p.n += fresh.length; p.from.add(id); products.set(k, p);
    }
    if (r.unconnected.length) missing.push({ group: "connectors", why: `${r.unconnected.length} hung ends or lifted chords have no connection in ${id}.` });
    for (const a of r.anchorages) {
      anchors += 1;
      const i = a.input;
      const at = r.connections.find((c) => c.id === a.connection)?.points.length;
      const groups = a.connection === null ? 1 : at;
      if (!i || !groups) { missing.push({ group: "anchors", why: `${a.id}'s anchors are not fully stated, or have no place in the model.` }); continue; }
      const each = (i.anchors.along?.count ?? 1) * (i.anchors.across?.count ?? 1);
      lines.push({ group: "anchors", item: `${i.anchors.diameter_in} in. anchor, embedded ${i.anchors.embedment_in} in.`, unit: "ea", quantity: each * groups, from: [id], basis: a.connection === null ? `${a.id}: as stated for its sill` : `${a.id}: ${each} at each of ${plural(groups, "place")}` });
    }
  }
  for (const [k, p] of products) lines.push({ group: "connectors", item: k, unit: "ea", quantity: p.n, from: [...p.from], basis: p.what });
  if (connected.length === 0) missing.push({ group: "connectors", why: "No connector set lists this framing, so no hanger, strap, tie or hold-down is counted." });
  if (anchors === 0) missing.push({ group: "anchors", why: "No anchorage is stated on a connector set, so no anchor bolt is counted." });

  for (const { id, r } of fire) {
    const area = (item: string, mm2: number, basis: string) => { if (mm2 > 0) lines.push({ group: "fire_blocking", item, unit: "mm2", quantity: mm2, from: [id], basis }); };
    if (r.blocks.length) lines.push({ group: "fire_blocking", item: "Fire blocks", unit: "ea", quantity: r.blocks.length, from: [id], basis: "cut from the sawn lumber above, and not extra to it" });
    // The set's area is of every place filled. What its blocks fill is lumber, counted above.
    const lumber = r.blocks.reduce((s, b) => s + (b.stairId ? b.lengthMm * (b.z1 - b.z0) : Math.abs(signedPolygonArea(b.outline))), 0);
    const rest = r.materialFaceMm2 - lumber;
    area("Fireblocking material, where it is not cut from lumber", rest > 100 ? rest : 0, "face area of the places it fills");
    area("Draftstopping", r.draftstops.reduce((s, d) => s + d.lengthMm * Math.max(0, d.top - d.under), 0), `${plural(r.draftstops.length, "draftstop")}, length times height`);
    for (const m of new Set(r.chimneyRings.map((c) => c.material))) area(`${m} round chimneys`, r.chimneyRings.filter((c) => c.material === m).reduce((s, c) => s + c.areaMm2, 0), "plan area of the space at each floor and ceiling");
    for (const s of r.underStairs) for (const c of s.applies ? s.covers : []) {
      if (c.areaMm2 === null) missing.push({ group: "fire_blocking", why: `The area of the ${c.surface} under stair ${s.stair} is not known.` });
      else area(`Gypsum board under stair ${s.stair}: ${c.surface}`, c.areaMm2, "area the board has to cover, as the model draws it");
    }
    const open = r.places.filter((p) => p.status === "input").length;
    if (open) missing.push({ group: "fire_blocking", why: `${open} places in ${id} wait for the engineer's decision.` });
  }
  if (fire.length === 0) missing.push({ group: "fire_blocking", why: "No fire blocking set lists this framing." });

  const g = (x: { readonly group: TakeoffGroup }) => TAKEOFF_GROUPS.indexOf(x.group);
  return { lines: lines.map((l, i) => ({ l, i })).sort((a, b) => g(a.l) - g(b.l) || a.i - b.i).map((x) => x.l), missing: missing.sort((a, b) => g(a) - g(b)), dependsOn: [...deps].filter((id) => elements[id]).sort() };
}
