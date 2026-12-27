// SPDX-License-Identifier: Apache-2.0
import { derivedId, elementsOfKind, levelOf, type BimElement, type Command, type UnitSystem, type PartTypeDefinition, type Vec2 } from "@permitzip/bim-kernel";
import { inputDigest } from "../json-parts";
import { STRUCTURAL_MATERIAL } from "../materials";
import { planeZ } from "../wood-roof/roof-framing-members";
import { cfsDeckOf, type CfsDeckRead } from "./cfs-deck-from-model";
import { unit, type CfsDeckMember, type CfsPiece } from "./cfs-deck-members";
import { CFS_DECK_PART_KEYS, cfsDeckKind, cfsDeckSavedValues } from "./cfs-deck-settings";
import { CFS_MEMBER_CLASSES, cfsMemberClassOf } from "./cfs-member-classes";

/**
 * Saving a steel floor or roof as parts: each member becomes one part made of
 * its own web, flanges and lips. Saving again replaces the parts tagged with
 * this set and nothing else, and the same framing saves to the same parts.
 */

type Elements = Readonly<Record<string, BimElement>>;
export type CfsDeckSavePlan =
  | { readonly ok: true; readonly commands: readonly Command[]; readonly placed: readonly string[]; readonly replaced: readonly string[]; readonly read: CfsDeckRead }
  | { readonly ok: false; readonly reason: string };

export function savedCfsDeckPartIds(elements: Elements, setId: string): string[] {
  return elementsOfKind(elements, "part").filter((el) => (el.values as Readonly<Record<string, unknown>> | undefined)?.[CFS_DECK_PART_KEYS.set] === setId).map((el) => el.id).sort();
}

// Steel is thin: a tenth of a millimetre would lose a twentieth of a flange.
const r = (v: number) => Math.round(v * 1000) / 1000;
const deg = (x: number, y: number) => Math.round(((Math.atan2(y, x) * 180) / Math.PI) * 1e6) / 1e6;
const material = STRUCTURAL_MATERIAL.galvanizedDeck;

interface PartPlan { readonly name: string; readonly geometry: PartTypeDefinition["geometry"]; readonly size: [number, number]; readonly centre: [number, number]; readonly position: Vec2; readonly rotationDeg: number; readonly offsetMm: number; readonly mount?: "on_side" }

export function cfsDeckPartPlan(m: CfsDeckMember, levelMm: number): PartPlan {
  const h = m.widthMm / 2;
  const name = `${m.designation} ${Math.round(m.lengthMm)}`;
  if (m.role === "post") {
    const c = { x: (m.outline.reduce((sum, p) => sum + p.x, 0)) / 4, y: (m.outline.reduce((sum, p) => sum + p.y, 0)) / 4 };
    const [p, q, , s] = m.outline as readonly [Vec2, Vec2, Vec2, Vec2];
    const x = unit(p, q);
    const local = (at: Vec2): [number, number] => [r((at.x - c.x) * x.x + (at.y - c.y) * x.y), r(-(at.x - c.x) * x.y + (at.y - c.y) * x.x)];
    return {
      name, geometry: m.pieces.map((piece) => ({ kind: "extrusion", profile: piece.outline.map(local), z: 0, height: r(m.zMax - m.zMin), material })),
      size: [r(Math.hypot(q.x - p.x, q.y - p.y)), r(Math.hypot(s.x - p.x, s.y - p.y))], centre: [0, 0], position: { x: r(c.x), y: r(c.y) }, rotationDeg: deg(x.x, x.y), offsetMm: r(m.zMin - levelMm),
    };
  }
  const d = unit(m.a, m.b);
  const left = { x: -d.y, y: d.x };
  const L = Math.hypot(m.b.x - m.a.x, m.b.y - m.a.y);
  const across = (p: Vec2) => (p.x - m.a.x) * left.x + (p.y - m.a.y) * left.y;
  const cross = m.top.rise.x * left.x + m.top.rise.y * left.y;
  const at = (piece: CfsPiece, z: number, p: Vec2) => planeZ({ at: piece.tilt?.at ?? p, z, rise: piece.tilt?.rise ?? { x: 0, y: 0 } }, p);
  const low = Math.min(...m.pieces.flatMap((piece) => piece.outline.map((p) => at(piece, piece.z0, p))));
  if (Math.abs(cross) > 1e-6) {
    // A strap across a slope lies along its length, its section tilted: local x from -L to 0, from the end at b.
    return {
      name, geometry: m.pieces.map((piece) => {
        const [s0, s1] = [Math.min(...piece.outline.map(across)), Math.max(...piece.outline.map(across))];
        const z = (v: number, s: number) => r(at(piece, v, { x: m.a.x + left.x * s, y: m.a.y + left.y * s }) - low);
        // Turned end for end, left of a to b is the other way.
        return { kind: "extrusion", profile: [[z(piece.z0, s0), r(-s0)], [z(piece.z0, s1), r(-s1)], [z(piece.z1, s1), r(-s1)], [z(piece.z1, s0), r(-s0)]], z: 0, height: r(L), material };
      }),
      size: [r(L), r(2 * h)], centre: [r(-L / 2), 0], position: { x: r(m.a.x), y: r(m.a.y) }, rotationDeg: deg(-d.x, -d.y), offsetMm: r(low - levelMm), mount: "on_side",
    };
  }
  // On its side: local y along the member, local x from -width to 0 across it, height up. Its right edge is the origin.
  return {
    name, geometry: m.pieces.map((piece) => {
      const [s0, s1] = [Math.min(...piece.outline.map(across)), Math.max(...piece.outline.map(across))];
      const z = (v: number, p: Vec2) => r(at(piece, v, p) - low);
      return { kind: "extrusion", profile: [[z(piece.z0, m.a), 0], [z(piece.z0, m.b), r(L)], [z(piece.z1, m.b), r(L)], [z(piece.z1, m.a), 0]], z: r(s0 + h), height: r(s1 - s0), material };
    }),
    size: [r(2 * h), r(L)], centre: [r(-h), r(L / 2)], position: { x: r(m.a.x - left.x * h), y: r(m.a.y - left.y * h) }, rotationDeg: deg(d.y, -d.x), offsetMm: r(low - levelMm), mount: "on_side",
  };
}

export function planCfsDeckSave(elements: Elements, set: BimElement, levelId: string, units?: UnitSystem): CfsDeckSavePlan {
  const kind = cfsDeckKind(set);
  const read = kind ? cfsDeckOf(elements, set, units) : null;
  if (!kind || !read) return { ok: false, reason: `${set.id} is not a steel floor or roof framing set.` };
  if (read.settings.drawingOnly) return { ok: false, reason: "This copy shares the drawing only. Save the framing in the owner's model." };
  if (read.duplicateOf) return { ok: false, reason: `${set.id} is a duplicate: ${kind} ${read.hostId} is framed by ${read.duplicateOf}. Save that one, and delete this one.` };
  if (!read.complete) return { ok: false, reason: `The framing of ${kind} ${read.hostId ?? "?"} is incomplete, and is not saved as if it were complete: ${read.findings.filter((f) => f.severity === "error" || f.incomplete).map((f) => f.message).join(" ")}` };
  const level = elements[levelId];
  const levelMm = level?.kind === "level" ? level.elevationMm : (levelOf(elements, set)?.elevationMm ?? 0);
  const replaced = savedCfsDeckPartIds(elements, set.id);
  const commands: Command[] = [];
  if (replaced.length) commands.push({ type: "delete_elements", ids: replaced, policy: "disconnect" } as Command);
  const types = new Set<string>();
  for (const m of read.members) {
    const p = cfsDeckPartPlan(m, levelMm);
    const typeId = derivedId(`${set.id}~type~${inputDigest([p.name, p.geometry])}`);
    const first = !types.has(typeId) && elements[typeId] === undefined;
    types.add(typeId);
    const definition = {
      familyName: "Cold-formed steel framing member", typeName: p.name.slice(0, 80), category: "generic", hosting: "free", description: "A cold-formed steel member saved from steel floor or roof framing. Its bends are drawn square.",
      typeParams: [], typeValues: {}, instanceParams: [], connectors: [], geometry: p.geometry, symbol: [{ kind: "rect", pen: "thin", center: p.centre, size: p.size }], tagFields: [], source: { kind: "script" },
    } satisfies PartTypeDefinition;
    commands.push({ type: "place_part", partId: m.id, typeId, ...(first ? { partType: definition } : {}), levelId, position: p.position, rotationDeg: p.rotationDeg, offsetMm: p.offsetMm, ...(p.mount ? { mount: p.mount } : {}), mark: m.key.slice(0, 40) } as Command);
  }
  const placed = read.members.map((m) => m.id);
  for (const { id: classId } of Object.values(CFS_MEMBER_CLASSES)) {
    const ids = read.members.filter((m) => cfsMemberClassOf(m.role) === classId).map((m) => m.id);
    for (let i = 0; i < ids.length; i += 500) commands.push({ type: "set_element_class", elementIds: ids.slice(i, i + 500), classId } as Command);
  }
  for (const m of read.members) commands.push({ type: "set_element_values", elementIds: [m.id], values: { [CFS_DECK_PART_KEYS.set]: set.id, [CFS_DECK_PART_KEYS.member]: m.key } } as Command);
  commands.push({ type: "set_element_values", elementIds: [set.id], values: cfsDeckSavedValues(kind, { signature: read.signature, count: placed.length }) } as Command);
  return { ok: true, commands, placed, replaced, read };
}

export function planCfsDeckUnsave(elements: Elements, set: BimElement): Command[] {
  const kind = cfsDeckKind(set);
  if (!kind) return [];
  const ids = savedCfsDeckPartIds(elements, set.id);
  return [...(ids.length ? [{ type: "delete_elements", ids, policy: "disconnect" } as Command] : []), { type: "set_element_values", elementIds: [set.id], values: cfsDeckSavedValues(kind, null) } as Command];
}
