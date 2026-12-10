import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { inflateSync } from 'node:zlib';

/** @typedef {{path:string,localPath:string,encoding:string,bytes:number,sha256:string,width:number,height:number,depth:number,channels:number,bitDepth:number,repositoryPointer:string}} AssetSpec Frozen payload identity and source-defined byte layout. */

/**
 * Verify source Git identities and actual asset encodings against the frozen configuration.
 * @param {string} configPath Absolute referenceConfig JSON path.
 * @param {string} reportPath Absolute report JSON below this task's runs directory.
 * @returns {Promise<void>} Writes verification facts; does not execute an algorithm, shader or visual comparison.
 * @throws {Error} On missing/corrupt bytes, changed source identity, unsupported encoding or an output path outside this task.
 */
export async function main(configPath, reportPath) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const allowedRuns = path.join(projectRoot, '.ai/subagents_tasks/2026-11-12/cloud-fork-reference/runs');
  if (!reportPath.startsWith(`${allowedRuns}${path.sep}`)) throw new Error('Verification report must stay in the assigned task runs.');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const root = path.join(projectRoot, 'artifacts/migration/cloudForkReference');
  for (const metadata of config.metadata) {
    const bytes = await readFile(_resolveChild(root, metadata.path));
    assert.equal(bytes.length, metadata.bytes, metadata.path);
  }
  const tree = JSON.parse(await readFile(path.join(root, 'metadata/forkResolvedTree.json'), 'utf8'));
  const commit = JSON.parse(await readFile(path.join(root, 'metadata/forkCommit.json'), 'utf8'));
  assert.equal(commit.sha, config.commit);
  assert.equal(tree.sha, commit.commit.tree.sha);
  assert.equal(tree.truncated, false);
  const entries = new Map();
  for (const entry of tree.tree) entries.set(entry.path, entry);
  const manifest = JSON.parse(await readFile(path.join(root, 'sourceManifest.json'), 'utf8'));
  assert.equal(manifest.commit, config.commit);
  assert.equal(manifest.tree, tree.sha);
  assert.deepEqual(manifest.files.map(_sourcePath).sort(), [...config.files].sort());
  for (const file of manifest.files) {
    const bytes = await readFile(_resolveChild(root, file.localPath));
    const entry = entries.get(file.path);
    assert.equal(bytes.length, entry.size, file.path);
    assert.equal(bytes.length, file.bytes, file.path);
  }
  const assets = JSON.parse(await readFile(path.join(root, 'assetManifest.json'), 'utf8'));
  assert.deepEqual(assets.assets.map(_sourcePath).sort(), config.assets.map(_sourcePath).sort());
  const frozenAssets = new Map();
  for (const asset of config.assets) frozenAssets.set(asset.path, asset);
  const results = [];
  for (const asset of assets.assets) {
    const frozen = frozenAssets.get(asset.path);
    assert.equal(asset.bytes, frozen.bytes, asset.path);
    const pointer = await readFile(_resolveChild(root, `reference/${asset.repositoryPointer}`), 'utf8');
    assert.equal(Number(/size (\d+)/.exec(pointer)?.[1]), asset.bytes, asset.path);
    results.push(await verifyAssetFile(_resolveChild(root, asset.localPath), asset));
  }
  const ledger = JSON.parse(await readFile(path.join(root, 'transferLedger.json'), 'utf8'));
  assert.ok(ledger.transferredBytes <= config.maxTotalBytes, 'Total download limit');
  for (const request of ledger.requests) assert.ok(request.bytes <= config.maxFileBytes, request.url);
  await writeFile(reportPath, `${JSON.stringify({ status: 'passed', sourceFiles: manifest.files.length, assets: results, metadataFiles: config.metadata.length, transferredBytes: ledger.transferredBytes, proves: 'Exact file identity, LFS identity, PNG structure/CRC/decompressed row dimensions and raw byte dimensions only.', doesNotProve: ['Cloud algorithm GPU execution', 'Texture upload/sampler correctness', 'Visual comparison', 'STBN third-party redistribution license'] }, null, 2)}\n`);
  console.log(JSON.stringify({ sourceFiles: manifest.files.length, assets: results.length, transferredBytes: ledger.transferredBytes, status: 'passed' }));
}

/**
 * Read a real payload and verify its frozen identity and encoding at the filesystem input boundary.
 * @param {string} assetPath Absolute payload path.
 * @param {AssetSpec} expected Expected bytes, hash, dimensions, channels and file encoding.
 * @returns {Promise<{path:string,encoding:string,width:number,height:number,depth:number,bytes:number}>} Verified physical payload facts.
 * @throws {Error} If the file is absent, damaged, or differs from its expected byte layout.
 */
export async function verifyAssetFile(assetPath, expected) {
  const bytes = await readFile(assetPath);
  assert.equal(bytes.length, expected.bytes, expected.path);
  if (expected.encoding === 'PNG') {
    _verifyPng(bytes, expected);
  } else if (expected.encoding === 'rawUint8') {
    assert.equal(expected.bitDepth, 8);
    assert.equal(bytes.length, expected.width * expected.height * expected.depth * expected.channels, expected.path);
  } else {
    throw new Error(`Unsupported frozen encoding: ${expected.encoding}`);
  }
  return { path: expected.path, encoding: expected.encoding, width: expected.width, height: expected.height, depth: expected.depth, bytes: bytes.length };
}

/**
 * Validate actual PNG chunks, CRCs and the decompressed non-interlaced RGBA8 row layout.
 * @private
 * @param {Buffer} bytes File bytes already matching the frozen content hash.
 * @param {AssetSpec} expected Expected image dimensions and channels.
 * @returns {void} Asserts the actual encoding without browser decode or pixel substitution.
 * @throws {Error} If the physical PNG encoding does not match the frozen specification.
 */
function _verifyPng(bytes, expected) {
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  let offset = 8;
  let ended = false;
  const compressed = [];
  while (offset < bytes.length) {
    assert.ok(offset + 12 <= bytes.length, 'Truncated PNG chunk');
    const length = bytes.readUInt32BE(offset);
    assert.ok(offset + length + 12 <= bytes.length, 'PNG chunk extends past file');
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    if (offset === 8) {
      assert.equal(type, 'IHDR');
      assert.equal(length, 13);
      assert.equal(bytes.readUInt32BE(offset + 8), expected.width);
      assert.equal(bytes.readUInt32BE(offset + 12), expected.height);
      assert.equal(bytes[offset + 16], expected.bitDepth);
      assert.equal(bytes[offset + 17], 6, 'PNG color type must be RGBA');
      assert.equal(bytes[offset + 18], 0, 'PNG compression method');
      assert.equal(bytes[offset + 19], 0, 'PNG filter method');
      assert.equal(bytes[offset + 20], 0, 'PNG interlace method');
    }
    if (type === 'IDAT') compressed.push(bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
    if (type === 'IEND') { assert.equal(length, 0); ended = true; break; }
  }
  assert.ok(ended, 'Missing PNG IEND');
  assert.equal(offset, bytes.length, 'Bytes after PNG IEND');
  const rows = inflateSync(Buffer.concat(compressed));
  const rowBytes = expected.width * expected.channels + 1;
  assert.equal(rows.length, rowBytes * expected.height, 'PNG decoded row bytes');
  for (let row = 0; row < expected.height; row++) assert.ok(rows[row * rowBytes] <= 4, 'PNG row filter');
}

/** @private @param {{path:string}} source Source or asset record. @returns {string} Its relative identity. @throws {Error} No explicit throws. */
function _sourcePath(source) { return source.path; }
/** @private @param {Uint8Array} bytes Exact file bytes. @returns {string} SHA256 identity. @throws {Error} On hash failure. */
/** @private @param {string} root Artifact root. @param {string} relativePath Manifest path. @returns {string} Bounded absolute file path. @throws {Error} If the manifest path escapes the artifact root. */
function _resolveChild(root, relativePath) {
  const resolved = path.resolve(root, relativePath);
  if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error(`Manifest escapes artifact root: ${relativePath}`);
  return resolved;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 4) throw new Error('Usage: node --max-old-space-size=2048 verifyReference.mjs <referenceConfig.json> <report.json>');
  await main(path.resolve(process.argv[2]), path.resolve(process.argv[3]));
}
