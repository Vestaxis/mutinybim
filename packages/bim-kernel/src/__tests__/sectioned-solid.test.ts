import { sweepSectionAlongAlignment, tessellateSectionedSolid, type SectionedStation } from "../math/sectioned-solid";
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
