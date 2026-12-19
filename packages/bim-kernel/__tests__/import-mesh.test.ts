import { isMeshOnlyBody, mergeImportMeshes, MESH_GEOMETRY, type ImportMesh } from "../src/import";

const triangle = { positionsMm: [0, 0, 0, 1, 0, 0, 0, 1, 0], indices: [0, 1, 2] };

describe("import mesh assembly", () => {
  it("keeps a single buffer and rebases the second item's local indices", () => {
    expect(mergeImportMeshes([])).toBeUndefined();
    expect(mergeImportMeshes([triangle])?.positionsMm).toBe(triangle.positionsMm);
    const other = { positionsMm: new Float64Array(triangle.positionsMm), indices: new Uint32Array([2, 1, 0]) };
    expect(mergeImportMeshes([triangle, other])?.indices).toEqual(new Uint32Array([0, 1, 2, 5, 4, 3]));
  });

  const broken: ImportMesh[] = [
    { ...triangle, indices: [] },
    { ...triangle, indices: [0, 1, 2, 0] },
    { ...triangle, indices: [0, 1, 3] },
    { ...triangle, indices: [-1, 1, 2] },
    { ...triangle, indices: [0, 1.5, 2] },
    { ...triangle, positionsMm: [...triangle.positionsMm, 2] },
    { ...triangle, positionsMm: [NaN, ...triangle.positionsMm.slice(1)] },
  ];
  it.each(broken)("does not drop or reindex malformed component %#", (bad) => {
    expect(mergeImportMeshes([bad])).toBeUndefined();
    expect(mergeImportMeshes([triangle, bad])).toBeUndefined();
    expect(mergeImportMeshes([bad, triangle])).toBeUndefined();
  });

  it("distinguishes visible surfaces from evidence for a complete product", () => {
    const geometry = { meshes: [triangle], bounds: null, extrusions: [], unread: MESH_GEOMETRY };
    expect(isMeshOnlyBody({ geometry })).toBe(true);
    expect(isMeshOnlyBody({ geometry, openings: 1 })).toBe(false);
    expect(isMeshOnlyBody({ geometry: { ...geometry, meshes: [] } })).toBe(false);
    expect(isMeshOnlyBody({ geometry: { ...geometry, unread: "an incomplete mesh" } })).toBe(false);
  });
});

it("keeps coordinates and rebased indices through JSON snapshots of single and composite records", () => {
  const mesh = { positionsMm: Float64Array.from(triangle.positionsMm), indices: Uint32Array.from(triangle.indices) };
  for (const count of [1, 2, 5]) {
    const stored = mergeImportMeshes(Array(count).fill(mesh), "record");
    expect(JSON.parse(JSON.stringify(stored))).toEqual({
      positionsMm: Array(count).fill(triangle.positionsMm).flat(),
      indices: Array.from({ length: 3 * count }, (_, i) => i),
    });
  }
});
