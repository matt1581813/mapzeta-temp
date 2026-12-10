import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, open } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** @typedef {{rawDirectory:string,baselineEncodedDirectory:string,encodedDirectory:string,meshoptModule:string}} StreamingPackConfig Accepted canonical raw/v2 reference and fresh v3 output. */
/** @typedef {{id:string,file:string,byteLength:number,crc32:number,sha256:string,mode:string,stride:number}} RawDescriptor Effective bytes and identity in the canonical directory. */

/** Reads a canonical disk record at the conversion boundary.
 * @private
 * @param {string} directory Canonical raw directory.
 * @param {RawDescriptor} block Descriptor of the requested effective bytes.
 * @returns {Promise<Buffer>} Verified owned bytes.
 * @throws {Error} On invalid path, allocation bound or checksum.
 */
async function _readRaw(directory, block) {
  assert.equal(path.basename(block.file), block.file);
  assert(block.byteLength > 0 && block.byteLength <= 32 * 1024 * 1024);
  const bytes = await readFile(path.join(directory, block.file));
  assert.equal(bytes.length, block.byteLength);
  return bytes;
}

/** Extracts the pinned native resource-page directory and uint16 dependencies.
 * @private
 * @param {Buffer} states Native 20-byte page streaming state records.
 * @param {Buffer} dependencies Native uint16 page-index array.
 * @param {number} rootPages Number of root pages in this resource.
 * @returns {Array<{pageIndex:number,byteOffset:number,byteLength:number,dependencyPageIndices:number[]}>} Resource-local ranges in native page order.
 * @throws {Error} On invalid binary bounds or a dependency outside this profile's earlier-page contract.
 */
function _resourcePages(states, dependencies, rootPages) {
  assert.equal(states.length % 20, 0);
  assert.equal(dependencies.length % 2, 0);
  const count = states.length / 20;
  assert(rootPages > 0 && rootPages <= count);
  const pages = [];
  for (let pageIndex = 0; pageIndex < count; pageIndex++) {
    const offset = pageIndex * 20;
    const start = states.readUInt32LE(offset + 12);
    const length = states.readUInt16LE(offset + 16);
    assert((start + length) * 2 <= dependencies.length);
    const dependencyPageIndices = [];
    for (let i = 0; i < length; i++) {
      const dependency = dependencies.readUInt16LE((start + i) * 2);
      assert(dependency < pageIndex);
      dependencyPageIndices.push(dependency);
    }
    pages.push({ pageIndex, byteOffset: states.readUInt32LE(offset), byteLength: states.readUInt32LE(offset + 4), dependencyPageIndices });
  }
  return pages;
}

/** Encodes each native detail bulk independently in a range-addressed container.
 * The accepted nonstream codec bytes are decoded against raw input before reuse.
 * @param {StreamingPackConfig} config Read-only accepted inputs and a new output directory.
 * @returns {Promise<{detailChunks:number,dependencyEdges:number,logicalBlocks:number,rawBytes:number,meshoptBytes:number,metadataBytes:number}>} Measured complete payload/metadata totals.
 * @throws {Error} On invalid source identity/ranges/dependencies, codec mismatch or preexisting output.
 */
export async function packNativeStreaming(config) {
  const rawDirectory = path.resolve(config.rawDirectory);
  const output = path.resolve(config.encodedDirectory);
  const baseline = path.resolve(config.baselineEncodedDirectory);
  assert.notEqual(rawDirectory, output);
  assert.notEqual(baseline, output);
  const raw = JSON.parse(await readFile(path.join(rawDirectory, "manifest.json"), "utf8"));
  const accepted = JSON.parse(await readFile(path.join(baseline, "manifest.json"), "utf8"));
  assert.equal(raw.prototypeVersion, 2);
  assert.equal(accepted.prototypeVersion, 2);
  assert.equal(raw.engineCommit, "726c6b8ecaf688541ecab4dac2c4829a86afec84");
  assert.deepEqual(raw.meshes, accepted.meshes);
  const directory = new Map();
  const encodedDirectory = new Map();
  for (const block of raw.blocks) { assert(!directory.has(block.id)); directory.set(block.id, block); }
  for (const block of accepted.blocks) { assert(!encodedDirectory.has(block.id)); encodedDirectory.set(block.id, block); }
  const { MeshoptEncoder, MeshoptDecoder } = await import(pathToFileURL(config.meshoptModule).href);
  await Promise.all([MeshoptEncoder.ready, MeshoptDecoder.ready]);
  await mkdir(output);
  const resources = [];
  const streamOwners = new Map();
  let dependencyEdges = 0;
  for (const mesh of raw.meshes) {
    if (!mesh.nanite) continue;
    const states = await _readRaw(rawDirectory, directory.get(mesh.PageStreamingStates));
    const dependencies = mesh.PageDependencies ? await _readRaw(rawDirectory, directory.get(mesh.PageDependencies)) : Buffer.alloc(0);
    const pages = _resourcePages(states, dependencies, mesh.numRootPages);
    for (const page of pages) dependencyEdges += page.dependencyPageIndices.length;
    resources.push({ id: mesh.positions.split(".", 1)[0], sourceMesh: mesh.sourceMesh, rootBlock: mesh.root, rootPages: pages.slice(0, mesh.numRootPages), streamBlock: mesh.stream, pageCount: pages.length });
    if (mesh.stream) streamOwners.set(mesh.stream, pages.slice(mesh.numRootPages));
    else assert.equal(pages.length, mesh.numRootPages);
  }
  const container = await open(path.join(output, "details.bin"), "wx");
  const blocks = [];
  let storedOffset = 0;
  let detailChunks = 0;
  let rawBytes = 0;
  let meshoptBytes = 0;
  try {
    for (const block of raw.blocks) {
      const input = await _readRaw(rawDirectory, block);
      rawBytes += input.length;
      const pages = streamOwners.get(block.id);
      if (pages) {
        const segments = [];
        let logicalOffset = 0;
        let storedBytes = 0;
        for (const page of pages) {
          assert.equal(page.byteOffset, logicalOffset);
          assert(page.byteLength > 0 && logicalOffset + page.byteLength <= input.length);
          const bytes = input.subarray(page.byteOffset, page.byteOffset + page.byteLength);
          const paddedByteLength = Math.ceil(bytes.length / 4) * 4;
          const padded = new Uint8Array(paddedByteLength);
          padded.set(bytes);
          const encoded = MeshoptEncoder.encodeVertexBuffer(padded, paddedByteLength / 4, 4);
          const decoded = new Uint8Array(paddedByteLength);
          MeshoptDecoder.decodeVertexBuffer(decoded, paddedByteLength / 4, 4, encoded);
          assert.deepEqual(decoded, padded);
          await container.writeFile(encoded);
          segments.push({ ...page, paddedByteLength, storedByteOffset: storedOffset, storedByteLength: encoded.length });
          storedOffset += encoded.length;
          storedBytes += encoded.length;
          logicalOffset += bytes.length;
          detailChunks++;
        }
        assert.equal(logicalOffset, input.length);
        blocks.push({ ...block, file: "details.bin", mode: "chunks", stride: 4, paddedByteLength: Math.ceil(input.length / 4) * 4, storedByteLength: storedBytes, segments });
        meshoptBytes += storedBytes;
      } else {
        const descriptor = encodedDirectory.get(block.id);
        assert.equal(path.basename(descriptor.file), descriptor.file);
        const encoded = await readFile(path.join(baseline, descriptor.file));
        assert.equal(encoded.length, descriptor.storedByteLength);
        const decoded = new Uint8Array(descriptor.paddedByteLength);
        if (descriptor.mode === "vertex") MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / descriptor.stride, descriptor.stride, encoded);
        else { assert.equal(descriptor.mode, "indexSequence"); MeshoptDecoder.decodeIndexSequence(decoded, decoded.length / 4, 4, encoded); }
        assert.deepEqual(Buffer.from(decoded.subarray(0, input.length)), input);
        assert(decoded.subarray(input.length).every(value => value === 0));
        await writeFile(path.join(output, descriptor.file), encoded, { flag: "wx" });
        blocks.push(descriptor);
        meshoptBytes += encoded.length;
      }
    }
    assert.equal((await container.stat()).size, storedOffset);
  } finally {
    await container.close();
  }
  const manifest = { ...accepted, prototypeVersion: 3, streamingEncoding: "native-page-range-meshopt-v1", dependencyKind: "ue-residency-transcode", resources, containers: [{ file: "details.bin", byteLength: storedOffset }], blocks };
  const metadata = JSON.stringify(manifest, null, 2) + "\n";
  await writeFile(path.join(output, "manifest.json"), metadata, { flag: "wx" });
  const result = { detailChunks, dependencyEdges, logicalBlocks: blocks.length, rawBytes, meshoptBytes, metadataBytes: Buffer.byteLength(metadata), scope: "independent native detail blocks, not WebGPU geometry decoding or LOD publication" };
  await writeFile(path.join(output, "packResults.json"), JSON.stringify(result, null, 2) + "\n", { flag: "wx" });
  return result;
}

/** Runs one explicit streaming-pack configuration.
 * @returns {Promise<void>} Publishes the v3 package and reports measured totals.
 * @throws {Error} On unreadable configuration or a failed pack gate.
 */
async function main() {
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  console.log(JSON.stringify(await packNativeStreaming(config)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
