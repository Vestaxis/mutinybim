import {
  buildAlignmentProfileBands,
  filterElementsByChainage,
  projectDevelopedElevation,
  sliceCorridorCrossSections,
  sweepSectionAlongAlignment,
  type Alignment3dSpec,
} from "../../index";

describe("corridor cross-section strips, developed elevation, profile bands, and chainage cropping", () => {
  const alignment: Alignment3dSpec = {
    startStationMm: 10_000_000, // Ch 10+000
    horizontal: [
      { kind: "circular_arc", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 60_000, startRadiusMm: 400_000, endRadiusMm: 400_000 },
    ],
    vertical: [
      { kind: "constant_gradient", startDistMm: 0, horizontalLengthMm: 60_000, startHeightMm: 10_000, startGradient: 0.02 },
    ],
    cant: [
      { kind: "constant_cant", startDistMm: 0, horizontalLengthMm: 60_000, startCantLeftMm: 75, endCantLeftMm: 75, startCantRightMm: 0, endCantRightMm: 0 },
    ],
  };

  const outer = [
    { x: -5000, y: -2000 },
    { x: 5000, y: -2000 },
    { x: 5000, y: 0 },
    { x: -5000, y: 0 },
  ];
  const hole = [
    { x: -3500, y: -1500 },
    { x: 3500, y: -1500 },
    { x: 3500, y: -400 },
    { x: -3500, y: -400 },
  ];

  const swept = sweepSectionAlongAlignment(
    alignment,
    [
      { distanceAlongMm: 0, outer, holes: [hole] },
      { distanceAlongMm: 60_000, outer, holes: [hole] },
    ],
    { stepMm: 5000 },
  )!;

  it("slices perpendicular cross-section strips along a curved canted hollow box-girder viaduct", () => {
    const strips = sliceCorridorCrossSections(
      alignment,
      [{ id: "deck-1", kind: "bridge.deck_segment", positionsMm: swept.positionsMm, indices: swept.indices }],
      [15_000, 30_000, 45_000],
    );

    expect(strips).toHaveLength(3);
    for (const st of strips) {
      expect(st.segments.length).toBeGreaterThanOrEqual(8); // outer + inner hollow cell walls
      expect(st.boundsUv).not.toBeNull();
      // Deck width is ~10m (-5000..+5000)
      expect(st.boundsUv!.maxU - st.boundsUv!.minU).toBeGreaterThan(9500);
      expect(st.boundsUv!.maxU - st.boundsUv!.minU).toBeLessThan(10500);
      expect(st.horizontalRadiusMm).toBeCloseTo(400_000, -2);
      expect(st.grade).toBeCloseTo(0.02, 4);
      expect(st.cantMm).toBeCloseTo(75, 0);
    }
    // Elevation climbs by 0.02 * 30m = 600mm between station 15m and 45m
    expect(strips[2]!.boundsUv!.maxV - strips[0]!.boundsUv!.maxV).toBeCloseTo(600, -1);
  });

  it("projects unrolled developed elevation envelopes and builds alignment profile bands", () => {
    const envs = projectDevelopedElevation(alignment, [
      { id: "deck-1", kind: "bridge.deck_segment", positionsMm: swept.positionsMm, indices: swept.indices },
    ]);
    expect(envs).toHaveLength(1);
    expect(envs[0]!.minStationMm).toBeCloseTo(10_000_000, -3);
    expect(envs[0]!.maxStationMm).toBeCloseTo(10_060_000, -3);
    expect(envs[0]!.bins.length).toBeGreaterThan(10);

    const bands = buildAlignmentProfileBands(alignment, [0, 30_000, 60_000]);
    expect(bands.map((b) => b.label)).toEqual(["Horiz Radius", "Vert Grade", "Applied Cant"]);
    expect(bands[0]!.values[1]!.text).toBe("R=400m");
    expect(bands[1]!.values[1]!.text).toBe("2.00%");
    expect(bands[2]!.values[1]!.text).toBe("75mm");
  });

  it("crops elements cleanly by chainage window", () => {
    const candidates = [
      { id: "pier-0", centerMm: { x: 0, y: 0 } },
      { id: "pier-30", centerMm: { x: 29_972, y: 1124 } },
      { id: "pier-60", centerMm: { x: 59_775, y: 4491 } },
      { id: "far-away", centerMm: { x: 500_000, y: 500_000 } },
    ];
    const windowEls = filterElementsByChainage(alignment, candidates, 20_000, 40_000, { maxLateralMm: 5000 });
    expect(windowEls.map((e) => e.id)).toEqual(["pier-30"]);
    // Even with a wide default lateral corridor (80 m), elements outside longitudinal [20m, 40m] are excluded!
    const wideLatEls = filterElementsByChainage(alignment, candidates, 20_000, 40_000);
    expect(wideLatEls.map((e) => e.id)).toEqual(["pier-30"]);
  });
});
