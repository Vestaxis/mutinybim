import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MESH_GEOMETRY } from "@permitzip/bim-kernel";
import { readIfcSource } from "../src";

const CACHE_DIR = resolve(__dirname, "../../../.fixtures-cache/bridge-datasets");

describe("IFC 4.3 sectioned & directrix-swept solid import", () => {
  it("reads buildingSMART IfcSectionedSolidHorizontal, IfcFixedReferenceSweptAreaSolid, and IfcDirectrixDerivedReferenceSweptAreaSolid spec models as meshes", () => {
    const files = [
      "bs_spec_sectioned_solid_horizontal.ifc",
      "bs_spec_fixed_ref_swept_solid.ifc",
      "bs_if_ddrsas_1.ifc",
      "bs_if_ssh_06.ifc",
    ];
    for (const file of files) {
      const abs = resolve(CACHE_DIR, file);
      if (!existsSync(abs)) continue;
      const src = readIfcSource(readFileSync(abs, "utf8"), {
        sourceId: file,
        label: file,
        disciplines: ["structural", "civil"],
      });
      const withMeshes = src.products.filter((p) => (p.geometry.meshes?.length ?? 0) > 0);
      expect(withMeshes.length).toBeGreaterThanOrEqual(1);
      for (const p of withMeshes) {
        expect(p.geometry.unread).toBe(MESH_GEOMETRY);
        expect(p.geometry.meshes![0]!.indices.length).toBeGreaterThanOrEqual(12);
      }
    }
  });
});
