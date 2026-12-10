import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

/** @typedef {{pageIndex:number,byteOffset:number,byteLength:number,dependencyPageIndices:number[],paddedByteLength?:number,storedByteOffset?:number,storedByteLength?:number,crc32?:number,sha256?:string}} PageRange Resource-local native bulk and its transport/dependency identity. */
/** @typedef {{id:string,file:string,mode:string,stride:number,byteLength:number,paddedByteLength:number,storedByteLength:number,crc32:number,sha256:string,segments?:PageRange[]}} BlockRange Logical block or an independently addressed detail-stream directory. */
/** @typedef {{id:string,rootBlock:string,rootPages:PageRange[],streamBlock:string,pageCount:number}} NativeResource One resource's page namespace; these are residency/transcode dependencies, not LOD coverage. */
/** @typedef {{prototypeVersion:number,streamingEncoding:string,blocks:BlockRange[],resources:NativeResource[],containers:Array<{file:string,byteLength:number}>}} NativeStreamingManifest Explicit v3 transport catalog. */
/** @typedef {{manifest:NativeStreamingManifest,baseUrl:string,meshoptModule:string,maximumClosureBytes?:number,maximumConcurrentClosures?:number}} NativeReaderConfig Validated once at creation; no persistent decoded cache. */
/** @typedef {{readClosure:(resourceId:string,pageIndex:number,options?:{signal?:AbortSignal})=>Promise<Map<number,Uint8Array>>}} NativePageReader Returns caller-owned native bulk bytes after bounded real HTTP Range reads. */

/** Creates a bounded reader for independently encoded native page payloads.
 * This delivers native bulk bytes; it does not decode Nanite geometry or publish LOD cuts.
 * @param {NativeReaderConfig} config Catalog, resource URL and fixed codec dependency.
 * @returns {Promise<NativePageReader>} Reader with no decoded cache or unbounded wait queue.
 * @throws {Error} On unsupported catalog, invalid ranges/dependencies or configuration bounds.
 */
export async function createNativePageReader(config) {
  const manifest = config.manifest;
  assert.equal(manifest.prototypeVersion, 3);
  assert.equal(manifest.streamingEncoding, "native-page-range-meshopt-v1");
  const base = new URL(config.baseUrl);
  assert((base.protocol === "http:" || base.protocol === "https:") && base.pathname.endsWith("/"));
  const maximumBytes = config.maximumClosureBytes ?? 8 * 1024 * 1024;
  const maximumConcurrent = config.maximumConcurrentClosures ?? 2;
  assert(Number.isSafeInteger(maximumBytes) && maximumBytes > 0 && maximumBytes <= 32 * 1024 * 1024);
  assert(Number.isSafeInteger(maximumConcurrent) && maximumConcurrent > 0 && maximumConcurrent <= 4);
  const blocks = new Map();
  const containers = new Map();
  for (const container of manifest.containers) {
    assert(/^[A-Za-z0-9._-]+$/.test(container.file));
    assert(Number.isSafeInteger(container.byteLength) && container.byteLength > 0);
    assert(!containers.has(container.file));
    containers.set(container.file, container.byteLength);
  }
  for (const block of manifest.blocks) {
    assert(!blocks.has(block.id));
    assert(/^[A-Za-z0-9._-]+$/.test(block.file));
    assert(block.byteLength > 0 && block.paddedByteLength >= block.byteLength && block.paddedByteLength <= 32 * 1024 * 1024);
    if (block.mode === "chunks") {
      const size = containers.get(block.file);
      assert(size);
      let offset = 0;
      for (const page of block.segments) {
        assert.equal(page.byteOffset, offset);
        assert(Number.isSafeInteger(page.byteLength) && page.byteLength > 0);
        assert(page.paddedByteLength >= page.byteLength && page.paddedByteLength <= 32 * 1024 * 1024 && page.paddedByteLength % 4 === 0);
        assert(Number.isSafeInteger(page.storedByteOffset) && page.storedByteOffset >= 0);
        assert(Number.isSafeInteger(page.storedByteLength) && page.storedByteLength > 0 && page.storedByteLength <= 32 * 1024 * 1024);
        assert(page.storedByteOffset + page.storedByteLength <= size);
        offset += page.byteLength;
      }
      assert.equal(offset, block.byteLength);
    } else {
      assert(block.mode === "vertex" || block.mode === "indexSequence");
      assert(block.storedByteLength > 0 && block.storedByteLength <= 32 * 1024 * 1024);
    }
    blocks.set(block.id, block);
  }
  const resources = new Map();
  for (const resource of manifest.resources) {
    assert(!resources.has(resource.id));
    const root = blocks.get(resource.rootBlock);
    assert(root && root.mode === "vertex");
    const stream = resource.streamBlock ? blocks.get(resource.streamBlock) : undefined;
    if (stream) assert.equal(stream.mode, "chunks");
    const pages = new Map();
    for (const page of resource.rootPages) {
      assert(page.byteOffset >= 0 && page.byteLength > 0 && page.byteOffset + page.byteLength <= root.byteLength);
      assert(!pages.has(page.pageIndex));
      pages.set(page.pageIndex, { range: page, block: root, root: true });
    }
    for (const page of stream?.segments ?? []) {
      assert(!pages.has(page.pageIndex));
      pages.set(page.pageIndex, { range: page, block: stream, root: false });
    }
    assert.equal(pages.size, resource.pageCount);
    for (let pageIndex = 0; pageIndex < pages.size; pageIndex++) {
      const page = pages.get(pageIndex);
      assert(page);
      for (const dependency of page.range.dependencyPageIndices) assert(Number.isInteger(dependency) && dependency >= 0 && dependency < pageIndex);
    }
    resources.set(resource.id, { pages, root });
  }
  const { MeshoptDecoder } = await import(pathToFileURL(config.meshoptModule).href);
  await MeshoptDecoder.ready;
  let activeClosures = 0;

  /** Fetches one admitted bounded byte range, rejecting full-file fallbacks.
   * @private
   * @param {string} file Admitted relative catalog filename.
   * @param {number} offset Encoded start byte, inclusive.
   * @param {number} length Encoded requested byte count.
   * @param {number} fileSize Catalog container/file length for Content-Range.
   * @param {AbortSignal|undefined} signal Caller cancellation forwarded to fetch/body reads.
   * @returns {Promise<Uint8Array>} Exact encoded range bytes.
   * @throws {Error} On transport/range mismatch or cancellation.
   */
  async function _fetchRange(file, offset, length, fileSize, signal) {
    const end = offset + length - 1;
    const response = await fetch(new URL(file, base), { headers: { Range: `bytes=${offset}-${end}` }, signal });
    if (response.status !== 206 || response.headers.get("content-range") !== `bytes ${offset}-${end}/${fileSize}` || response.headers.get("content-length") !== String(length)) {
      if (response.body) await response.body.cancel();
      throw new Error("Native page response does not match the bounded byte range");
    }
    const bytes = new Uint8Array(await response.arrayBuffer());
    assert.equal(bytes.length, length);
    return bytes;
  }

  /** Decodes one admitted record and verifies effective content identity.
   * @private
   * @param {BlockRange|PageRange} descriptor Catalog decode sizes and checksums.
   * @param {Uint8Array} encoded Exact fetched bytes.
   * @returns {Uint8Array} Owned decoded bytes, without padding.
   * @throws {Error} On codec, CRC or SHA mismatch.
   */
  function _decode(descriptor, encoded) {
    const decoded = new Uint8Array(descriptor.paddedByteLength);
    MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / 4, 4, encoded);
    const bytes = decoded.subarray(0, descriptor.byteLength);
    return bytes;
  }

  /** Reads a native residency/transcode dependency closure with bounded ownership.
   * @param {string} resourceId Catalog resource namespace, such as mesh24.
   * @param {number} pageIndex Requested resource-local page index.
   * @param {{signal?:AbortSignal}} options Cancellation for this operation only.
   * @returns {Promise<Map<number,Uint8Array>>} Sorted page IDs and caller-owned raw native bulk bytes; no persistent cache is retained.
   * @throws {Error} On unknown page, busy/memory limit, transport/content error or cancellation.
   */
  async function readClosure(resourceId, pageIndex, options = {}) {
    const resource = resources.get(resourceId);
    if (!resource || !resource.pages.has(pageIndex)) throw new RangeError("Unknown native resource page");
    options.signal?.throwIfAborted();
    if (activeClosures >= maximumConcurrent) throw new Error("Native page reader concurrent closure limit reached");
    const needed = new Set();
    const pending = [pageIndex];
    while (pending.length) {
      const index = pending.pop();
      if (needed.has(index)) continue;
      needed.add(index);
      for (const dependency of resource.pages.get(index).range.dependencyPageIndices) pending.push(dependency);
    }
    const order = [];
    let retainedBytes = 0;
    let hasRoot = false;
    // The catalog admits dependencies only on earlier page IDs, so this order
    // also preserves the dependency-before-consumer delivery contract.
    for (let index = 0; index < resource.pages.size; index++) {
      if (!needed.has(index)) continue;
      order.push(index);
      const page = resource.pages.get(index);
      if (page.root) hasRoot = true;
      else retainedBytes += page.range.paddedByteLength;
    }
    if (hasRoot) retainedBytes += resource.root.paddedByteLength;
    if (retainedBytes > maximumBytes) throw new Error("Native page dependency closure exceeds decoded memory limit");
    activeClosures++;
    try {
      const output = new Map();
      let rootBytes;
      for (const index of order) {
        options.signal?.throwIfAborted();
        const page = resource.pages.get(index);
        if (page.root) {
          if (!rootBytes) rootBytes = _decode(resource.root, await _fetchRange(resource.root.file, 0, resource.root.storedByteLength, resource.root.storedByteLength, options.signal));
          output.set(index, rootBytes.subarray(page.range.byteOffset, page.range.byteOffset + page.range.byteLength));
        } else {
          const range = page.range;
          const encoded = await _fetchRange(page.block.file, range.storedByteOffset, range.storedByteLength, containers.get(page.block.file), options.signal);
          output.set(index, _decode(range, encoded));
        }
      }
      return output;
    } finally {
      activeClosures--;
    }
  }
  return { readClosure };
}
