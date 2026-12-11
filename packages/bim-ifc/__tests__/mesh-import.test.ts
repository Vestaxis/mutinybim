import { MESH_GEOMETRY } from "@permitzip/bim-kernel";
import { readIfcSource } from "../src";

const HEADER = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [ReferenceView]'),'2;1');
FILE_NAME('mesh-test.ifc','2026-12-11T09:00:00',(''),(''),'','','');
FILE_SCHEMA(('IFC4X3_ADD2'));
ENDSEC;
DATA;
#1=IFCPROJECT('0000000000000000000001',$,'P',$,$,$,$,(#2),#3);
#2=IFCGEOMETRICREPRESENTATIONCONTEXT($,'Model',3,1.E-5,#4,$);
#3=IFCUNITASSIGNMENT((#5));
#4=IFCAXIS2PLACEMENT3D(#6,$,$);
#5=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#6=IFCCARTESIANPOINT((0.,0.,0.));
#7=IFCSITE('0000000000000000000002',$,'Site',$,$,#8,$,$,.ELEMENT.,$,$,$,$,$);
#8=IFCLOCALPLACEMENT($,#4);
#9=IFCRELAGGREGATES('0000000000000000000003',$,$,$,#1,(#7));
`;

describe("IFC mesh & BRep import preservation", () => {
  it("reads IfcTriangulatedFaceSet and IfcTriangulatedIrregularNetwork with exact world-mm vertices and indices", () => {
    const step = `${HEADER}
#10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(2.,0.,0.),(2.,3.,0.),(0.,3.,1.)));
#11=IFCTRIANGULATEDFACESET(#10,$,.T.,((1,2,3),(1,3,4)),$);
#12=IFCSHAPEREPRESENTATION(#2,'Body','Tessellation',(#11));
#13=IFCPRODUCTDEFINITIONSHAPE($,$,(#12));
#14=IFCBEARING('0000000000000000000010',$,'B-1',$,$,#8,#13,$,.POT.);
#15=IFCTRIANGULATEDIRREGULARNETWORK(#10,$,.F.,((1,2,3),(1,3,4)),$,(0,0));
#16=IFCSHAPEREPRESENTATION(#2,'Body','Tessellation',(#15));
#17=IFCPRODUCTDEFINITIONSHAPE($,$,(#16));
#18=IFCGEOTECHNICALSTRATUM('0000000000000000000011',$,'Chalk',$,$,#8,#17,$,.SOLID.);
#19=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000020',$,$,$,(#14,#18),#7);
ENDSEC;
END-ISO-10303-21;`;

    const src = readIfcSource(step, { sourceId: "m1", label: "m1", disciplines: ["structural"] });
    const bearing = src.products.find((p) => p.entity === "IfcBearing");
    const stratum = src.products.find((p) => p.entity === "IfcGeotechnicalStratum");

    expect(bearing?.geometry.unread).toBe(MESH_GEOMETRY);
    expect(bearing?.geometry.meshes).toHaveLength(1);
    expect(bearing?.geometry.meshes?.[0]?.closed).toBe(true);
    expect(Array.from(bearing?.geometry.meshes?.[0]?.indices ?? [])).toEqual([0, 1, 2, 0, 2, 3]);
    expect(Array.from(bearing?.geometry.meshes?.[0]?.positionsMm ?? [])).toEqual([0, 0, 0, 2000, 0, 0, 2000, 3000, 0, 0, 3000, 1000]);

    expect(stratum?.geometry.unread).toBe(MESH_GEOMETRY);
    expect(stratum?.geometry.meshes).toHaveLength(1);
    expect(stratum?.geometry.meshes?.[0]?.closed).toBe(false);
    expect(Array.from(stratum?.geometry.meshes?.[0]?.indices ?? [])).toEqual([0, 1, 2, 0, 2, 3]);
  });

  it("reads IfcPolygonalFaceSet and triangulates quads and concave polygons", () => {
    const step = `${HEADER}
#10=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(4.,0.,0.),(4.,4.,0.),(2.,1.,0.),(0.,4.,0.)));
#11=IFCINDEXEDPOLYGONALFACE((1,2,3,4,5));
#12=IFCPOLYGONALFACESET(#10,.T.,(#11),$);
#13=IFCSHAPEREPRESENTATION(#2,'Body','Tessellation',(#12));
#14=IFCPRODUCTDEFINITIONSHAPE($,$,(#13));
#15=IFCCOLUMN('0000000000000000000012',$,'Pier-1',$,$,#8,#14,$,.PIERSTEM.);
#16=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000021',$,$,$,(#15),#7);
ENDSEC;
END-ISO-10303-21;`;

    const src = readIfcSource(step, { sourceId: "m2", label: "m2", disciplines: ["structural"] });
    const pier = src.products.find((p) => p.entity === "IfcColumn");
    expect(pier?.geometry.meshes).toHaveLength(1);
    expect(pier?.geometry.meshes?.[0]?.positionsMm).toHaveLength(15);
    // 5-gon triangulates into 3 triangles = 9 indices
    expect(pier?.geometry.meshes?.[0]?.indices).toHaveLength(9);
  });

  it("reads IfcFacetedBrep with vertex deduplication and quad triangulation", () => {
    const step = `${HEADER}
#20=IFCCARTESIANPOINT((0.,0.,0.));
#21=IFCCARTESIANPOINT((1.,0.,0.));
#22=IFCCARTESIANPOINT((1.,1.,0.));
#23=IFCCARTESIANPOINT((0.,1.,0.));
#24=IFCPOLYLOOP((#20,#21,#22,#23));
#25=IFCFACEOUTERBOUND(#24,.T.);
#26=IFCFACE((#25));
#27=IFCCLOSEDSHELL((#26));
#28=IFCFACETEDBREP(#27);
#29=IFCSHAPEREPRESENTATION(#2,'Body','Brep',(#28));
#30=IFCPRODUCTDEFINITIONSHAPE($,$,(#29));
#31=IFCPILE('0000000000000000000013',$,'Pile-1',$,$,#8,#30,$,.BORED.,.CAST_IN_PLACE.);
#32=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000022',$,$,$,(#31),#7);
ENDSEC;
END-ISO-10303-21;`;

    const src = readIfcSource(step, { sourceId: "m3", label: "m3", disciplines: ["structural"] });
    const pile = src.products.find((p) => p.entity === "IfcPile");
    expect(pile?.geometry.meshes).toHaveLength(1);
    expect(pile?.geometry.meshes?.[0]?.closed).toBe(true);
    expect(pile?.geometry.meshes?.[0]?.positionsMm).toHaveLength(12);
    expect(Array.from(pile?.geometry.meshes?.[0]?.indices ?? [])).toEqual([0, 1, 2, 0, 2, 3]);
  });

  it("reads IfcShellBasedSurfaceModel open face shells into triangulated meshes", () => {
    const step = `${HEADER}
#40=IFCCARTESIANPOINT((0.,0.,0.));
#41=IFCCARTESIANPOINT((2.,0.,0.));
#42=IFCCARTESIANPOINT((2.,2.,0.));
#43=IFCCARTESIANPOINT((0.,2.,0.));
#44=IFCPOLYLOOP((#40,#41,#42,#43));
#45=IFCFACEOUTERBOUND(#44,.T.);
#46=IFCFACE((#45));
#47=IFCOPENSHELL((#46));
#48=IFCSHELLBASEDSURFACEMODEL((#47));
#49=IFCSHAPEREPRESENTATION(#2,'Body','SurfaceModel',(#48));
#50=IFCPRODUCTDEFINITIONSHAPE($,$,(#49));
#51=IFCSIGNAL('0000000000000000000014',$,'Signal-1',$,$,#8,#50,$,.VISUAL.);
#52=IFCRELCONTAINEDINSPATIALSTRUCTURE('0000000000000000000023',$,$,$,(#51),#7);
ENDSEC;
END-ISO-10303-21;`;

    const src = readIfcSource(step, { sourceId: "m4", label: "m4", disciplines: ["electrical"] });
    const sig = src.products.find((p) => p.entity === "IfcSignal");
    expect(sig?.geometry.meshes).toHaveLength(1);
    expect(sig?.geometry.meshes?.[0]?.positionsMm).toHaveLength(12);
    expect(Array.from(sig?.geometry.meshes?.[0]?.indices ?? [])).toEqual([0, 1, 2, 0, 2, 3]);
  });
});
