import { closedTriangleMeshVolumeM3, sweepSectionAlongAlignment, tessellateSectionedSolid, type SectionedStation } from "../math/sectioned-solid";
import type { Alignment3dSpec } from "../math/alignment-3d";

describe("Multi-loop variable-section loft & alignment sweep solids", () => {
  it("tessellates a hollow concrete box girder with exact analytical volume parity", () => {
    // 20m straight hollow box girder: 6m x 2m outer, 4m x 1m inner cell -> cross-section area = 12 - 4 = 8 m^2 -> V = 160 m^3
    const outer = [
      { x: -3000, y: -1000 },
      { x: 3000, y: -1000 },
      { x: 3000, y: 1000 },
      { x: -3000, y: 1000 },
    ];
    const hole = [
      { x: -2000, y: -500 },
      { x: 2000, y: -500 },
      { x: 2000, y: 500 },
      { x: -2000, y: 500 },
    ];
    const stations: SectionedStation[] = [
      { frame: { origin: { x: 0, y: 0, z: 0 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, normal: { x: 1, y: 0, z: 0 } }, outer, holes: [hole] },
      { frame: { origin: { x: 20_000, y: 0, z: 0 }, uAxis: { x: 0, y: 1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, normal: { x: 1, y: 0, z: 0 } }, outer, holes: [hole] },
    ];

    const mesh = tessellateSectionedSolid(stations, { capEnds: true });
    expect(mesh).not.toBeNull();
    expect(mesh!.indices.length).toBeGreaterThan(24);
    expect(mesh!.volumeM3).toBeCloseTo(160, 2);
  });

  it("sweeps a haunched (variable-depth) hollow box girder along a curved canted alignment", () => {
    const alignment: Alignment3dSpec = {
      horizontal: [
        { kind: "circular_arc", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 40_000, startRadiusMm: 400_000 },
      ],
      vertical: [
        { kind: "parabolic_arc", startDistMm: 0, horizontalLengthMm: 40_000, startHeightMm: 10_000, startGradient: 0.02, endGradient: -0.02 },
      ],
      cant: [
        { kind: "constant_cant", startDistMm: 0, horizontalLengthMm: 40_000, startCantLeftMm: 60, startCantRightMm: 0 },
      ],
    };

    const deepOuter = [
      { x: -5000, y: -3000 },
      { x: 5000, y: -3000 },
      { x: 5000, y: 0 },
      { x: -5000, y: 0 },
    ];
    const shallowOuter = [
      { x: -5000, y: -1800 },
      { x: 5000, y: -1800 },
      { x: 5000, y: 0 },
      { x: -5000, y: 0 },
    ];
    const deepHole = [
      { x: -3500, y: -2400 },
      { x: 3500, y: -2400 },
      { x: 3500, y: -400 },
      { x: -3500, y: -400 },
    ];
    const shallowHole = [
      { x: -3500, y: -1300 },
      { x: 3500, y: -1300 },
      { x: 3500, y: -400 },
      { x: -3500, y: -400 },
    ];

    const mesh = sweepSectionAlongAlignment(
      alignment,
      [
        { distanceAlongMm: 0, outer: deepOuter, holes: [deepHole] },
        { distanceAlongMm: 20_000, outer: shallowOuter, holes: [shallowHole] },
        { distanceAlongMm: 40_000, outer: deepOuter, holes: [deepHole] },
      ],
      { stepMm: 5000 },
    );

    expect(mesh).not.toBeNull();
    // Average net area: deep = 30 - 14 = 16 m^2, shallow = 18 - 6.3 = 11.7 m^2 -> avg ~13.85 m^2 * 40m ≈ 554 m^3
    expect(mesh!.volumeM3).toBeGreaterThan(500);
    expect(mesh!.volumeM3).toBeLessThan(610);
  });
});

it.each([0, 30000, 450000000])("measures only complete solids at offset %i mm, including repeated cap vertices", offset => {
  const points = [0, 0, 0, 1000, 0, 0, 0, 2000, 0, 0, 0, 3000, 0, 0, 0].map(v => v + offset);
  const faces = [4, 2, 1, 0, 1, 3, 1, 2, 3, 2, 0, 3];
  expect(closedTriangleMeshVolumeM3(points, faces)).toBeCloseTo(1, 10);
  expect(closedTriangleMeshVolumeM3(points, faces.slice(3))).toBeUndefined();
  expect(closedTriangleMeshVolumeM3(points, [...faces, 0, 2, 1, 0, 1, 2])).toBeUndefined();
  expect(closedTriangleMeshVolumeM3(points, [0, 1, 2, ...faces.slice(3)])).toBeUndefined();
  expect(closedTriangleMeshVolumeM3(points, [404, ...faces.slice(1)])).toBeUndefined();
});

describe("hollow station correspondence", () => {
  const box = (x: number, y: number) => [{ x, y }, { x: -x, y }, { x: -x, y: -y }, { x, y: -y }];
  const outer = box(3000, 1000), hole = box(2000, 500);
  const alignment: Alignment3dSpec = {
    horizontal: [{ kind: "line", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 20000 }],
  };
  const first = { distanceAlongMm: 0, outer, holes: [hole] };
  const last = { ...first, distanceAlongMm: 20000 };

  it("preserves corners, volume and closure regardless of ring start, winding or extra edge samples", () => {
    for (const reverse of [true, false]) for (let i = 0; i < 4; i++) {
      const rotate = (pts: typeof outer) => {
        const loop = [...pts.slice(i), ...pts.slice(0, i)];
        if (reverse) loop.reverse();
        return [...loop, loop[0]!];
      };
      const extra = [outer[0]!, { x: 100, y: 1000 }, ...outer.slice(1)];
      const end = { ...last, outer: rotate(extra), holes: [rotate(hole)] };
      const mesh = sweepSectionAlongAlignment(alignment, [end, first])!;
      expect(mesh.volumeM3).toBeCloseTo(160, 7);
      expect(closedTriangleMeshVolumeM3(mesh.positionsMm, mesh.indices)).toBeCloseTo(160, 7);
    }
  });

  it("rejects ambiguous stations and invalid voids instead of counting the envelope", () => {
    for (const override of [
      { distanceAlongMm: 0 }, { distanceAlongMm: NaN }, { holes: [] }, { holes: [[]] },
      { holes: [hole.slice(0, 2)] }, { holes: [box(3000, 500)] }, { holes: [box(3100, 500)] },
      { holes: [[...hole, { x: NaN, y: 0 }]] }, { outer: [outer[0]!, outer[2]!, outer[1]!, outer[3]!] },
    ]) expect(sweepSectionAlongAlignment(alignment, [first, { ...last, ...override }])).toBeNull();
    expect(sweepSectionAlongAlignment(alignment, [first, first, last])).toBeNull();
  });

  it.each([[1, 1], [1, -1], [-1, 1], [-1, -1]] as const)("closes a growing chamfer at corner (%i, %i) regardless of ring start", (sx, sy) => {
    const plain = box(3000, 1000);
    const bevel = [{ x: 3000, y: 900 }, { x: 2900, y: 1000 }, ...plain.slice(1)].map(p => ({ x: sx * p.x, y: sy * p.y }));
    const rotate = (p: typeof plain, i: number) => p.slice(i).concat(p.slice(0, i));
    // The removed triangular pyramid grows from zero to 100 mm on each leg.
    const expected = 240 - 0.1 * 0.1 * 20 / 6;
    for (let i = 0; i < plain.length; i++) for (let j = 0; j < bevel.length; j++) {
      const pair = [rotate(plain, i), rotate(bevel, j).reverse()];
      for (const [a, b] of [pair, pair.slice().reverse()]) {
        const mesh = sweepSectionAlongAlignment(alignment, [
          { distanceAlongMm: 0, outer: a! }, { distanceAlongMm: 20000, outer: b! },
        ])!;
        expect(mesh.volumeM3).toBeCloseTo(expected, 8);
        expect(closedTriangleMeshVolumeM3(mesh.positionsMm, mesh.indices)).toBeCloseTo(expected, 8);
      }
    }
  });

  it("matches the two box girder cells by location even when the file lists them in reverse", () => {
    const cell = (cx: number) => box(1000, 500).map(p => ({ ...p, x: p.x + cx }));
    const cells = [cell(-1500), cell(1500)];
    const mesh = sweepSectionAlongAlignment(alignment, [
      { ...first, holes: cells }, { ...last, holes: cells.slice().reverse() },
    ])!;
    expect(mesh.volumeM3).toBeCloseTo(160, 8);
    expect(closedTriangleMeshVolumeM3(mesh.positionsMm, mesh.indices)).toBeCloseTo(160, 8);
  });

  it("tracks stacked voids by position when the wider cell changes over the span", () => {
    const cell = (y: number, w: number) => box(w, 200).map(p => ({ ...p, y: p.y + y }));
    const mesh = sweepSectionAlongAlignment(alignment, [
      { ...first, holes: [cell(-500, 1000), cell(500, 1500)] },
      { ...last, holes: [cell(500, 1000), cell(-500, 1500)] },
    ])!;
    expect(mesh.volumeM3).toBeCloseTo(200, 8);
  });

  it("keeps a bevel inside a void closed and refuses transitions that skip a corner", () => {
    const bevel = [{ x: 2000, y: 400 }, { x: 1900, y: 500 }, ...hole.slice(1)];
    const mesh = sweepSectionAlongAlignment(alignment, [first, { ...last, holes: [bevel] }])!;
    expect(mesh.volumeM3).toBeCloseTo(160 + 0.1 * 0.1 * 20 / 6, 8);
    const small = bevel.map(p => ({ x: p.x / 100 + 2500, y: p.y / 100 + 800 }));
    expect(sweepSectionAlongAlignment(alignment, [
      { distanceAlongMm: 0, outer }, { distanceAlongMm: 20000, outer: small },
    ])).toBeNull();
  });
});
