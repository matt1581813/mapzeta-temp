import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, cp } from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { crc32 } from "node:zlib";
import { canonicalizeNativeInterop } from "./canonicalizeNativeInterop.mjs";
import { packNativeInterop } from "./packNativeInterop.mjs";

const root = process.env.NATIVE_INTEROP_TEST_ROOT;
const references = process.env.NATIVE_INTEROP_REFERENCE_ROOT;
const meshoptModule = process.env.NATIVE_INTEROP_MESHOPT_MODULE;
assert(root && references && meshoptModule, "Provide explicit new evidence and saved real-export paths");
const firstSource = path.join(references, "2026-11-12-streaming-format-small/raw");
const secondSource = path.join(references, "2026-11-12-streaming-format-warmup-pair/raw");

/** Loads a saved actual manifest.
 * @param {string} directory Raw or encoded fixture directory.
 * @returns {Promise<{prototypeVersion:number,rootReferenceEncoding?:string,meshes:Array<Record<string,unknown>>,blocks:Array<Record<string,unknown>>}>} Actual manifest metadata and block directory.
 * @throws {Error} On an unreadable manifest.
 */
async function manifestAt(directory) {
  return JSON.parse(await readFile(path.join(directory, "manifest.json"), "utf8"));
}

test("two actual relocated exports produce identical canonical and meshopt packages", async () => {
  await mkdir(root, { recursive: true });
  const first = path.join(root, "first-raw");
  const second = path.join(root, "second-raw");
  assert.deepEqual(await canonicalizeNativeInterop({ sourceRawDirectory: firstSource, rawDirectory: first }), { blocks: 19, rootReferences: 4, prototypeVersion: 2 });
  assert.deepEqual(await canonicalizeNativeInterop({ sourceRawDirectory: secondSource, rawDirectory: second }), { blocks: 19, rootReferences: 4, prototypeVersion: 2 });
  const a = await manifestAt(first);
  const b = await manifestAt(second);
  assert.deepEqual(a, b);
  const canonicalHierarchy = await readFile(path.join(second, "mesh2.HierarchyNodes.bin"));
  const untouched = await readFile(path.join(secondSource, "mesh2.HierarchyNodes.bin"));
  // These four locations were independently mapped to this exact UE root
  // fixup chunk in the preceding native investigation.
  for (const offset of [140, 156, 172, 3068]) {
    assert.equal(canonicalHierarchy.readUInt32LE(offset), 0xffffffff);
    untouched.writeUInt32LE(0xffffffff, offset);
  }
  assert.deepEqual(canonicalHierarchy, untouched);
  const table = await readFile(path.join(second, "mesh2.hierarchyRootReferences.bin"));
  const fields = [];
  for (let offset = 0; offset < table.length; offset += 4) fields.push(table.readUInt32LE(offset));
  assert.deepEqual(fields, [0, 0, 0, 6, 0, 1, 0, 2, 0, 2, 0, 0, 12, 3, 0, 12]);
  for (const block of b.blocks) {
    const left = await readFile(path.join(first, block.file));
    const right = await readFile(path.join(second, block.file));
    assert.deepEqual(left, right);
    assert.equal(createHash("sha256").update(right).digest("hex"), block.sha256);
    if (block.id !== "mesh2.HierarchyNodes" && block.id !== "mesh2.hierarchyRootReferences") {
      assert.deepEqual(right, await readFile(path.join(secondSource, block.file)));
    }
  }
  const firstEncoded = path.join(root, "first-encoded");
  const secondEncoded = path.join(root, "second-encoded");
  const packed = await packNativeInterop({ rawDirectory: first, encodedDirectory: firstEncoded, meshoptModule });
  assert.deepEqual(await packNativeInterop({ rawDirectory: second, encodedDirectory: secondEncoded, meshoptModule }), packed);
  const encoded = await manifestAt(secondEncoded);
  assert.deepEqual(await readFile(path.join(firstEncoded, "manifest.json")), await readFile(path.join(secondEncoded, "manifest.json")));
  for (const block of encoded.blocks) {
    assert.deepEqual(await readFile(path.join(firstEncoded, block.file)), await readFile(path.join(secondEncoded, block.file)));
  }
  await assert.rejects(canonicalizeNativeInterop({ sourceRawDirectory: firstSource, rawDirectory: first }), { code: "EEXIST" });
  await writeFile(path.join(root, "canonicalization-results.json"), JSON.stringify({ identicalCanonicalPackages: true, identicalEncodedPackages: true, rootReferences: 4, blocks: 19, untouchedGeometryBlocksExact: true, canonicalManifestSha256: createHash("sha256").update(await readFile(path.join(second, "manifest.json"))).digest("hex"), pack: packed }, null, 2) + "\n", { flag: "wx" });
});

/** Copies the real export for corruption tests without changing original bytes.
 * @param {string} name Unique failure fixture name.
 * @returns {Promise<{source:string,output:string}>} Owned source clone and fresh conversion target.
 * @throws {Error} On preexisting fixture paths or copy failure.
 */
async function failureFixture(name) {
  const source = path.join(root, name, "source");
  await mkdir(path.dirname(source), { recursive: true });
  await cp(firstSource, source, { recursive: true, errorOnExist: true, force: false });
  return { source, output: path.join(root, name, "output") };
}

test("corrupt real hierarchy CRC is rejected before manifest publication", async () => {
  const fixture = await failureFixture("bad-crc");
  const file = path.join(fixture.source, "mesh2.HierarchyNodes.bin");
  const bytes = await readFile(file);
  bytes[0] ^= 1;
  await writeFile(file, bytes);
  await assert.rejects(canonicalizeNativeInterop({ sourceRawDirectory: fixture.source, rawDirectory: fixture.output }), assert.AssertionError);
  await assert.rejects(readFile(path.join(fixture.output, "manifest.json")), { code: "ENOENT" });
});

test("out-of-range real fixup location is rejected even with a matching CRC", async () => {
  const fixture = await failureFixture("bad-location");
  const manifest = await manifestAt(fixture.source);
  const rootBlock = manifest.blocks.find(block => block.id === "mesh2.root");
  const bytes = await readFile(path.join(fixture.source, rootBlock.file));
  const states = await readFile(path.join(fixture.source, "mesh2.PageStreamingStates.bin"));
  const base = states.readUInt32LE(0);
  const locationBase = base + 24 + bytes.readUInt16LE(base + 2) * 16 + bytes.readUInt16LE(base + 4) * 12 + bytes.readUInt32LE(base + 12) * 10;
  bytes.writeUInt32LE(0xfffffffc, locationBase);
  rootBlock.crc32 = crc32(bytes);
  await writeFile(path.join(fixture.source, rootBlock.file), bytes);
  await writeFile(path.join(fixture.source, "manifest.json"), JSON.stringify(manifest));
  await assert.rejects(canonicalizeNativeInterop({ sourceRawDirectory: fixture.source, rawDirectory: fixture.output }), assert.AssertionError);
  await assert.rejects(readFile(path.join(fixture.output, "manifest.json")), { code: "ENOENT" });
});
