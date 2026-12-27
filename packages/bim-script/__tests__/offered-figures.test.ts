/** @jest-environment node */
// SPDX-License-Identifier: Apache-2.0
/** People offered by name: a list is data, and a file is read only for somebody a script names. */
import { figureListSchema, readFigureList } from "@permitzip/bim-library";
import { meshFileDigestsIn } from "@permitzip/bim-kernel";
import { OfferedFigures, type OfferedFile } from "../src/offered-figures";
import { listOf, offered, smallFigure } from "./support/small-figure";

const [reed, sedge] = [smallFigure(1700), smallFigure(1500)];
const read: string[] = [];
const files = (...kept: { info: { digest: string }; bytes: Uint8Array }[]) => ({ get: async (digest: string) => { read.push(digest); return kept.find((f) => f.info.digest === digest)?.bytes ?? null; } });
beforeEach(() => { read.length = 0; });

it("makes a part type for those a script names, reads only their files, and each once", async () => {
  const figures = new OfferedFigures([listOf(offered("firm.reed", reed), offered("firm.sedge", sedge))], files(reed, sedge));
  for (let i = 0; i < 2; i++) {
    const answer = await figures.partTypes(["firm.reed", "other.*"]);
    const definition = "partTypes" in answer ? answer.partTypes["firm.reed"] : undefined;
    expect(definition && meshFileDigestsIn(definition)).toEqual([reed.info.digest]);
    expect(definition).toMatchObject({ familyName: "Someone called firm.reed" });
  }
  expect(read).toEqual([reed.info.digest]);
  // One the model holds isn't read again.
  expect(await figures.partTypes(["firm.*"], () => true)).toEqual({ partTypes: {} });
  expect(read).toHaveLength(1);
});

it("says when somebody named can't be had, and leaves out one a pattern only matches", async () => {
  const log = jest.spyOn(console, "error").mockImplementation(() => undefined);
  const figures = new OfferedFigures([listOf(offered("firm.reed", reed), offered("firm.sedge", sedge), offered("firm.wrong", smallFigure(1600)))], { get: async (digest) => (digest === reed.info.digest ? null : sedge.bytes) });
  expect(await figures.partTypes(["firm.reed"])).toEqual({ refused: expect.stringMatching(/firm\.reed.*doesn't have the file yet/) });
  expect(await figures.partTypes(["firm.wrong"])).toEqual({ refused: expect.stringMatching(/firm\.wrong.*isn't the file the list names/) });
  const some = await figures.partTypes(["firm.*"]);
  expect("partTypes" in some && Object.keys(some.partTypes)).toEqual(["firm.sedge"]);
  expect(log).toHaveBeenCalled();
  log.mockRestore();
});

it("takes the later of two lists for one id, and hands a model server only files it offers", async () => {
  const figures = new OfferedFigures([listOf(offered("people.guide", reed)), listOf(offered("people.guide", sedge))], files(reed, sedge));
  expect(figures.list.map((f) => f.digest)).toEqual([sedge.info.digest]);
  const kept: string[] = [];
  const keep = async (files: readonly OfferedFile[]) => { for (const f of files) { kept.push(f.digest); expect((await f.read()).length).toBe(f.size); } return null; };
  expect(await figures.bring([reed.info.digest, sedge.info.digest], keep)).toEqual(new Map([[sedge.info.digest, sedge.info]]));
  expect(kept).toEqual([sedge.info.digest]);
  expect(await figures.bring([sedge.info.digest], async () => "There is no room.")).toEqual({ refused: "There is no room." });
});

it("reads a list somebody wrote, and says what is wrong with one", () => {
  const list = listOf(offered("firm.reed", reed));
  expect(readFigureList(JSON.stringify(list), "our list")).toEqual(list);
  expect(() => readFigureList("{", "our list")).toThrow(/our list isn't JSON/);
  expect(() => readFigureList(JSON.stringify(listOf({ ...offered("firm.reed", reed), digest: "md5:0" })), "our list")).toThrow(/our list can't be read.*sha384/s);
  expect(figureListSchema.safeParse(listOf(offered("a.b", reed), offered("a.b", sedge))).success).toBe(false);
});

it("refuses the whole batch if a previewed figure disappears or changes before save", async () => {
  for (const replacement of [null, sedge.bytes]) {
    let source: Uint8Array | null = reed.bytes;
    const figures = new OfferedFigures([listOf(offered("firm.reed", reed), offered("firm.sedge", sedge))], {
      get: async (digest) => digest === sedge.info.digest ? sedge.bytes : source,
    });
    expect(await figures.partTypes(["firm.reed"])).toHaveProperty(["partTypes", "firm.reed"]);
    source = replacement;
    let saves = 0;
    const result = await figures.bring([sedge.info.digest, reed.info.digest], async () => { saves++; return null; });
    expect(result).toEqual({ refused: expect.stringContaining("firm.reed") });
    expect(saves).toBe(0);
  }
});
