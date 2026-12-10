import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @typedef {{rawDirectory:string,encodedDirectory:string,meshoptModule:string}} PackConfig Explicit fixture directories and pinned encoder module. */
/** @typedef {{id:string,file:string,mode:"vertex"|"indexSequence",stride:number,byteLength:number,crc32:number,paddedByteLength?:number,storedByteLength?:number}} BlockDescriptor Bounded record stream and its exact unpadded byte identity. */

/** Encodes the native export fixture without changing geometry or LOD bytes.
 * 修改信息：Codex，2026-11-12，接收显式版本2的稳定资源内根引用。
 * @param {PackConfig} config Paths to the frozen raw fixture and installed reference meshoptimizer module.
 * @returns {Promise<{blocks:number,rawBytes:number,meshoptBytes:number,ratio:number}>} Actual verified payload sizes; metadata is counted separately in the saved report.
 * @throws {Error} On invalid descriptors, preexisting output, codec mismatch or failed exact roundtrip.
 */
export async function packNativeInterop(config) {
  const raw = path.resolve(config.rawDirectory);
  const output = path.resolve(config.encodedDirectory);
  assert.notEqual(raw, output);
  const manifest = JSON.parse(await readFile(path.join(raw, "manifest.json"), "utf8"));
  assert(manifest.prototypeVersion === 1 || manifest.prototypeVersion === 2);
  if (manifest.prototypeVersion === 2) assert.equal(manifest.rootReferenceEncoding, "node-child-resource-page-cluster-u32le-v1");
  const { MeshoptEncoder, MeshoptDecoder } = await import(pathToFileURL(config.meshoptModule).href);
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  // Creating a fresh output prevents a partial candidate from replacing evidence.
  await mkdir(output);
  let rawBytes = 0;
  let meshoptBytes = 0;
  const records = [];
  for (const block of manifest.blocks) {
    assert.equal(path.basename(block.file), block.file);
    assert(Number.isSafeInteger(block.byteLength) && block.byteLength > 0 && block.byteLength <= 32 * 1024 * 1024);
    assert(Number.isSafeInteger(block.stride) && block.stride >= 4 && block.stride <= 256 && block.stride % 4 === 0);
    const inputPath = path.join(raw, block.file);
    assert.equal((await stat(inputPath)).size, block.byteLength);
    const bytes = await readFile(inputPath);
    const paddedByteLength = Math.ceil(bytes.byteLength / block.stride) * block.stride;
    const padded = new Uint8Array(paddedByteLength);
    padded.set(bytes);
    const decoded = new Uint8Array(paddedByteLength);
    let encoded;
    if (block.mode === "vertex") {
      encoded = MeshoptEncoder.encodeVertexBuffer(padded, paddedByteLength / block.stride, block.stride);
      MeshoptDecoder.decodeVertexBuffer(decoded, paddedByteLength / block.stride, block.stride, encoded);
    } else {
      assert.equal(block.mode, "indexSequence");
      assert.equal(block.stride, 4);
      assert.equal(paddedByteLength, bytes.byteLength);
      encoded = MeshoptEncoder.encodeIndexSequence(padded, paddedByteLength / 4, 4);
      MeshoptDecoder.decodeIndexSequence(decoded, paddedByteLength / 4, 4, encoded);
    }
    assert.deepEqual(decoded, padded);
    rawBytes += bytes.byteLength;
    meshoptBytes += encoded.byteLength;
    const file = `${block.id}.meshopt`;
    await writeFile(path.join(output, file), encoded, { flag: "wx" });
    records.push({ ...block, file, paddedByteLength, storedByteLength: encoded.byteLength });
  }
  const candidate = { ...manifest, codec: "meshopt", codecVertexVersion: 1, blocks: records };
  const metadata = JSON.stringify(candidate, null, 2) + "\n";
  await writeFile(path.join(output, "manifest.json"), metadata, { flag: "wx" });
  const summary = { blocks: records.length, rawBytes, meshoptBytes, ratio: meshoptBytes / rawBytes, metadataBytes: Buffer.byteLength(metadata), scope: "lossless native-block/ordinary-geometry interoperability, not final semantic format" };
  await writeFile(path.join(output, "packResults.json"), JSON.stringify(summary, null, 2) + "\n", { flag: "wx" });
  return summary;
}

/** Runs one explicit fixture configuration.
 * @returns {Promise<void>} Writes the verified package and prints its totals.
 * @throws {Error} On missing configuration or unsuccessful encoding.
 */
async function main() {
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  console.log(JSON.stringify(await packNativeInterop(config)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await main();
}
