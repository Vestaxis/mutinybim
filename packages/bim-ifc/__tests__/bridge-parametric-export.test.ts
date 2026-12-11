import {
  alignment3dLengthMm,
  asElementId,
  asRevision,
  DEFAULT_SETTINGS,
  evaluateAlignmentFrame,
  executeCommand,
  type Command,
  type Level,
  type ModelState,
} from "@permitzip/bim-kernel";
import { PackSet, withPackSet } from "@permitzip/bim-pack";
import { BRIDGE_COMMAND, BRIDGE_KIND, BRIDGE_PACK, decodeBridgeAlignment } from "@permitzip/bim-pack-bridge";
import { exportIfc, importIfc, readIfcSource, readStep } from "../src";

function makeBaseModel(): ModelState {
  const lvDeck: Level = { id: asElementId("lv-deck"), kind: "level", version: 1, authoredRev: {}, name: "Bridge Deck", elevationMm: 10_000 };
  return {
    modelId: "bridge-parametric-export-test",
    revision: asRevision(0),
    elements: { [lvDeck.id]: lvDeck },
    connections: [],
    settings: DEFAULT_SETTINGS,
  };
}

function exec(model: ModelState, cmd: Record<string, unknown>): ModelState {
  const res = executeCommand(model, cmd as unknown as Command);
  if (!res.ok) throw new Error(`Command failed: ${JSON.stringify(res)}`);
  return res.model;
}

describe("IFC 4.3 parametric alignment, sectioned-solid, and tendon export", () => {
  const packSet = PackSet.create([BRIDGE_PACK]);

  it("emits parametric IfcAlignment, IfcSectionedSolidHorizontal, and IfcTendon attributes and round-trips through readIfcSource", () => {
    withPackSet(packSet, () => {
      let model = makeBaseModel();

      // Deliberately use id "zz-align" after "aa-deck" alphabetically to verify alignment-first ordering.
      model = exec(model, {
        type: BRIDGE_COMMAND.createAlignment,
        id: "zz-align",
        levelId: "lv-deck",
        name: "Curved Viaduct Alignment",
        horizontal: [
          { kind: "clothoid", startPoint: { x: 0, y: 0 }, startDirectionRad: 0, lengthMm: 40_000, startRadiusMm: 0, endRadiusMm: 500_000 },
        ],
        vertical: [
          { kind: "parabolic_arc", startDistMm: 0, horizontalLengthMm: 40_000, startHeightMm: 10_000, startGradient: 0.015, endGradient: -0.015 },
        ],
        cant: [
          { kind: "bloss_curve", startDistMm: 0, horizontalLengthMm: 40_000, startCantLeftMm: 0, endCantLeftMm: 80, startCantRightMm: 0, endCantRightMm: 0 },
        ],
      });

      const outer = [{ x: -5000, y: -2500 }, { x: 5000, y: -2500 }, { x: 5000, y: 0 }, { x: -5000, y: 0 }];
      const hole = [{ x: -3500, y: -2000 }, { x: 3500, y: -2000 }, { x: 3500, y: -400 }, { x: -3500, y: -400 }];

      model = exec(model, {
        type: BRIDGE_COMMAND.createDeckSegment,
        id: "aa-deck",
        levelId: "lv-deck",
        name: "Hollow Box Span 1",
        alignmentId: "zz-align",
        profileStations: [
          { distanceAlongMm: 0, outer, holes: [hole] },
          { distanceAlongMm: 20_000, outer, holes: [hole] },
          { distanceAlongMm: 40_000, outer, holes: [hole] },
        ],
      });

      model = exec(model, {
        type: BRIDGE_COMMAND.placeTendon,
        id: "pt-1",
        levelId: "lv-deck",
        mark: "PT-01",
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
        strandCount: 19,
        steelGrade: "Y1860S7",
        jackingForceKn: 3800,
        minBendRadiusMm: 5000,
      });

      const exported = exportIfc({
        model,
        project: { id: "param-bridge", name: "Parametric Bridge Export" },
        facility: { kind: "bridge", predefinedType: "GIRDER" },
        timeStamp: "2026-12-11T10:00:00Z",
      });

      const step = readStep(exported.text);
      const types = new Set([...step.entities.values()].map((e) => e.type));

      expect(types.has("IFCALIGNMENT")).toBe(true);
      expect(types.has("IFCALIGNMENTHORIZONTAL")).toBe(true);
      expect(types.has("IFCALIGNMENTVERTICAL")).toBe(true);
      expect(types.has("IFCALIGNMENTCANT")).toBe(true);
      expect(types.has("IFCALIGNMENTSEGMENT")).toBe(true);
      expect(types.has("IFCCOMPOSITECURVE")).toBe(true);
      expect(types.has("IFCGRADIENTCURVE")).toBe(true);
      expect(types.has("IFCSEGMENTEDREFERENCECURVE")).toBe(true);
      expect(types.has("IFCCLOTHOID")).toBe(true);
      expect(types.has("IFCPOLYNOMIALCURVE")).toBe(true);
      expect(types.has("IFCSECTIONEDSOLIDHORIZONTAL")).toBe(true);
      expect(types.has("IFCARBITRARYPROFILEDEFWITHVOIDS")).toBe(true);
      expect(types.has("IFCPOINTBYDISTANCEEXPRESSION")).toBe(true);
      expect(types.has("IFCAXIS2PLACEMENTLINEAR")).toBe(true);
      expect(types.has("IFCTENDON")).toBe(true);

      // Verify IfcTendon own attributes (SteelGrade, NominalDiameter, CrossSectionArea, TensionForce, MinCurvatureRadius)
      const tendonEnt = [...step.entities.values()].find((e) => e.type === "IFCTENDON");
      expect(tendonEnt).toBeDefined();
      expect(tendonEnt!.args[8]).toEqual({ kind: "string", value: "Y1860S7" });
      expect(tendonEnt!.args[10]).toEqual({ kind: "number", value: 15.7 });
      expect(tendonEnt!.args[12]).toEqual({ kind: "number", value: 3_800_000 });
      expect(tendonEnt!.args[16]).toEqual({ kind: "number", value: 5000 });

      // Full round-trip: readIfcSource + importIfc reads back the sectioned solid horizontal deck and tendon!
      const source = readIfcSource(exported.text, { sourceId: "rt", label: "rt", disciplines: ["structural", "civil"] });
      const deckProduct = source.products.find((p) => p.entity === "IfcBeam" && p.predefinedType === "GIRDER_SEGMENT");
      expect(deckProduct).toBeDefined();
      expect(deckProduct!.geometry.meshes && deckProduct!.geometry.meshes.length > 0).toBe(true);

      const imported = importIfc(exported.text, {
        model: makeBaseModel(),
        sourceId: "rt",
        label: "rt",
        referenceId: "ref-rt",
        sourceKey: "rt",
        disciplines: ["structural", "civil"],
      });
      // All 3 authored elements round-trip: bridge.alignment, bridge.deck_segment, and bridge.tendon.
      expect(imported.report.converted).toBeGreaterThanOrEqual(3);

      const importedAlignment = imported.records
        .map((el) => decodeBridgeAlignment(el))
        .find((el) => el !== null);
      expect(importedAlignment).toBeDefined();
      expect(importedAlignment!.kind).toBe(BRIDGE_KIND.alignment);
      expect(importedAlignment!.alignmentSpec.horizontal).toHaveLength(1);
      expect(importedAlignment!.alignmentSpec.horizontal[0]!.kind).toBe("clothoid");
      expect(importedAlignment!.alignmentSpec.horizontal[0]!.lengthMm).toBeCloseTo(40_000, 3);
      expect(importedAlignment!.alignmentSpec.vertical).toHaveLength(1);
      expect(importedAlignment!.alignmentSpec.vertical![0]!.kind).toBe("parabolic_arc");
      expect(importedAlignment!.alignmentSpec.cant).toHaveLength(1);
      expect(importedAlignment!.alignmentSpec.cant![0]!.kind).toBe("bloss_curve");

      // Evaluated 3D endpoint + cant roll match the original parametric alignment to sub-millimetre precision.
      const origAlignment = decodeBridgeAlignment(model.elements[asElementId("zz-align")])!;
      const origEnd = evaluateAlignmentFrame(origAlignment.alignmentSpec, 40_000, { cantMode: "follow" });
      const rtEnd = evaluateAlignmentFrame(importedAlignment!.alignmentSpec, 40_000, { cantMode: "follow" });
      expect(rtEnd.origin.x).toBeCloseTo(origEnd.origin.x, 2);
      expect(rtEnd.origin.y).toBeCloseTo(origEnd.origin.y, 2);
      expect(rtEnd.origin.z).toBeCloseTo(origEnd.origin.z, 2);
      expect(rtEnd.cantRad).toBeCloseTo(origEnd.cantRad, 5);
    });
  });

  it("imports IFC 4.3 RC4 10-arg cant segments, skips zero-length terminal markers, and normalizes chainage-shifted StartDistAlong", () => {
    withPackSet(packSet, () => {
      const ifc = [
        "ISO-10303-21;",
        "HEADER;",
        "FILE_DESCRIPTION(('ViewDefinition [Alignment-basedView]'),'2;1');",
        "FILE_NAME('rc4-align.ifc','2026-12-11T10:00:00',(''),(''),'','','');",
        "FILE_SCHEMA(('IFC4X3_ADD2'));",
        "ENDSEC;",
        "DATA;",
        "#1=IFCPROJECT('0000000000000000000001',$,'RC4 Align',$,$,$,$,$,#2);",
        "#2=IFCUNITASSIGNMENT((#3,#4));",
        "#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);",
        "#4=IFCSIUNIT(*,.PLANEANGLEUNIT.,$,.RADIAN.);",
        "#10=IFCSITE('0000000000000000000010',$,'Site',$,$,#11,$,$,.ELEMENT.,$,$,$,$,$);",
        "#11=IFCLOCALPLACEMENT($,#12);",
        "#12=IFCAXIS2PLACEMENT3D(#13,$,$);",
        "#13=IFCCARTESIANPOINT((0.,0.,0.));",
        "#20=IFCALIGNMENT('0000000000000000000020',$,'VOIE DA',$,$,#11,$,$);",
        "#21=IFCALIGNMENTHORIZONTAL('0000000000000000000021',$,'H',$,$,$,$);",
        "#22=IFCALIGNMENTVERTICAL('0000000000000000000022',$,'V',$,$,$,$);",
        "#23=IFCALIGNMENTCANT('0000000000000000000023',$,'C',$,$,$,$,1.5);",
        "#24=IFCRELNESTS('0000000000000000000024',$,$,$,#20,(#21,#22,#23));",
        "#30=IFCCARTESIANPOINT((100.,200.));",
        "#31=IFCALIGNMENTHORIZONTALSEGMENT($,$,#30,0.,0.,0.,200.,$,.LINE.);",
        "#32=IFCALIGNMENTSEGMENT('0000000000000000000032',$,'H1',$,$,$,$,#31);",
        "#33=IFCCARTESIANPOINT((300.,200.));",
        "#34=IFCALIGNMENTHORIZONTALSEGMENT($,$,#33,0.,0.,0.,0.,$,.LINE.);",
        "#35=IFCALIGNMENTSEGMENT('0000000000000000000035',$,'H-END',$,$,$,$,#34);",
        "#36=IFCRELNESTS('0000000000000000000036',$,$,$,#21,(#32,#35));",
        "#40=IFCALIGNMENTVERTICALSEGMENT($,$,2325.,200.,44.,0.01,0.01,$,.CONSTANTGRADIENT.);",
        "#41=IFCALIGNMENTSEGMENT('0000000000000000000041',$,'V1',$,$,$,$,#40);",
        "#42=IFCRELNESTS('0000000000000000000042',$,$,$,#22,(#41));",
        "#50=IFCALIGNMENTCANTSEGMENT($,$,2325.,200.,0.,0.09,0.,0.,$,.LINEARTRANSITION.);",
        "#51=IFCALIGNMENTSEGMENT('0000000000000000000051',$,'C1',$,$,$,$,#50);",
        "#52=IFCRELNESTS('0000000000000000000052',$,$,$,#23,(#51));",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n");

      const imported = importIfc(ifc, {
        model: makeBaseModel(),
        sourceId: "rc4",
        label: "rc4",
        referenceId: "ref-rc4",
        sourceKey: "rc4",
        disciplines: ["civil"],
      });
      expect(imported.report.converted).toBe(1);
      expect(imported.report.stayLinked).toBe(0);

      const al = imported.records
        .map((el) => decodeBridgeAlignment(el))
        .find((el) => el !== null);
      expect(al).toBeDefined();
      expect(al!.alignmentSpec.horizontal).toHaveLength(1);
      expect(alignment3dLengthMm(al!.alignmentSpec)).toBeCloseTo(200_000, 2);
      expect(al!.alignmentSpec.startStationMm).toBeCloseTo(2_325_000, 2);
      expect(al!.alignmentSpec.railHeadDistanceMm).toBeCloseTo(1500, 2);
      expect(al!.alignmentSpec.cant![0]!.kind).toBe("linear_transition");

      const mid = evaluateAlignmentFrame(al!.alignmentSpec, 100_000, { cantMode: "follow" });
      expect(mid.origin.x).toBeCloseTo(200_000, 1);
      expect(mid.origin.y).toBeCloseTo(200_000, 1);
      expect(mid.origin.z).toBeCloseTo(45_000, 1);
      expect(mid.stationMm).toBeCloseTo(2_425_000, 1);
      expect(mid.cantRad).toBeCloseTo(Math.asin(45 / 1500), 4);
    });
  });
});
