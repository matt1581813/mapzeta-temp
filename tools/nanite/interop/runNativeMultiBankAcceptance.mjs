import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat, readdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getHeapStatistics } from 'node:v8';
import { main as runResidency } from './runWebNativeMultiBank.mjs';
import { assertNativeMultiBankReport } from './assertNativeMultiBankReport.mjs';
const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const executeFile = promisify(execFile);

/** @private Hash bounded source/config evidence. */
function _sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @private Persist one task-owned JSON record, without overwriting old residency outputs. */
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
/** @private Query real physical display/NVIDIA load before a launch, and once after completion. */
async function _host() {
  const { stdout } = await executeFile(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'tools/gpuBuffers/poolNativePreflight.ps1',
      '-TaskPid',
      String(process.pid),
    ],
    { cwd: project, windowsHide: true, timeout: 30000, maxBuffer: 131072 }
  );
  return JSON.parse(stdout.replace(/^\uFEFF/, ''));
}
/** @private Bound evidence accounting to this exact new native task directory. */
async function _size(path) {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    total += entry.isDirectory() ? await _size(child) : (await stat(child)).size;
  }
  return total;
}
/** @private Verify source identities rather than rerunning old budgets or trusting a later-modified tree. */
async function _verify(files) {
  for (const file of files) {
    assert.equal(
      _sha(await readFile(resolve(project, file.path))),
      file.sha256,
      'Changed frozen source: ' + file.path
    );
  }
}

/** Prepare or run the two-BANK Nanite native gate once, then require the managed backing invariants.
 * @param {string} configPath Complete dedicated JSON config, with new output path and existing read-only fixtures.
 * @param {'prepare'|'run'} mode Explicit phase; prepare makes no browser/native call.
 * @returns {Promise<void>} Prepared source identity or retained original + managed acceptance results.
 * @throws {Error} Invalid config, previous execution, changed input, actual native/geometry/pixel/accounting failure.
 */
export async function main(configPath, mode) {
  assert.ok(mode === 'prepare' || mode === 'run');
  const configBytes = await readFile(resolve(project, configPath));
  const config = JSON.parse(configBytes);
  const out = resolve(config.outputDirectory);
  assert.equal(out, resolve(project, 'artifacts/migration/naniteMultiBank'));
  assert.equal(config.maximumBrowserRuns, 1);
  assert.equal(config.maximumPreparations, 1);
  assert.equal(config.requiredVendor, 'nvidia');
  assert.ok(config.timeoutMs > 0 && config.timeoutMs <= 240000);
  assert.ok(
    getHeapStatistics().heap_size_limit <= 2048 * 1024 * 1024,
    'Run Node with --max-old-space-size=2000 --max-semi-space-size=16 for a total V8 heap limit of 2048 MiB'
  );
  const task = resolve(project, config.taskDirectory);
  const claim = resolve(task, 'nativeLaunch.json');
  const statePath = resolve(task, 'nativeResult.json');
  const preparedPath = resolve(task, 'nativePrepared.json');
  await assert.rejects(readFile(claim), { code: 'ENOENT' });
  if (mode === 'prepare') {
    await assert.rejects(readFile(preparedPath), { code: 'ENOENT' });
    await mkdir(out);
    const existing = JSON.parse(await readFile(resolve(project, config.sourceClosureFile), 'utf8'));
    await _verify(existing);
    const paths = new Set([
      ...existing.map((file) => file.path),
      configPath,
      'tools/nanite/interop/runNativeMultiBankAcceptance.mjs',
      'tools/nanite/interop/assertNativeMultiBankReport.mjs',
      'tools/gpuBuffers/poolNativePreflight.ps1',
      'tools/nanite/interop/runWebNativeMultiBank.mjs',
      'tools/nanite/interop/readPreparedGlbOracle.mjs',
      'tools/nanite/interop/compareNativeGeometry.mjs',
      'package.json',
      'package-lock.json',
    ]);
    const files = [];
    for (const path of paths) {
      const bytes = await readFile(resolve(project, path));
      files.push({ path, sha256: _sha(bytes) });
      const target = resolve(out, 'source', path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, bytes, { flag: 'wx' });
    }
    const directory = JSON.parse(await readFile(config.directoryFixture, 'utf8'));
    const detail = directory.pages[1];
    const expectedBytes = 2 * ((detail.vertexCount + 17) * 24 + (detail.triangleCount * 3 + 21) * 4);
    assert.ok(expectedBytes > 0 && expectedBytes <= 2 * 1024 * 1024);
    const inputs = [];
    for (const path of [
      resolve(config.encodedDirectory, 'manifest.json'),
      resolve(config.sidecarDirectory, 'manifest.json'),
      config.directoryFixture,
      resolve(config.baselineDirectory, 'attempt1/results.json'),
    ]) {
      const bytes = await readFile(path);
      inputs.push({ path, sha256: _sha(bytes) });
    }
    // Original GLB loader reads bounded accessor ranges rather than the entire132MB file; it records those actual hashes itself.
    const glb = await stat(config.sourceOracle.file);
    const prepared = {
      files,
      inputs,
      expectedBytes,
      configSha256: _sha(configBytes),
      browserSha256: _sha(await readFile(config.browserExecutable)),
      oracleStat: { size: glb.size, mtimeMs: glb.mtimeMs },
    };
    await _json(preparedPath, prepared);
    await _json(resolve(out, 'prepared.json'), prepared);
    console.log(JSON.stringify({ prepared: true, sources: files.length, expectedBytes, browserLaunches: 0 }));
    return;
  }
  const prepared = JSON.parse(await readFile(preparedPath, 'utf8'));
  assert.equal(_sha(configBytes), prepared.configSha256);
  await _verify(prepared.files);
  await _verify(prepared.inputs);
  assert.equal(_sha(await readFile(config.browserExecutable)), prepared.browserSha256);
  const oracleStat = await stat(config.sourceOracle.file);
  assert.equal(oracleStat.size, prepared.oracleStat.size);
  assert.equal(oracleStat.mtimeMs, prepared.oracleStat.mtimeMs);
  const before = await _host();
  await _json(resolve(out, 'hostBefore.json'), before);
  if (before.status !== 'ready') {
    await _json(statePath, { status: before.status, browserLaunches: 0 });
    console.log('No native launch: ' + before.status);
    return;
  }
  const runtimeConfig = { ...config, width: before.monitor.width, height: before.monitor.height };
  const runtimePath = resolve(out, 'runtimeConfig.json');
  await _json(runtimePath, runtimeConfig);
  await writeFile(
    claim,
    JSON.stringify({
      pid: process.pid,
      started: new Date().toISOString(),
      browserBudgetConsumed: 1,
      configSha256: _sha(configBytes),
    }),
    { flag: 'wx' }
  );
  const summary = {
    status: 'running',
    started: new Date().toISOString(),
    pid: process.pid,
    errors: [],
    scope:
      'Nanite two-physical-BANK references, draw identities and bounded residency functionality; not performance or ordinary Viewer',
  };
  await _json(statePath, summary);
  let failure;
  try {
    console.log('Running isolated two-BANK native residency/geometry/pixel gate once.');
    await runResidency(runtimePath);
    const report = JSON.parse(await readFile(resolve(out, 'attempt1/results.json'), 'utf8'));
    summary.accounting = assertNativeMultiBankReport(report, prepared.expectedBytes);
    summary.pixels = report.pixels;
    summary.numeric = report.runs[0].numeric;
    summary.historicalDifference = report.runs[0].historicalDifference;
    summary.adapters = report.runs.map((row) => row.started.adapter);
    await _verify(prepared.files);
    await _verify(prepared.inputs);
    summary.status = 'passed';
  } catch (error) {
    failure = error;
    summary.status = 'failed';
    summary.failure = String(error.stack ?? error).slice(0, 8192);
  } finally {
    try {
      await _json(resolve(out, 'hostAfter.json'), await _host());
      summary.retainedBytes = await _size(out);
      assert.ok(summary.retainedBytes < config.maximumEvidenceBytes, 'Evidence size limit exceeded');
    } catch (error) {
      summary.errors.push(String(error));
      summary.status = 'failed';
      failure ??= error;
    }
    summary.finished = new Date().toISOString();
    await _json(resolve(out, 'managedResults.json'), summary);
    await _json(statePath, summary);
    console.log('Managed gate ' + summary.status + ': ' + out);
  }
  if (failure) {
    throw failure;
  }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await main(process.argv[2], process.argv[3]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
