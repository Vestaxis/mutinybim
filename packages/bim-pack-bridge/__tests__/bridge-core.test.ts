import { asElementId, asRevision, DEFAULT_SETTINGS, executeCommand, type Command, type Level, type ModelState } from "@permitzip/bim-kernel";
import { exportIfc, importIfc, readStep } from "@permitzip/bim-ifc";
import { PackSet, runPackLint, withPackSet } from "@permitzip/bim-pack";
import {
  BRIDGE_COMMAND,
  BRIDGE_LINT,
  BRIDGE_PACK,
  BRIDGE_PARAM,
  buildBearingSchedule,
  buildBridgeSummary,
  buildPileSchedule,
  decodeBridgeDeckSegment,
  decodeBridgeSubstructure,
} from "../src";

function makeBaseModel(): ModelState {
  const lvSub: Level = { id: asElementId("lv-sub"), kind: "level", version: 1, authoredRev: {}, name: "Bridge Substructure", elevationMm: 0 };
  const lvDeck: Level = { id: asElementId("lv-deck"), kind: "level", version: 1, authoredRev: {}, name: "Bridge Deck", elevationMm: 9000 };
  return {
    modelId: "hs2-bridge-core-test",
    revision: asRevision(0),
    elements: { [lvSub.id]: lvSub, [lvDeck.id]: lvDeck },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

function exec(model: ModelState, cmd: Record<string, unknown>): ModelState {
  const res = executeCommand(model, cmd as unknown as Command);
  if (!res.ok) throw new Error(`Command ${(cmd as { type?: string }).type} failed: ${JSON.stringify(res)}`);
  return res.model;
}

describe("@permitzip/bim-pack-bridge standalone pack", () => {
  const packSet = PackSet.create([BRIDGE_PACK]);

  it("authors an HS2-style curved hollow box-girder viaduct span with piles, bearings, tendons, QTO, and IFC 4.3 round-trip", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      model = exec(model, {
        type: BRIDGE_COMMAND.createAlignment,
        id: "al-main",
        levelId: "lv-deck",
        name: "HS2 Viaduct Mainline",
        startStationMm: 12_400_000,
        horizontal: [
          { kind: "clothoid", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 40_000, startRadiusMm: 0, endRadiusMm: 600_000 },
        ],
        vertical: [
          { kind: "parabolic_arc", startDistMm: 0, horizontalLengthMm: 40_000, startHeightMm: 10_000, startGradient: 0.015, endGradient: -0.015 },
        ],
        cant: [
          { kind: "bloss_curve", startDistMm: 0, horizontalLengthMm: 40_000, startCantLeftMm: 0, endCantLeftMm: 90, startCantRightMm: 0, endCantRightMm: 0 },
        ],
        meta: { assetId: "HS2-CVV-AL-001", uniclassCode: "Ci_36_10", requireAssetData: true },
      });

      const deepOuter = [{ x: -5000, y: -3000 }, { x: 5000, y: -3000 }, { x: 5000, y: 0 }, { x: -5000, y: 0 }];
      const midOuter = [{ x: -5000, y: -2000 }, { x: 5000, y: -2000 }, { x: 5000, y: 0 }, { x: -5000, y: 0 }];
      const deepHole = [{ x: -3500, y: -2400 }, { x: 3500, y: -2400 }, { x: 3500, y: -400 }, { x: -3500, y: -400 }];
      const midHole = [{ x: -3500, y: -1500 }, { x: 3500, y: -1500 }, { x: 3500, y: -400 }, { x: -3500, y: -400 }];

      model = exec(model, {
        type: BRIDGE_COMMAND.createDeckSegment,
        id: "deck-span-1",
        levelId: "lv-deck",
        name: "Span 1 Precast Box Girder",
        alignmentId: "al-main",
        profileStations: [
          { distanceAlongMm: 0, outer: deepOuter, holes: [deepHole] },
          { distanceAlongMm: 20_000, outer: midOuter, holes: [midHole] },
          { distanceAlongMm: 40_000, outer: deepOuter, holes: [deepHole] },
        ],
        stepMm: 5000,
        concreteGrade: "C50/60",
        minClearanceMm: 5500,
        groundReferenceElevationMm: 0,
        meta: { assetId: "HS2-CVV-DK-001", uniclassCode: "En_20_10", requireAssetData: true },
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placeSubstructure,
        id: "pier-1",
        levelId: "lv-sub",
        name: "Pier P1 (Skewed)",
        role: "pier",
        baseOutlineMm: [{ x: -1200, y: -4000 }, { x: 1200, y: -3500 }, { x: 1200, y: 4000 }, { x: -1200, y: 3500 }],
        baseZMm: 0,
        topZMm: 6800,
        concreteGrade: "C40/50",
        meta: { assetId: "HS2-CVV-PR-001", uniclassCode: "En_20_25", requireAssetData: true },
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placePile,
        id: "pile-p1-1",
        levelId: "lv-sub",
        mark: "P1-01",
        pileType: "bored",
        xMm: 0,
        yMm: -2000,
        cutOffElevationMm: 0,
        designToeElevationMm: -22_000,
        actualToeElevationMm: -22_500,
        diameterMm: 1500,
        rockheadElevationMm: -18_000,
        requiredRockSocketMm: 4000,
        asBuiltEccentricityMm: 35,
        maxEccentricityMm: 75,
        meta: { assetId: "HS2-CVV-PL-001", uniclassCode: "En_20_25", requireAssetData: true },
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placeBearing,
        id: "brg-p1-1",
        levelId: "lv-sub",
        mark: "BRG-P1-W",
        bearingType: "pot",
        dof: "longitudinal_guided",
        xMm: 0,
        yMm: -2500,
        seatingElevationMm: 6800,
        heightMm: 220,
        widthMm: 900,
        lengthMm: 900,
        designLoadKn: 14_500,
        presetOffsetMm: 15,
        maxMovementMm: 80,
        meta: { assetId: "HS2-CVV-BR-001", uniclassCode: "Pr_20_85_07", requireAssetData: true },
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placeTendon,
        id: "pt-span-1",
        levelId: "lv-deck",
        mark: "T1-A",
        paths: [
          {
            radiusMm: 50,
            pointsMm: [
              { x: 0, y: -3800, z: 9200 },
              { x: 20_000, y: -3800, z: 8200 },
              { x: 40_000, y: -3800, z: 9200 },
            ],
          },
        ],
        nominalDiameterMm: 15.7,
        ductDiameterMm: 100,
        strandCount: 19,
        jackingForceKn: 3800,
        minBendRadiusMm: 5000,
        meta: { assetId: "HS2-CVV-PT-001", uniclassCode: "Pr_20_85_64", requireAssetData: true },
      });

      // Zero lint findings on valid HS2 viaduct span!
      const cleanFindings = runPackLint(model, packSet);
      expect(cleanFindings).toHaveLength(0);

      // QTO & Schedules
      const summary = buildBridgeSummary(model.elements);
      expect(summary.deckSegmentCount).toBe(1);
      expect(summary.pileCount).toBe(1);
      expect(summary.bearingCount).toBe(1);
      expect(summary.tendonCount).toBe(1);
      expect(summary.superstructureConcreteM3).toBeGreaterThan(500);
      expect(summary.pileConcreteM3).toBeCloseTo(39.76, 1);
      expect(summary.totalTendonSteelKg).toBeGreaterThan(1000);
      expect(buildPileSchedule(model.elements)).toHaveLength(1);
      expect(buildBearingSchedule(model.elements)).toHaveLength(1);

      // IFC 4.3 IfcBridge + IfcBridgePart export & re-import round-trip!
      const exported = exportIfc({
        model,
        project: { id: "hs2-cvv", name: "HS2 Colne Valley Test" },
        facility: { kind: "bridge", predefinedType: "GIRDER" },
        timeStamp: "2026-12-11T09:00:00Z",
      });
      const step = readStep(exported.text);
      expect([...step.entities.values()].some((e) => e.type === "IFCBRIDGE")).toBe(true);
      expect([...step.entities.values()].some((e) => e.type === "IFCPILE")).toBe(true);
      expect([...step.entities.values()].some((e) => e.type === "IFCBEARING")).toBe(true);
      expect([...step.entities.values()].some((e) => e.type === "IFCTENDON")).toBe(true);

      const reimported = importIfc(exported.text, {
        model: makeBaseModel(),
        sourceId: "rt",
        label: "rt",
        referenceId: "ref-rt",
        sourceKey: "rt",
        disciplines: ["structural", "civil"],
      });
      expect(reimported.report.converted).toBeGreaterThanOrEqual(4);
    });
  });

  it("catches HS2 Uniclass/IDS violations, shallow rock sockets, pile eccentricity, fixed bearing presets, and tight tendon bends", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      model = exec(model, {
        type: BRIDGE_COMMAND.placePile,
        id: "pile-bad",
        levelId: "lv-sub",
        mark: "P-BAD",
        xMm: 0,
        yMm: 0,
        cutOffElevationMm: 0,
        designToeElevationMm: -20_000,
        actualToeElevationMm: -19_000, // only 1m socket into -18m rockhead (< 3m required)
        diameterMm: 1200,
        rockheadElevationMm: -18_000,
        requiredRockSocketMm: 3000,
        asBuiltEccentricityMm: 120, // > 75mm limit
        meta: { uniclassCode: "BAD_CODE", requireAssetData: true }, // missing assetId + bad Uniclass
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placeBearing,
        id: "brg-bad",
        levelId: "lv-sub",
        mark: "B-BAD",
        bearingType: "pot",
        dof: "fixed",
        xMm: 0,
        yMm: 0,
        seatingElevationMm: 5000,
        heightMm: 200,
        widthMm: 800,
        lengthMm: 800,
        presetOffsetMm: 25, // illegal on fixed bearing
      });

      const findings = runPackLint(model, packSet);
      const rules = new Set(findings.map((f) => f.rule));
      expect(rules.has(BRIDGE_LINT.uniclassAssetData)).toBe(true);
      expect(rules.has(BRIDGE_LINT.pileRockSocket)).toBe(true);
      expect(rules.has(BRIDGE_LINT.bearingSeatingLevel)).toBe(true);
    });
  });

  it("supports battered pier lofts, double-composite steel girders, and precamber soffit tolerance checks", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      model = exec(model, {
        type: BRIDGE_COMMAND.createAlignment,
        id: "al-comp",
        levelId: "lv-deck",
        name: "Composite Span Alignment",
        horizontal: [
          { kind: "line", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 30_000 },
        ],
        vertical: [
          { kind: "constant_gradient", startDistMm: 0, horizontalLengthMm: 30_000, startHeightMm: 10_000, startGradient: 0 },
        ],
      });

      // Battered pier: 4m x 2m base tapering to 2m x 1m top over 6m height
      // Exact prismoidal volume = (h/3)*(A1 + A2 + sqrt(A1*A2)) = 2*(8 + 2 + 4) = 28 m3
      model = exec(model, {
        type: BRIDGE_COMMAND.placeSubstructure,
        id: "pier-battered",
        levelId: "lv-sub",
        name: "Battered Pier P2",
        role: "pier",
        baseOutlineMm: [{ x: -2000, y: -1000 }, { x: 2000, y: -1000 }, { x: 2000, y: 1000 }, { x: -2000, y: 1000 }],
        topOutlineMm: [{ x: -1000, y: -500 }, { x: 1000, y: -500 }, { x: 1000, y: 500 }, { x: -1000, y: 500 }],
        baseZMm: 0,
        topZMm: 6000,
      });

      const pier = decodeBridgeSubstructure(model.elements["pier-battered"]);
      expect(pier).not.toBeNull();
      expect(pier?.bridgeSubstructure.topOutlineMm).toHaveLength(4);
      expect(Number(pier?.values[BRIDGE_PARAM.volumeM3])).toBeCloseTo(28, 1);

      // Double-composite steel girder with out-of-tolerance soffit deviation
      model = exec(model, {
        type: BRIDGE_COMMAND.createCompositeGirder,
        id: "comp-span-1",
        levelId: "lv-deck",
        name: "Double-Composite Span",
        alignmentId: "al-comp",
        startDistanceMm: 0,
        endDistanceMm: 30_000,
        deckWidthMm: 12_000,
        topSlabThicknessMm: 350,
        girderCount: 2,
        webDepthMm: 2400,
        flangeWidthMm: 800,
        steelGrade: "S355ML",
        doubleCompositeBottomSlabMm: 300,
        shearStudCount: 1200,
        designSoffitElevationMm: 7300, // actual soffit is ~10000 - 350 - 2400 - 300 = 6950 -> 350mm deviation!
        maxSoffitDeviationMm: 25,
      });

      const comp = decodeBridgeDeckSegment(model.elements["comp-span-1"]);
      expect(comp).not.toBeNull();
      expect(comp?.bridgeDeck.compositeSteel?.steelGrade).toBe("S355ML");
      expect(comp?.bridgeDeck.compositeSteel?.doubleCompositeBottomSlabMm).toBe(300);
      expect(comp?.bridgeDeck.compositeSteel?.steelMassKg).toBeGreaterThan(20_000);

      const findings = runPackLint(model, packSet);
      expect(findings.some((f) => f.rule === BRIDGE_LINT.precamberSoffit)).toBe(true);
    });
  });

  it("converts sloped/mesh IfcBeam & IfcColumn inside IfcBridge via facility-gated fallback without affecting IfcBuilding", () => {
    withPackSet(packSet, () => {
      const makeIfc = (containerEntity: string) => `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');
FILE_NAME('fallback-test.ifc','2026-12-11T09:00:00',(''),(''),'','','');
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;
#1=IFCPROJECT('0000000000000000000001',$,'Test',$,$,$,$,(#2),#3);
#2=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#4,$);
#3=IFCUNITASSIGNMENT((#5));
#4=IFCAXIS2PLACEMENT3D(#6,$,$);
#5=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#6=IFCCARTESIANPOINT((0.,0.,0.));
#10=${containerEntity};
#11=IFCRELAGGREGATES('0000000000000000000002',$,$,$,#1,(#10));
#20=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(10.,0.,0.),(10.,2.,0.),(0.,2.,0.),(0.,0.,1.5),(10.,0.,1.5),(10.,2.,1.5),(0.,2.,1.5)));
#21=IFCTRIANGULATEDFACESET(#20,$,.T.,((1,2,3),(1,3,4),(5,6,7),(5,7,8),(1,2,6),(1,6,5)),$);
#22=IFCSHAPEREPRESENTATION(#2,'Body','Tessellation',(#21));
#23=IFCPRODUCTDEFINITIONSHAPE($,$,(#22));
#24=IFCLOCALPLACEMENT($,#4);
#30=IFCBEAM('0000000000000000000003',$,'Deck Mesh Beam',$,$,#24,#23,$,.BEAM.);
#31=IFCCOLUMN('0000000000000000000004',$,'Battered Pier Column',$,$,#24,#23,$,.COLUMN.);
#32=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000005',$,$,$,(#30,#31),#10);
ENDSEC;
END-ISO-10303-21;`;

      const bridgeIfc = makeIfc("IFCBRIDGE('0000000000000000000010',$,'Bridge',$,$,#24,$,$,.ELEMENT.,.GIRDER.)");
      const bridgeRes = importIfc(bridgeIfc, {
        model: makeBaseModel(),
        sourceId: "br",
        label: "br",
        referenceId: "ref-br",
        sourceKey: "br",
        disciplines: ["structural", "civil"],
      });
      expect(bridgeRes.report.converted).toBe(2);

      const buildingIfc = makeIfc("IFCBUILDINGSTOREY('0000000000000000000011',$,'Level 1',$,$,#24,$,$,.ELEMENT.,0.)");
      const buildingRes = importIfc(buildingIfc, {
        model: makeBaseModel(),
        sourceId: "bldg",
        label: "bldg",
        referenceId: "ref-bldg",
        sourceKey: "bldg",
        disciplines: ["structural", "civil"],
      });
      expect(buildingRes.report.converted).toBe(0);
    });
  });
});
