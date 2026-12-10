import test from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile, open } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHash } from "node:crypto";
import { createNativePageReader } from "./createNativePageReader.mjs";

const root = process.env.NATIVE_STREAMING_EVIDENCE;
assert(root, "Provide the existing fresh pack evidence directory");
const config = JSON.parse(await readFile(path.join(root, "config.json"), "utf8"));
const manifest = JSON.parse(await readFile(path.join(config.encodedDirectory, "manifest.json"), "utf8"));
const raw = JSON.parse(await readFile(path.join(config.rawDirectory, "manifest.json"), "utf8"));
const blocks = new Map();
const rawBlocks = new Map();
for (const block of manifest.blocks) blocks.set(block.id, block);
for (const block of raw.blocks) rawBlocks.set(block.id, block);
const { MeshoptDecoder } = await import(pathToFileURL(config.meshoptModule).href);
await MeshoptDecoder.ready;

test("all 2771 chunks reconstruct every native stream and preserve exact uint16 dependencies", async () => {
  const container = await open(path.join(config.encodedDirectory, "details.bin"), "r");
  let chunks = 0;
  let edges = 0;
  let cursor = 0;
  let rootOnly = 0;
  try {
    for (const resource of manifest.resources) {
      const mesh = manifest.meshes.find(row => row.sourceMesh === resource.sourceMesh);
      const states = await readFile(path.join(config.rawDirectory, rawBlocks.get(mesh.PageStreamingStates).file));
      const dependencies = mesh.PageDependencies ? await readFile(path.join(config.rawDirectory, rawBlocks.get(mesh.PageDependencies).file)) : Buffer.alloc(0);
      const pages = [...resource.rootPages, ...(resource.streamBlock ? blocks.get(resource.streamBlock).segments : [])];
      assert.equal(pages.length, states.length / 20);
      for (const page of pages) {
        assert.equal(page.byteOffset, states.readUInt32LE(page.pageIndex * 20));
        assert.equal(page.byteLength, states.readUInt32LE(page.pageIndex * 20 + 4));
        const start = states.readUInt32LE(page.pageIndex * 20 + 12);
        const count = states.readUInt16LE(page.pageIndex * 20 + 16);
        const actualDependencies = [];
        for (let i = 0; i < count; i++) actualDependencies.push(dependencies.readUInt16LE((start + i) * 2));
        assert.deepEqual(page.dependencyPageIndices, actualDependencies);
        edges += count;
      }
      if (!resource.streamBlock) { rootOnly++; continue; }
      const stream = blocks.get(resource.streamBlock);
      const reconstructed = Buffer.alloc(stream.byteLength);
      for (const page of stream.segments) {
        assert.equal(page.storedByteOffset, cursor);
        const encoded = Buffer.alloc(page.storedByteLength);
        assert.equal((await container.read(encoded, 0, encoded.length, page.storedByteOffset)).bytesRead, encoded.length);
        const decoded = new Uint8Array(page.paddedByteLength);
        MeshoptDecoder.decodeVertexBuffer(decoded, decoded.length / 4, 4, encoded);
        const bytes = decoded.subarray(0, page.byteLength);
        assert.equal(createHash("sha256").update(bytes).digest("hex"), page.sha256);
        reconstructed.set(bytes, page.byteOffset);
        chunks++;
        cursor += encoded.length;
      }
      assert.deepEqual(reconstructed, await readFile(path.join(config.rawDirectory, rawBlocks.get(stream.id).file)));
    }
    assert.equal(cursor, (await container.stat()).size);
  } finally {
    await container.close();
  }
  for (const block of manifest.blocks) {
    if (block.mode === "chunks") continue;
    assert.deepEqual(await readFile(path.join(config.encodedDirectory, block.file)), await readFile(path.join(config.baselineEncodedDirectory, block.file)));
  }
  assert.equal(chunks, 2771);
  assert.equal(edges, 10371);
  assert.equal(rootOnly, 89);
  await writeFile(path.join(root, "exact-reconstruction.json"), JSON.stringify({ chunks, dependencyEdges: edges, rootOnlyResources: rootOnly, streamsExact: true, nonstreamCodecBytesExact: true, containerBytes: cursor }, null, 2) + "\n", { flag: "wx" });
});

/** Opens a real loopback range server with transport fault controls.
 * Only owned test connections are closed; every normal response uses an actual file range.
 * @returns {Promise<{baseUrl:string,state:{mode:string,requests:Array<{file:string,start:number,end:number}>,onRequest?:Function,errors:Error[]},close:()=>Promise<void>}>} Bounded fixture, observations and cleanup.
 * @throws {Error} On listener or file errors.
 */
async function rangeFixture() {
  const state = { mode: "normal", requests: [], errors: [] };
  const files = new Map();
  for (const block of manifest.blocks) {
    if (block.mode !== "chunks") files.set(block.file, block.storedByteLength);
  }
  for (const container of manifest.containers) files.set(container.file, container.byteLength);
  const server = createServer(async (request, response) => {
    try {
      const file = request.url.slice(1);
      const size = files.get(file);
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
      assert(size && range);
      const start = Number(range[1]);
      const end = Number(range[2]);
      assert(start >= 0 && end >= start && end < size && end - start < 32 * 1024 * 1024);
      state.requests.push({ file, start, end });
      state.onRequest?.();
      if (state.mode === "hold") return;
      if (state.mode === "missing") { response.writeHead(404, { "Content-Length": 0 }); response.end(); return; }
      if (state.mode === "full") { response.writeHead(200, { "Content-Length": 4 }); response.end("fail"); return; }
      const handle = await open(path.join(config.encodedDirectory, file), "r");
      const bytes = Buffer.alloc(end - start + 1);
      try { assert.equal((await handle.read(bytes, 0, bytes.length, start)).bytesRead, bytes.length); }
      finally { await handle.close(); }
      if (state.mode === "corrupt") bytes[0] ^= 255;
      const headerStart = state.mode === "wrong-range" ? start + 1 : start;
      response.writeHead(206, { "Content-Length": bytes.length, "Content-Range": `bytes ${headerStart}-${end}/${size}` });
      response.end(bytes);
    } catch (error) {
      state.errors.push(error);
      response.writeHead(500);
      response.end();
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    baseUrl: `http://127.0.0.1:${server.address().port}/`, state,
    /** Closes only this fixture's sockets and listener.
     * @returns {Promise<void>} Resolves when the owned listener closes.
     * @throws {Error} On listener cleanup failure.
     */
    async close() {
      server.closeAllConnections();
      await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

test("actual HTTP range closure, faults, cancellation, revisit and memory/concurrency bounds", { timeout: 20000 }, async () => {
  const fixture = await rangeFixture();
  try {
    const resource = manifest.resources.find(row => row.streamBlock);
    const page = blocks.get(resource.streamBlock).segments[0];
    assert.deepEqual(page.dependencyPageIndices, [0]);
    const reader = await createNativePageReader({ manifest, baseUrl: fixture.baseUrl, meshoptModule: config.meshoptModule });
    const first = await reader.readClosure(resource.id, page.pageIndex);
    assert.deepEqual([...first.keys()], [0, page.pageIndex]);
    const original = await readFile(path.join(config.rawDirectory, rawBlocks.get(resource.streamBlock).file));
    assert.deepEqual(Buffer.from(first.get(page.pageIndex)), original.subarray(page.byteOffset, page.byteOffset + page.byteLength));
    assert.equal(fixture.state.requests.length, 2);
    assert.deepEqual(fixture.state.requests[1], { file: "details.bin", start: page.storedByteOffset, end: page.storedByteOffset + page.storedByteLength - 1 });
    await reader.readClosure(resource.id, page.pageIndex);
    assert.equal(fixture.state.requests.length, 4, "Default reader must not retain a decoded cache");
    const rootOnly = manifest.resources.find(row => !row.streamBlock);
    const beforeRoot = fixture.state.requests.length;
    await reader.readClosure(rootOnly.id, 0);
    assert.equal(fixture.state.requests.length, beforeRoot + 1);
    assert.notEqual(fixture.state.requests.at(-1).file, "details.bin");
    for (const mode of ["full", "missing", "wrong-range", "corrupt"]) {
      fixture.state.mode = mode;
      await assert.rejects(reader.readClosure(resource.id, page.pageIndex));
    }
    fixture.state.mode = "hold";
    const arrived = new Promise(resolve => { fixture.state.onRequest = resolve; });
    const controller = new AbortController();
    const cancellation = new Error("native chunk test cancellation");
    const pending = reader.readClosure(resource.id, page.pageIndex, { signal: controller.signal });
    await arrived;
    controller.abort(cancellation);
    await assert.rejects(pending, error => error === cancellation);
    fixture.state.onRequest = undefined;
    fixture.state.mode = "normal";
    await reader.readClosure(resource.id, page.pageIndex);
    const limited = await createNativePageReader({ manifest, baseUrl: fixture.baseUrl, meshoptModule: config.meshoptModule, maximumClosureBytes: 1 });
    const beforeLimit = fixture.state.requests.length;
    await assert.rejects(limited.readClosure(resource.id, page.pageIndex), /memory limit/);
    assert.equal(fixture.state.requests.length, beforeLimit);
    const single = await createNativePageReader({ manifest, baseUrl: fixture.baseUrl, meshoptModule: config.meshoptModule, maximumConcurrentClosures: 1 });
    fixture.state.mode = "hold";
    const held = new Promise(resolve => { fixture.state.onRequest = resolve; });
    const release = new AbortController();
    const active = single.readClosure(resource.id, page.pageIndex, { signal: release.signal });
    await held;
    await assert.rejects(single.readClosure(resource.id, page.pageIndex), /concurrent closure limit/);
    release.abort(cancellation);
    await assert.rejects(active, error => error === cancellation);
    fixture.state.onRequest = undefined;
    fixture.state.mode = "normal";
    await single.readClosure(resource.id, page.pageIndex);
    assert.equal(fixture.state.errors.length, 0);
    await writeFile(path.join(root, "http-range-results.json"), JSON.stringify({ loopback: true, rootAndOneDetailOnly: true, detailRangeBytes: page.storedByteLength, requestedPage: page.pageIndex, nativeResource: resource.id, rawBytesExact: true, defaultCache: false, rangeFaultsRejected: true, corruptRejected: true, cancellationAndRevisit: true, memoryBound: true, concurrencyBound: true, totalObservedRequests: fixture.state.requests.length }, null, 2) + "\n", { flag: "wx" });
  } finally {
    await fixture.close();
  }
});

test("catalog cycle or out-of-container range is rejected before fetching", async () => {
  const cycle = structuredClone(manifest);
  const stream = cycle.blocks.find(row => row.mode === "chunks");
  stream.segments[0].dependencyPageIndices = [stream.segments[0].pageIndex];
  await assert.rejects(createNativePageReader({ manifest: cycle, baseUrl: "http://127.0.0.1:1/", meshoptModule: config.meshoptModule }));
  const invalid = structuredClone(manifest);
  invalid.blocks.find(row => row.mode === "chunks").segments[0].storedByteOffset = Number.MAX_SAFE_INTEGER;
  await assert.rejects(createNativePageReader({ manifest: invalid, baseUrl: "http://127.0.0.1:1/", meshoptModule: config.meshoptModule }));
});
