/**
 * @jest-environment node
 *
 * Phase 5 (Layer 6): Real end-to-end MutinyBIM MCP + LocalScriptRunner test
 * for Reinforced Concrete & 3D Rebar:
 * - Connects a real MCP Client to `createBimToolServer` + `createLocalHost` +
 *   `startInMemoryModelServer`
 * - Turn 1: creates RC headwall via `bim_check_output` -> `bim_run_script` -> `bim_apply_output`
 * - Turn 2: applies greenline/redline revisions (C.J. -50mm, spigot Ø800 -> Ø1000,
 *   invert BM57, extend BM01) + exports GLB and IFC 4.3 to disk
 * - Verifies stale `base_revision` apply refusal after Turn 2 commits
 * - Verifies exported GLB binary magic header and IFC `IFCSWEPTDISKSOLID` + `IFCREINFORCINGBAR`
 */
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { installFirstPartyAddOns } from "@permitzip/bim-first-party";
import { buildBbsSchedule, buildStructureSummary } from "@permitzip/bim-pack-rc";
import { LOCAL_SCHEMAS, createBimToolServer } from "@permitzip/bim-mcp";
import { LOCAL_RUNS_WHERE, createLocalHost, startInMemoryModelServer, starterModel, type LocalModelServer } from "@permitzip/bim-mcp/local";

const REPO_ROOT = resolve(__dirname, "../../..");

const TURN1_CREATE_HEADWALL = `
import { defineScript, rc, units } from "@permitzip/bim-script";

export default defineScript({
  kind: "layout",
  reads: { levels: true, kinds: ["rc.concrete_structure", "rc.construction_joint", "rc.penetration", "rc.rebar_set"] },
  parameters: {},
  run(ctx) {
    const hostId = rc.concreteStructure(ctx, {
      id: "hw-1",
      level: "Level 1",
      name: "Headwall Outlet",
      concreteGrade: "C35/45",
      nominalCover: units.mm(55),
      regions: [
        { id: "apron", name: "Apron slab", role: "apron_slab", minX: 0, maxX: 3400, minY: 0, maxY: 2800, baseZ: 0, topZ: 350 },
        { id: "back_wall", name: "Back headwall", role: "back_wall", minX: 0, maxX: 450, minY: 0, maxY: 2800, baseZ: 350, topZ: 2750 },
        { id: "left_wing", name: "Left wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 0, maxY: 400, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
        { id: "right_wing", name: "Right wingwall", role: "wingwall", minX: 450, maxX: 3400, minY: 2400, maxY: 2800, baseZ: 350, topZ: 2750, topSlope: { axis: "x", startZ: 2750, endZ: 1250 } },
      ],
    });
    rc.constructionJoint(ctx, { id: "hw-cj", level: "Level 1", hostId, name: "Kicker C.J.", elevation: units.mm(550), baseSlabTopZ: units.mm(350) });
    rc.penetration(ctx, { id: "hw-spigot", level: "Level 1", hostId, regionId: "back_wall", name: "Outlet Spigot", shape: "circle", throughAxis: "x", centerU: 1400, centerZ: 1350, diameter: units.mm(800) });
    rc.rebarSet(ctx, {
      id: "bm01", level: "Level 1", hostId, barMark: "BM01", markRange: "a-j", shapeCode: "11", diameter: units.mm(16), layer: "T2", cover: units.mm(55),
      dims: { A: 700, B: 950 }, frame: { origin: { x: 600, y: 800, z: 250 }, uAxis: { x: 0, y: -1, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 1, y: 0, z: 0 } },
      count: 14, spacing: units.mm(125),
    });
    rc.rebarSet(ctx, {
      id: "bm57", level: "Level 1", hostId, barMark: "BM57", shapeCode: "11", diameter: units.mm(16), layer: "FF2", cover: units.mm(55),
      dims: { A: 260, B: 180 }, frame: { origin: { x: 95, y: 1120, z: 1840 }, uAxis: { x: 1, y: 0, z: 0 }, vAxis: { x: 0, y: 0, z: 1 }, distributionAxis: { x: 0, y: 1, z: 0 } },
      count: 6, spacing: units.mm(120),
    });
    ctx.label("Create baseline RC headwall");
  },
});
`;

const TURN2_GREENLINE_AND_EXPORT = `
import { defineScript, documents, rc, units } from "@permitzip/bim-script";

export default defineScript({
  kind: "layout",
  reads: { levels: true, kinds: ["rc.concrete_structure", "rc.construction_joint", "rc.penetration", "rc.rebar_set"] },
  parameters: {},
  run(ctx) {
    rc.moveConstructionJoint(ctx, "hw-cj", { deltaZ: units.mm(-50), note: "Move CJ 50mm down -> 150mm kicker" });
    rc.updatePenetration(ctx, "hw-spigot", { diameter: units.mm(1000), note: "NCR-3 update spigot dimensions" });
    rc.invertRebarLayout(ctx, "bm57", { inverted: true, originShift: { x: 0, y: 0, z: 320 }, note: "NCR-2 inverted detail" });
    rc.extendRebarSet(ctx, "bm01", { count: 21, dimsEnd: { A: 700, B: 900 }, note: "NCR-1 extended to 21 bars" });
    documents.exportModel(ctx, { format: "glb", scope: "model", fileName: "headwall.glb" });
    documents.exportModel(ctx, { format: "ifc", scope: "model", fileName: "headwall.ifc" });
    ctx.report("Summary", rc.structureSummary(ctx, "hw-1"));
    ctx.report("BBS", rc.bbsSchedule(ctx, { hostId: "hw-1" }));
    ctx.label("Apply greenline edits and export GLB + IFC");
  },
});
`;

type Body = Record<string, unknown>;

function bodyOf(result: unknown): Body {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  const text = content[0]?.text ?? "";
  return text.trimStart().startsWith("{") ? (JSON.parse(text) as Body) : { message: text };
}

describe("rc-mcp-end-to-end: real MCP server + LocalScriptRunner RC workflow", () => {
  let models: LocalModelServer;
  let exportsDir: string;

  beforeAll(async () => {
    installFirstPartyAddOns();
    models = startInMemoryModelServer();
    await models.seed(starterModel("rc-demo"));
    exportsDir = await mkdtemp(join(tmpdir(), "mutinybim-rc-mcp-"));
  });

  afterAll(async () => {
    await models.close();
    await rm(exportsDir, { recursive: true, force: true });
  });

  it("runs Turn 1 create -> Turn 2 greenline edits + GLB/IFC export -> stale apply conflict", async () => {
    const host = createLocalHost({ server: models, repoRoot: REPO_ROOT, approve: "auto", exportsDir });
    const server = createBimToolServer({ host, schemas: LOCAL_SCHEMAS, runsWhere: LOCAL_RUNS_WHERE });
    const client = new Client({ name: "rc-mcp-e2e", version: "1.0.0" }, { capabilities: { elicitation: {} } });
    client.setRequestHandler(ElicitRequestSchema, async () => ({ action: "accept", content: { approve: true } }));
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Body) => bodyOf(await client.callTool({ name, arguments: args }));

    try {
      // 1. Reference discovers rc.* kit and rc-headwall example.
      const ref = await call("bim_script_reference", { search: "rc.moveConstructionJoint" });
      expect(JSON.stringify(ref)).toContain("rc.moveConstructionJoint");

      // 2. Turn 1: check -> run -> apply baseline headwall.
      const reads = { levels: true, kinds: ["rc.concrete_structure", "rc.construction_joint", "rc.penetration", "rc.rebar_set"] };
      const check1 = await call("bim_check_output", { model_id: "rc-demo", script: { source: TURN1_CREATE_HEADWALL, reads } });
      expect(check1).toMatchObject({ status: "ok", findings: [] });

      const preview1 = await call("bim_run_script", { model_id: "rc-demo", script: { source: TURN1_CREATE_HEADWALL, reads } });
      expect(preview1).toMatchObject({ status: "previewed", kind: "edits" });
      const apply1Args = (preview1.apply_with as { args: Body }).args;
      const applied1 = await call("bim_apply_output", apply1Args);
      expect(applied1).toMatchObject({ status: "saved" });

      const head1 = (await models.head("rc-demo"))!;
      expect(head1).not.toBeNull();
      expect(buildStructureSummary(head1.elements, "hw-1")?.kickerHeightMm).toBe(200);
      expect(buildBbsSchedule(head1.elements, "hw-1").totalBarCount).toBe(20);

      // 3. Turn 2: greenline edits + GLB & IFC export.
      const preview2 = await call("bim_run_script", { model_id: "rc-demo", script: { source: TURN2_GREENLINE_AND_EXPORT, reads } });
      expect(preview2).toMatchObject({ status: "previewed", kind: "edits" });
      const apply2Args = (preview2.apply_with as { args: Body }).args;
      const applied2 = await call("bim_apply_output", apply2Args);
      expect(applied2).toMatchObject({ status: "saved" });

      // 4. Verify live persisted model state after Turn 2.
      const head2 = (await models.head("rc-demo"))!;
      expect(head2).not.toBeNull();
      expect(head2.revision).toBeGreaterThan(head1.revision);
      const summary2 = buildStructureSummary(head2.elements, "hw-1")!;
      expect(summary2.kickerHeightMm).toBe(150);
      const bbs2 = buildBbsSchedule(head2.elements, "hw-1");
      expect(bbs2.totalBarCount).toBe(27);
      expect(bbs2.rows.find((r) => r.barMark === "BM57")?.inverted).toBe(true);

      // 5. Verify exported GLB & IFC files on disk (including SHA-256 parity)!
      const exported = (applied2.exported_files as { file_path?: string; file_name?: string; target?: string; sha256?: string }[] | undefined) ?? [];
      expect(exported.length).toBeGreaterThanOrEqual(2);
      const glbEntry = exported.find((e) => e.file_name === "headwall.glb" || e.target === "glb");
      const ifcEntry = exported.find((e) => e.file_name === "headwall.ifc" || e.target === "ifc");
      expect(glbEntry?.file_path).toBeTruthy();
      expect(ifcEntry?.file_path).toBeTruthy();

      const glbBytes = await readFile(glbEntry!.file_path!);
      expect(glbBytes.subarray(0, 4).toString("ascii")).toBe("glTF");
      expect(glbBytes.length).toBeGreaterThan(4000);
      if (glbEntry?.sha256) expect(createHash("sha256").update(glbBytes).digest("hex")).toBe(glbEntry.sha256);

      const ifcBytes = await readFile(ifcEntry!.file_path!);
      if (ifcEntry?.sha256) expect(createHash("sha256").update(ifcBytes).digest("hex")).toBe(ifcEntry.sha256);
      const ifcText = ifcBytes.toString("utf8");
      expect(ifcText).toContain("IFCSWEPTDISKSOLID(");
      expect(ifcText).toContain("IFCREINFORCINGBAR(");

      // 6. Verify stale base_revision conflict refusal when re-applying Turn 1!
      const stale = await call("bim_apply_output", apply1Args);
      expect(stale.status).not.toBe("saved");
    } finally {
      await client.close();
    }
  }, 60_000);
});
