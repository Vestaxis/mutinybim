/** @jest-environment node */
import { readStep } from "../src/read";
import { IDENTITY } from "../src/import/frame";
import { readTriangulatedFaceSet, readPolygonalFaceSet, readShellBasedSurfaceModel, readFacetedBrep } from "../src/import/mesh-geometry";

const step = (data: string) => readStep("ISO-10303-21;HEADER;FILE_SCHEMA(('IFC4X3_ADD2'));ENDSEC;DATA;" + data + "ENDSEC;END-ISO-10303-21;");
const vertices = "#1=IFCCARTESIANPOINTLIST3D(((0.,0.,0.),(IFCLENGTHMEASURE(1.),0.,0.),(0.,2.,0.),(2.,0.,0.)));";
const triangles = vertices + "#2=IFCTRIANGULATEDFACESET(#1,$,.T.,((1,2,3)),$);";
const polygon = vertices + "#2=IFCPOLYGONALFACESET(#1,.F.,(#3),$);#3=IFCINDEXEDPOLYGONALFACE((1,2,3));";
function reject(reader: typeof readFacetedBrep, data: string) {
  const file = step(data);
  const corners: {x:number;y:number;z:number}[] = [];
  for (let i = 0; i < 2; i++) expect(reader(file, file.entities.get(2)!, 1, IDENTITY, corners)).toBeNull();
  expect(corners).toHaveLength(0);
}
test("a cached mesh uses its requested length scale and never publishes infinite placement bounds", () => {
  const file = step(triangles);
  const entity = file.entities.get(2)!;
  for (const scale of [1,1000,1]) {
    const mesh = readTriangulatedFaceSet(file, entity, scale, IDENTITY, []);
    expect(mesh?.positionsMm[7]).toBe(2 * scale);
  }
  const corners: { x:number; y:number; z:number }[] = [];
  const frame = { ...IDENTITY, y: { x: 0, y: Number.MAX_VALUE, z: 0 } };
  expect(readTriangulatedFaceSet(file, entity, 1, frame, corners)).toBeNull();
  expect(corners).toHaveLength(0);
});
test("reject empty meshes and individual degenerate faces even alongside sound triangles", () => {
  for (const [from,to] of [
    ["#1,$", "$,$"], ["3D","2D"], ["(0.,2.,0.)", "(0.,2.)"], ["((1,2,3))","()"], ["((1,2,3))","$"],
    ["(1,2,3)", "(1,2,3),(1,2,4)"], ["(1,2,3)", "(1,2,3),(3,2,2)"], [",$);",",7);"], [",$);",",(1,2,2));"],
    ["(0.,2.,0.)", "(0.,1.E200,0.)"],
  ] as const) {
    const data = triangles.replace(from,to);
    reject(readTriangulatedFaceSet, to.includes("E200") ? data.replace("1.),0.", "1.E200),0.") : data);
  }
  for (const [from,to] of [
    ["#1,.F.", "#99,.F."], ["(#3)", "$"], ["(#3)", "()"], ["(1,2,3)", "$"], ["(1,2,3)", "(1,2,2)"],
    ["FACE((1,2,3))", "FACEWITHVOIDS((1,2,3),((1,2,3)))"],
  ] as const) reject(readPolygonalFaceSet, polygon.replace(from,to));
});
test("broken shell topology never leaks vertices through either cached surface reader", () => {
  const base = `#1=IFCCLOSEDSHELL((#3));#3=IFCFACE((#4));#4=IFCFACEOUTERBOUND(#5,.T.);#5=IFCPOLYLOOP((#6,#7,#8));
    #6=IFCCARTESIANPOINT((0.,0.,0.));#7=IFCCARTESIANPOINT((1.,0.,0.));#8=IFCCARTESIANPOINT((0.,1.,0.));`;
  for (const [reader,item] of [[readFacetedBrep,"IFCFACETEDBREP(#1)"],[readShellBasedSurfaceModel,"IFCSHELLBASEDSURFACEMODEL((#1))"]] as const) {
    const body = base + "#2=" + item + ";";
    for (const [a,b] of [
      ["#1)", "#99)"], ["(#3)", "$"], ["(#4)", "$"], ["(#4)", "(#99)"], ["#5,.T.", "#99,.T."],
      ["#6,#7,#8", "#6,$,#8"], ["#6,#7,#8", "#6,#7,#7"],
    ] as const) reject(reader, body.replace(a,b));
  }
  reject(readShellBasedSurfaceModel, "#2=IFCSHELLBASEDSURFACEMODEL($);");
});
test("vertical shell projections preserve bound orientation on both dominant planes", () => {
  for (const axis of [0,1]) {
    const points = [[0,0],[4,0],[4,4],[2,5],[0,4]].map(([u,v], i) =>
      "#" + (i + 6) + "=IFCCARTESIANPOINT((" + (axis ? [u,0,v] : [0,u,v]).join(",") + "));").join("");
    const file = step(points + "#1=IFCOPENSHELL((#3));#2=IFCSHELLBASEDSURFACEMODEL((#1));#3=IFCFACE((#4));#4=IFCFACEOUTERBOUND(#5,.F.);#5=IFCPOLYLOOP((#6,#7,#8,#9,#10));");
    const mesh = readShellBasedSurfaceModel(file,file.entities.get(2)!,1,IDENTITY,[])!;
    expect(mesh.indices).toHaveLength(9);
    expect(mesh.closed).toBe(false);
  }
});
test("an unknown closure flag stays unknown and a missing void list cannot become a solid", () => {
  const file = step(triangles.replace(".T.","$"));
  const body = readTriangulatedFaceSet(file, file.entities.get(2)!, 1, IDENTITY, []);
  expect(body).toBeTruthy();
  expect(body?.closed).toBeUndefined();
  reject(readPolygonalFaceSet, polygon.replace("FACE((1,2,3))","FACEWITHVOIDS((1,2,3),())"));
});
test("long-form logical flags do not make an open face set closed", () => {
  const file = step(triangles.replace(".T.",".FALSE."));
  expect(readTriangulatedFaceSet(file, file.entities.get(2)!, 1, IDENTITY, [])?.closed).toBe(false);
});
