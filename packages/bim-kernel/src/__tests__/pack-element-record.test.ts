/** @jest-environment node */
import { asElementId } from "../types";
import { packElementRecord, type ElementKindItem } from "../registry/element-kind-point";

test("dynamic elements require a matching namespaced kind, shape and reader", () => {
  const row: ElementKindItem = {
    kind: "sample.marker", label: "Marker",
    shape: { fields: [{ name: "label", form: "text", authored: true }] },
    read: r => "label" in r && typeof r.label === "string" ? { ok: true } : { ok: false, reason: "Missing text" },
  };
  const base = { id: asElementId("m"), kind: row.kind, authoredRev: {}, version: 0 };
  const ok = { ...base, label: "A", extra: 42 };
  expect(packElementRecord([row], ok)).toBe(ok);
  expect(() => packElementRecord([row], base)).toThrow("Invalid record");
  const wrong = { ...base, label: 2 };
  expect(() => packElementRecord([row], wrong)).toThrow("Missing text");
  expect(() => packElementRecord([], ok)).toThrow("No add-on reader");
  expect(() => packElementRecord([{ ...row, kind: "wall" }], { ...ok, kind: "wall" })).toThrow("No add-on reader");
  expect(() => packElementRecord([row], { ...ok, version: -1 })).toThrow("Invalid record");
});
