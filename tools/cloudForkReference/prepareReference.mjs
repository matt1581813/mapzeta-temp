import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** @typedef {{path:string, type:string, sha:string, size?:number}} TreeEntry Git tree entry with repository path and blob identity. */
/** @typedef {{commit:string, repository:string, outputRoot:string, metadataRoot:string, maxFileBytes:number, maxTotalBytes:number, files:string[], metadata:Array<{path:string,url:string,sha256:string,bytes:number}>, assets:Array<{path:string,url:string,sha256:string,bytes:number}>}} PrepareConfig Explicit source selection and network budget. */

/**
 * Read the explicit configuration and download only selected immutable source files.
 * Existing reference bytes must match their pinned Git blobs before they are reused.
 * @param {string} configPath Absolute JSON configuration path.
 * @returns {Promise<void>} Writes reference files, hashes and the cumulative transfer ledger.
 * @throws {Error} On an unpinned source, unsafe output path, HTTP failure, identity mismatch or budget excess.
 */
export async function main(configPath) {
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  if (!/^[a-f0-9]{40}$/.test(config.commit) || config.maxFileBytes > 67108864 || config.maxTotalBytes > 268435456) {
    throw new Error('Configuration must pin a commit and retain the task download limits.');
  }
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const outputRoot = path.resolve(projectRoot, config.outputRoot);
  const expectedRoot = path.join(projectRoot, 'artifacts/migration/cloudForkReference');
  if (outputRoot !== expectedRoot) throw new Error('Reference output must stay in the assigned artifact directory.');
  await mkdir(outputRoot, { recursive: true });
  const ledgerPath = path.join(outputRoot, 'transferLedger.json');
  let ledger;
  try { ledger = JSON.parse(await readFile(ledgerPath, 'utf8')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; ledger = { transferredBytes: 0, requests: [] }; }
  for (const item of config.metadata) {
    const bytes = await _obtainFile(_resolveChild(outputRoot, item.path), item.url, config, ledger, ledgerPath);
    if (bytes.length !== item.bytes) throw new Error(`Frozen metadata mismatch: ${item.path}`);
  }
  const metadataRoot = path.resolve(projectRoot, config.metadataRoot);
  const tree = JSON.parse(await readFile(path.join(metadataRoot, 'forkResolvedTree.json'), 'utf8'));
  const commit = JSON.parse(await readFile(path.join(metadataRoot, 'forkCommit.json'), 'utf8'));
  if (commit.sha !== config.commit || commit.commit.tree.sha !== tree.sha || tree.truncated) {
    throw new Error('Commit/tree metadata does not identify the complete pinned tree.');
  }
  const entries = new Map();
  for (const entry of tree.tree) entries.set(entry.path, entry);
  const manifest = { repository: config.repository, commit: config.commit, tree: tree.sha, files: [], assets: [] };
  for (const sourcePath of config.files) {
    const entry = entries.get(sourcePath);
    if (entry?.type !== 'blob') throw new Error(`Selected source is absent: ${sourcePath}`);
    const url = `https://raw.githubusercontent.com/${config.repository}/${config.commit}/${sourcePath}`;
    const destination = _resolveChild(outputRoot, `reference/${sourcePath}`);
    const bytes = await _obtainFile(destination, url, config, ledger, ledgerPath);
    if (bytes.length !== entry.size) throw new Error(`Git blob mismatch: ${sourcePath}`);
    manifest.files.push({ path: sourcePath, localPath: `reference/${sourcePath}`, url, bytes: bytes.length });
  }
  for (const asset of config.assets) {
    const destination = _resolveChild(outputRoot, `assets/${asset.path}`);
    const bytes = await _obtainFile(destination, asset.url, config, ledger, ledgerPath);
    if (bytes.length !== asset.bytes) throw new Error(`Frozen asset mismatch: ${asset.path}`);
    manifest.assets.push({ path: asset.path, localPath: `assets/${asset.path}`, url: asset.url, bytes: bytes.length });
  }
  await writeFile(path.join(outputRoot, 'sourceManifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(JSON.stringify({ sourceFiles: manifest.files.length, assets: manifest.assets.length, transferredBytes: ledger.transferredBytes }));
}

/**
 * Resolve one configured output file within the assigned reference root.
 * @private
 * @param {string} root Authorized artifact root.
 * @param {string} relativePath Relative repository or asset path.
 * @returns {string} Absolute child path.
 * @throws {Error} If configuration attempts to escape the assigned directory.
 */
function _resolveChild(root, relativePath) {
  const resolved = path.resolve(root, relativePath);
  if (!resolved.startsWith(`${root}${path.sep}`)) throw new Error(`Output path escapes artifact root: ${relativePath}`);
  return resolved;
}

/**
 * Reuse an existing source file or receive one bounded HTTP response without fallback.
 * @private
 * @param {string} destination File to preserve.
 * @param {string} url Public source URL.
 * @param {PrepareConfig} config File and cumulative transfer limits.
 * @param {{transferredBytes:number,requests:Array<{url:string,bytes:number,status:number}>}} ledger Cumulative task network ledger.
 * @param {string} ledgerPath Ledger file preserved after each response.
 * @returns {Promise<Buffer>} Exact received bytes.
 * @throws {Error} For disk, HTTP or task-budget failures.
 */
async function _obtainFile(destination, url, config, ledger, ledgerPath) {
  try { return await readFile(destination); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const parsed = new URL(url);
  if (!['raw.githubusercontent.com', 'media.githubusercontent.com', 'api.github.com'].includes(parsed.hostname)) {
    throw new Error(`Unapproved source host: ${parsed.hostname}`);
  }
  const response = await fetch(url, { headers: { 'User-Agent': 'MapZeta-cloud-reference' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}: ${url}`);
  const chunks = [];
  let length = 0;
  // Budget checks belong to this network input boundary, before materializing a full file.
  for await (const chunk of response.body) {
    length += chunk.byteLength;
    ledger.transferredBytes += chunk.byteLength;
    if (length > config.maxFileBytes || ledger.transferredBytes > config.maxTotalBytes) {
      ledger.requests.push({ url, bytes: length, status: response.status, error: 'budgetExceeded' });
      await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
      throw new Error(`Download budget exceeded: ${url}`);
    }
    chunks.push(chunk);
  }
  ledger.requests.push({ url, bytes: length, status: response.status });
  await writeFile(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
  const bytes = Buffer.concat(chunks, length);
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, bytes, { flag: 'wx' });
  return bytes;
}

/**
 * Hash exact source bytes for the retained manifest.
 * @private
 * @param {Uint8Array} bytes Original source content.
 * @returns {string} Lowercase SHA256 identity.
 * @throws {Error} If hashing fails.
 */

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node --max-old-space-size=2048 prepareReference.mjs <config.json>');
  await main(path.resolve(process.argv[2]));
}
