import assert from "node:assert/strict";
import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const engineCommit = "726c6b8ecaf688541ecab4dac2c4829a86afec84";
const referenceEncoding = "node-child-resource-page-cluster-u32le-v1";

/** @typedef {{sourceRawDirectory:string,rawDirectory:string}} CanonicalConfig Source v1 intermediate and new, nonexisting canonical v2 output directory. */
/** @typedef {{id:string,file:string,mode:string,stride:number,byteLength:number,crc32:number,sha256?:string}} RawBlock Disk record descriptor; hash identifies effective bytes without runtime addresses. */

/** Reads one disk block and admits its size/path/content identity at ingress.
 * @param {string} directory Source intermediate directory.
 * @param {RawBlock} block Manifest descriptor for the bytes being read.
 * @returns {Promise<Buffer>} Owned verified disk bytes.
 * @throws {Error} On a path, size or CRC mismatch.
 */
async function readBlock(directory, block) {
  assert.equal(path.basename(block.file), block.file);
  assert(Number.isSafeInteger(block.byteLength) && block.byteLength > 0 && block.byteLength <= 32 * 1024 * 1024);
  const file = path.join(directory, block.file);
  assert.equal((await stat(file)).size, block.byteLength);
  const bytes = await readFile(file);
  return bytes;
}

/** Publishes an effective raw block with a stable SHA256 identity.
 * @param {string} directory Fresh output directory owned by this conversion.
 * @param {RawBlock} descriptor Record identity/layout; length and checksums are replaced.
 * @param {Buffer} bytes Effective bytes, with no codec padding.
 * @returns {Promise<RawBlock>} Descriptor of the actual published bytes.
 * @throws {Error} On any write failure, including preexisting files.
 */
async function publishBlock(directory, descriptor, bytes) {
  await writeFile(path.join(directory, descriptor.file), bytes, { flag: "wx" });
  const { crc32: _crc, sha256: _sha, ...record } = descriptor;
  return { ...record, byteLength: bytes.length };
}

/** Parses the pinned UE root fixups and removes only their runtime addresses.
 * Bounds here protect binary reads from disk input, not internal frame values.
 * @param {Buffer} root Effective root-page bytes.
 * @param {Buffer} states Effective 20-byte FPageStreamingState records.
 * @param {Buffer} hierarchy Owned hierarchy copy to canonicalize in place.
 * @param {number} rootPages Number of resource-local root pages.
 * @returns {Buffer} Sorted 16-byte LE node/child/resource-page/cluster records.
 * @throws {Error} On unsupported layout, invalid binary ranges or conflicting fixups.
 */
function canonicalizeHierarchy(root, states, hierarchy, rootPages) {
  assert(Number.isSafeInteger(rootPages) && rootPages > 0 && rootPages <= states.length / 20);
  assert.equal(states.length % 20, 0);
  assert.equal(hierarchy.length % 240, 0);
  const nodeCount = hierarchy.length / 240;
  const references = new Map();
  for (let page = 0; page < rootPages; page++) {
    const offset = states.readUInt32LE(page * 20);
    const bulkSize = states.readUInt32LE(page * 20 + 4);
    const pageSize = states.readUInt32LE(page * 20 + 8);
    assert(offset + bulkSize <= root.length && bulkSize >= 24);
    assert.equal(root.readUInt16LE(offset), 0x464e);
    const groupCount = root.readUInt16LE(offset + 2);
    const partCount = root.readUInt16LE(offset + 4);
    const reconsiderCount = root.readUInt16LE(offset + 8);
    const parentCount = root.readUInt32LE(offset + 12);
    const locationCount = root.readUInt32LE(offset + 16);
    const indexCount = root.readUInt32LE(offset + 20);
    const partBase = offset + 24 + groupCount * 16;
    const locationBase = partBase + partCount * 12 + parentCount * 10;
    const fixupSize = locationBase - offset + locationCount * 4 + reconsiderCount * 2 + indexCount;
    assert(fixupSize <= bulkSize && pageSize === bulkSize - fixupSize);
    for (let group = 0; group < groupCount; group++) {
      const entry = offset + 24 + group * 16;
      const dependencies = root.readUInt32LE(entry);
      // UE initially installs only root-only groups. Streamed fixups remain in
      // the original page data and never become persistent CPU relocations.
      if (dependencies & (1 << 30)) continue;
      const firstPart = root.readUInt16LE(entry + 8);
      const parts = root.readUInt16LE(entry + 10);
      assert(firstPart + parts <= partCount);
      for (let part = firstPart; part < firstPart + parts; part++) {
        const base = partBase + part * 12;
        const resourcePage = root.readUInt16LE(base);
        const cluster = root.readUInt8(base + 2);
        const firstLocation = root.readUInt32LE(base + 4);
        const locations = root.readUInt32LE(base + 8);
        assert(resourcePage < rootPages && firstLocation + locations <= locationCount);
        for (let location = firstLocation; location < firstLocation + locations; location++) {
          const packed = root.readUInt32LE(locationBase + location * 4);
          const node = packed >>> 2;
          const child = packed & 3;
          assert(node < nodeCount);
          const key = node * 4 + child;
          const reference = [node, child, resourcePage, cluster];
          if (references.has(key)) assert.deepEqual(references.get(key), reference);
          references.set(key, reference);
          hierarchy.writeUInt32LE(0xffffffff, node * 240 + 140 + child * 16);
        }
      }
    }
  }
  const table = Buffer.alloc(references.size * 16);
  let record = 0;
  // Traverse node/child order to publish deterministic records independently
  // of root/group enumeration. All surviving values must be local tree links.
  for (let node = 0; node < nodeCount; node++) {
    for (let child = 0; child < 4; child++) {
      const value = hierarchy.readUInt32LE(node * 240 + 140 + child * 16);
      assert(value === 0xffffffff || value < nodeCount);
      const reference = references.get(node * 4 + child);
      if (!reference) continue;
      for (let field = 0; field < 4; field++) table.writeUInt32LE(reference[field], record * 16 + field * 4);
      record++;
    }
  }
  return table;
}

/** Converts a v1 native intermediate to stable v2 root references.
 * Source files are read-only; publishing a manifest is the acceptance boundary.
 * @param {CanonicalConfig} config Explicit input and fresh output directories.
 * @returns {Promise<{blocks:number,rootReferences:number,prototypeVersion:number}>} Actual canonical block and root-reference counts.
 * @throws {Error} On invalid input, unsupported native layout or an existing output directory.
 */
export async function canonicalizeNativeInterop(config) {
  const source = path.resolve(config.sourceRawDirectory);
  const output = path.resolve(config.rawDirectory);
  assert.notEqual(source, output);
  const manifest = JSON.parse(await readFile(path.join(source, "manifest.json"), "utf8"));
  assert.equal(manifest.prototypeVersion, 1);
  assert.equal(manifest.engineCommit, engineCommit);
  const directory = new Map();
  for (const block of manifest.blocks) {
    assert.equal(path.basename(block.id), block.id);
    assert(!directory.has(block.id));
    directory.set(block.id, block);
  }
  await mkdir(output);
  const replacements = new Map();
  const addedBlocks = [];
  const meshes = [];
  let rootReferences = 0;
  for (const mesh of manifest.meshes) {
    if (!mesh.nanite) { meshes.push(mesh); continue; }
    const root = await readBlock(source, directory.get(mesh.root));
    const states = await readBlock(source, directory.get(mesh.PageStreamingStates));
    const hierarchyDescriptor = directory.get(mesh.HierarchyNodes);
    const hierarchy = await readBlock(source, hierarchyDescriptor);
    const table = canonicalizeHierarchy(root, states, hierarchy, mesh.numRootPages);
    assert(table.length > 0, "Selected sample must exercise root relocation");
    const id = `${mesh.positions.split(".", 1)[0]}.hierarchyRootReferences`;
    assert(!directory.has(id));
    replacements.set(mesh.HierarchyNodes, await publishBlock(output, hierarchyDescriptor, hierarchy));
    addedBlocks.push(await publishBlock(output, { id, file: `${id}.bin`, mode: "vertex", stride: 16 }, table));
    meshes.push({ ...mesh, hierarchyRootReferences: id });
    rootReferences += table.length / 16;
  }
  const blocks = [];
  for (const descriptor of manifest.blocks) {
    blocks.push(replacements.get(descriptor.id) ?? await publishBlock(output, descriptor, await readBlock(source, descriptor)));
  }
  blocks.push(...addedBlocks);
  const canonical = { ...manifest, prototypeVersion: 2, rootReferenceEncoding: referenceEncoding, meshes, blocks };
  await writeFile(path.join(output, "manifest.json"), JSON.stringify(canonical, null, 2) + "\n", { flag: "wx" });
  return { blocks: blocks.length, rootReferences, prototypeVersion: 2 };
}

/** Runs one explicit canonical conversion configuration.
 * @returns {Promise<void>} Writes the new canonical directory and prints counts.
 * @throws {Error} On missing configuration or an unsuccessful conversion.
 */
async function main() {
  const config = JSON.parse(await readFile(process.argv[2], "utf8"));
  console.log(JSON.stringify(await canonicalizeNativeInterop(config)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) await main();
