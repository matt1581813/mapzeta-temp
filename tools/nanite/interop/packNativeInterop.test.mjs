import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { crc32 } from "node:zlib";
import { packNativeInterop } from "./packNativeInterop.mjs";

const root = process.env.NATIVE_INTEROP_TEST_ROOT;
const meshoptModule = process.env.NATIVE_INTEROP_MESHOPT_MODULE;
assert(root && meshoptModule, "Use the explicit diagnostic paths; never discard test evidence");

/** Builds one bounded actual-codec fixture.
 * @param {string} name Unique evidence directory name.
 * @param {boolean} corrupt Whether the manifest deliberately carries an invalid CRC.
 * @returns {Promise<{rawDirectory:string,encodedDirectory:string,meshoptModule:string}>} Fixture passed to the real packer.
 * @throws {Error} If a fixture path exists or writing fails.
 */
async function _fixture(name, corrupt = false) {
  const base = path.join(root, name);
  const rawDirectory = path.join(base, "raw");
  await mkdir(rawDirectory, { recursive: true });
  const inputs = [
    { id: "unaligned", mode: "vertex", stride: 4, bytes: Uint8Array.from([0, 17, 29, 255, 3, 6, 9]) },
    { id: "positions", mode: "vertex", stride: 12, bytes: new Uint8Array(Float32Array.from([0, 1, 2, -1, 7, 0, 3, 0, 9]).buffer) },
    { id: "indices", mode: "indexSequence", stride: 4, bytes: new Uint8Array(Uint32Array.from([0, 2, 1, 1, 2, 0]).buffer) },
  ];
  const blocks = [];
  for (const input of inputs) {
    const file = `${input.id}.bin`;
    await writeFile(path.join(rawDirectory, file), input.bytes, { flag: "wx" });
    blocks.push({ id: input.id, mode: input.mode, stride: input.stride, file, byteLength: input.bytes.byteLength, crc32: corrupt ? 0 : crc32(input.bytes) });
  }
  await writeFile(path.join(rawDirectory, "manifest.json"), JSON.stringify({ prototypeVersion: 1, meshes: [], blocks }), { flag: "wx" });
  return { rawDirectory, encodedDirectory: path.join(base, "encoded"), meshoptModule };
}

test("real meshopt restores padded native bytes, 12-byte positions and exact index order", async () => {
  const config = await _fixture("roundtrip");
  const result = await packNativeInterop(config);
  assert.equal(result.blocks, 3);
  const manifest = JSON.parse(await readFile(path.join(config.encodedDirectory, "manifest.json"), "utf8"));
  const { MeshoptDecoder } = await import(pathToFileURL(meshoptModule).href);
  await MeshoptDecoder.ready;
  for (const block of manifest.blocks) {
    const encoded = await readFile(path.join(config.encodedDirectory, block.file));
    const decoded = new Uint8Array(block.paddedByteLength);
    if (block.mode === "vertex") {
      MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / block.stride, block.stride, encoded);
    } else {
      MeshoptDecoder.decodeIndexSequence(decoded, decoded.length / block.stride, block.stride, encoded);
    }
    const original = await readFile(path.join(config.rawDirectory, `${block.id}.bin`));
    assert.deepEqual(Buffer.from(decoded.subarray(0, block.byteLength)), original);
    assert(decoded.subarray(block.byteLength).every(value => value === 0));
  }
  await assert.rejects(packNativeInterop(config), { code: "EEXIST" });
});

test("rejects corrupted byte identity before publishing a candidate manifest", async () => {
  const config = await _fixture("badCrc", true);
  await assert.rejects(packNativeInterop(config), assert.AssertionError);
  await assert.rejects(readFile(path.join(config.encodedDirectory, "manifest.json")), { code: "ENOENT" });
});
