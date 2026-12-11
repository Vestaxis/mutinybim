import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MANIFEST_PATH = path.join(HERE, "datasets.json");
const CACHE_DIR = path.resolve(HERE, "../../.fixtures-cache/rail-datasets");

mkdirSync(CACHE_DIR, { recursive: true });
const manifest = JSON.parse(readFileSync(MANIFEST_PATH, "utf8"));

for (const ds of manifest) {
  const dest = path.join(CACHE_DIR, ds.file);
  if (!existsSync(dest)) {
    process.stdout.write(`Fetching ${ds.id}... `);
    const res = await fetch(ds.url, { redirect: "follow" });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${ds.url}`);
    const buf = Buffer.from(await res.arrayBuffer());
    const head = buf.subarray(0, 64).toString("utf8");
    if (head.includes("<!DOCTYPE") || head.includes("<html") || head.startsWith("version https://git-lfs")) {
      throw new Error(`Invalid payload (HTML/LFS stub) for ${ds.id}`);
    }
    writeFileSync(dest, buf);
    const sha = createHash("sha256").update(buf).digest("hex");
    ds.bytes = buf.byteLength;
    ds.sha256 = sha;
    console.log(`${(buf.byteLength / 1024).toFixed(1)} KB (sha256:${sha.slice(0, 12)})`);
  } else {
    const buf = readFileSync(dest);
    ds.bytes = buf.byteLength;
    ds.sha256 = createHash("sha256").update(buf).digest("hex");
  }

  if (ds.extractedIfc) {
    const outIfc = path.join(CACHE_DIR, ds.extractedIfc);
    if (!existsSync(outIfc)) {
      const listing = execFileSync("unzip", ["-Z1", dest], { encoding: "utf8" })
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /\.ifc$/i.test(l) && !l.startsWith("__MACOSX/"));
      if (listing.length === 0) throw new Error(`No .ifc inside ${ds.file}`);
      const extracted = execFileSync("unzip", ["-p", dest, listing[0]], { maxBuffer: 256 * 1024 * 1024 });
      writeFileSync(outIfc, extracted);
      console.log(`  Extracted ${listing[0]} -> ${ds.extractedIfc} (${(extracted.byteLength / 1024).toFixed(1)} KB)`);
    }
  }
}

writeFileSync(MANIFEST_PATH, `${JSON.stringify(manifest, null, 2)}\n`);
console.log("All railway IFC 4.3 datasets cached and SHA-256 pinned.");
