import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, stat, writeFile, copyFile } from 'node:fs/promises';
import { resolve, relative, dirname, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { projectRoot, readProjectConfig, startServer, closeServer } from '../projectTools.mjs';

const caseIds = ['A.cross-bank', 'B.pin-and-reuse', 'C.range-dynamic-padding', 'D.native-validation', 'E.retirement-recovery',
  'F.submit-boundaries', 'G.stable-eight-frames', 'H.actual-device-loss', 'I.second-backend-recovery'];

/**
 * Reject an already claimed/consumed native budget; a busy-GPU preflight may be explicitly retried without browser consumption.
 * @param {{status:string,browserLaunches:number}} state Durable native execution state.
 * @returns {void} The caller may continue only for an unconsumed not-run/waiting state.
 * @throws {Error} A prior native launch/terminal/claimed run exists.
 */
export function assertRunAvailable(state) {
  assert.equal(state.browserLaunches, 0, 'Browser launch budget is already consumed.');
  assert.ok(['not-run', 'waiting-for-gpu', 'task-already-running'].includes(state.status), `Native task is already claimed or terminal: ${state.status}`);
}

/**
 * Verify the full native evidence contract before publishing a passed host result.
 * @param {object} actual Bounded report returned by the actual Worker, containing cases/native/errors/final/device evidence.
 * @param {object} budget Frozen per-session limits from the checked-in configuration.
 * @returns {void} Every required case and exact GPU result passed.
 * @throws {Error} Missing, malformed, failed or over-budget native evidence.
 */
export function assertNativeResult(actual, budget) {
  assert.equal(actual.status, 'passed'); assert.deepEqual(actual.errors, []); assert.equal(actual.failure, '');
  assert.deepEqual(actual.cases.map(row => row.id), caseIds);
  for (const row of actual.cases) { assert.equal(row.status, 'passed', row.id); assert.ok(Number.isInteger(row.submits) && row.submits >= 0 && row.submits <= budget.submitsPerScenario); }
  assert.ok(actual.cases.length <= budget.scenarios);
  const [a, b, c, d, e, f, g, h, i] = actual.cases.map(row => row.details);
  assert.deepEqual(a.values, [17, 31, 59]); assert.equal(a.distinctBuffers, true); assert.equal(a.nonzeroDataOffset, true);
  for (const key of ['pinFreeRejected', 'staleRejected', 'generationChanged', 'sameAddress']) assert.equal(b[key], true, key);
  assert.equal(b.oldValue, 31); assert.equal(b.newValue, 77);
  assert.equal(c.value, 0x13579bdf); assert.ok(c.staticOffset > 0 && c.dynamicOffset > 0); assert.equal(c.paddingDataBytes, 1);
  assert.equal(c.overAllocationRejected, true); assert.equal(c.overDeviceRejected, true);
  assert.equal(d.nativeValidationError, true); assert.equal(d.errorName, 'GPUValidationError'); assert.equal(actual.expectedValidation.length, 1);
  assert.equal(e.oldValue, 123); assert.equal(e.recoveredValue, 151);
  for (const key of ['retiringCharged', 'logicalRetired', 'settledZero', 'differentParent']) assert.equal(e[key], true, key);
  assert.equal(f.preSubmitCaught, true); assert.equal(f.postSubmitCaught, true); assert.equal(f.abortLedgerZero, true);
  assert.equal(f.serialAfterAbort, f.serialBefore); assert.equal(f.serialAfterPost, f.serialBefore + 1); assert.equal(f.recoveryValue, 177);
  assert.deepEqual(g.values, [178, 179, 180, 181, 182, 183, 184, 185]);
  for (const key of ['frames', 'submitsDelta', 'serialDelta', 'encodersDelta']) assert.equal(g[key], 8, key);
  for (const key of ['newBuffers', 'newBanks', 'newGroups', 'newPipelines', 'newCompletionWaits']) assert.equal(g[key], 0, key);
  assert.equal(h.reason, 'destroyed'); assert.equal(h.actualLost, true); assert.equal(h.oldCreationRejected, true); assert.equal(h.oldBindingRejected, true);
  assert.equal(h.poolLedgerZero, true); assert.equal(h.managerLedgerZero, true); assert.equal(h.registryCount, 0);
  assert.equal(i.value, 200); assert.equal(i.finalZero, true); assert.equal(i.renderFrames, 1); assert.equal(i.vendorNvidia, true);
  assert.equal(actual.devices.length, 2); assert.ok(actual.devices.length <= budget.devices);
  for (const device of actual.devices) {
    assert.equal(device.adapter.vendor.toLowerCase(), 'nvidia'); assert.equal(/software|swiftshader|warp/i.test(JSON.stringify(device.adapter)), false);
    assert.ok(['complete', 'unsupported'].includes(device.externalImageCopyWarmup.status), 'Product initialization warmup evidence is absent or failed.');
  }
  assert.equal(actual.native.bankCreates, 7); assert.ok(actual.native.bankCreates <= budget.cumulativePoolBanks);
  assert.ok(actual.native.bankPeak <= budget.livePoolBanks); assert.ok(actual.native.extraBytes <= budget.extraBufferBytes);
  assert.equal(actual.native.submits, 17); assert.ok(actual.native.submits <= budget.totalSubmits);
  assert.equal(actual.cases.reduce((sum, row) => sum + row.submits, 0), actual.native.submits);
  assert.equal(actual.native.initializationSubmits, 0); assert.equal(actual.native.completionWaits, 0);
  assert.equal(actual.native.bankLive, 0); assert.equal(actual.native.extraLiveBytes, 0);
  assert.equal(actual.maps, 10); assert.equal(actual.raf, 18);
  assert.equal(actual.losses.length, 2); for (const loss of actual.losses) { assert.equal(loss.expected, true); assert.equal(loss.reason, 'destroyed'); }
  assert.deepEqual(actual.final, { bankLive: 0, extraLiveBytes: 0, devices: 2, cases: 9 });
  assert.equal(actual.page.devicePixelRatio, 1);
}

/** @private @param value Bytes/string to identify. @returns {string} SHA-256 hex. */
function _sha(value) { return createHash('sha256').update(value).digest('hex'); }

/** @private @param path Exact JSON path. @returns {Promise<object|undefined>} Parsed data or undefined only for ENOENT. @throws Other file/JSON errors. */
async function _optionalJson(path) { try { return JSON.parse(await readFile(path, 'utf8')); } catch (error) { if (error.code === 'ENOENT') return undefined; throw error; } }

/** @private @param path Exact evidence path. @param value Serializable bounded record. @returns {Promise<void>} Retained UTF-8 JSON. */
async function _json(path, value) { await writeFile(path, `${JSON.stringify(value, null, 2)}\n`); }

/** @private @param path Task-owned evidence directory. @returns {Promise<number>} Actual retained file bytes without traversing unrelated roots. */
async function _directoryBytes(path) {
  let entries; try { entries = await readdir(path, { withFileTypes: true }); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  let bytes = 0;
  for (const entry of entries) { const child = resolve(path, entry.name); if (entry.isDirectory()) bytes += await _directoryBytes(child); else if (entry.isFile()) bytes += (await stat(child)).size; }
  return bytes;
}

/** @private @param path Known project-relative path. @returns {string} Its checked workspace path. @throws Error for an unexpected escaping closure/config path. */
function _workspacePath(path) {
  const absolute = resolve(projectRoot, path), child = relative(projectRoot, absolute);
  assert.ok(child !== '..' && !child.startsWith(`..${sep}`) && !isAbsolute(child), `Path escapes workspace: ${path}`);
  return absolute;
}

/** @private @param config Actual tool config. @returns {void} Frozen upper limits and intended output roots are valid. @throws Error for malformed/expanded budgets. */
function _validateConfig(config) {
  assert.equal(config.taskId, '2026-11-15/buffer-pool-native');
  assert.equal(config.taskDirectory, '.ai/subagents_tasks/2026-11-15/buffer-pool-native');
  assert.equal(config.artifactDirectory, 'artifacts/migration/gpuBufferPoolNative');
  assert.equal(config.buildDirectory, '.tmp/.build/browserTests/gpuBufferPoolNative');
  assert.equal(config.profileDirectory, '.tmp/.build/gpuBufferPoolNative/profiles');
  assert.equal(typeof config.headless, 'boolean'); assert.equal(typeof config.browserExecutable, 'string');
  assert.ok(Number.isInteger(config.deadlineMs) && config.deadlineMs > 0 && config.deadlineMs <= 300000);
  const maxima = { browserLaunches: 1, devices: 2, scenarios: 10, submitsPerScenario: 8, totalSubmits: 80, livePoolBanks: 2,
    cumulativePoolBanks: 8, bankBytes: 65536, extraBufferBytes: 65536, singleExtraBufferBytes: 16384, evidenceBytes: 16777216 };
  for (const [key, maximum] of Object.entries(maxima)) assert.ok(Number.isInteger(config.budget[key]) && config.budget[key] > 0 && config.budget[key] <= maximum, `Invalid budget ${key}`);
  for (const field of ['authorizationFile', 'budgetStateFile', 'exclusiveFile']) assert.equal(dirname(_workspacePath(config[field])), _workspacePath(config.taskDirectory));
}

/**
 * @private Compile only the real source closure; preserve all inputs/output and create disabled execution authorization.
 * @param config Checked finite config. @param configPath Its actual project-relative/absolute source path.
 * @returns {Promise<object>} Complete prepared manifest, without opening browser/GPU or sampling native work.
 */
async function _prepare(config, configPath) {
  const state = await _optionalJson(_workspacePath(config.budgetStateFile)) ?? { status: 'not-run', browserLaunches: 0 };
  assertRunAvailable(state);
  assert.equal(await _optionalJson(_workspacePath(config.exclusiveFile)), undefined, 'An execution claim already exists.');
  const authorization = await _optionalJson(_workspacePath(config.authorizationFile));
  assert.notEqual(authorization?.authorized, true, 'An authorized closure cannot be silently replaced by prepare.');
  const built = await build({ absWorkingDir: projectRoot, entryPoints: { sceneWorker: 'tests/browser/gpuBufferPoolNative/sceneWorker.ts' },
    outdir: config.buildDirectory, bundle: true, platform: 'browser', format: 'esm', target: 'es2022', metafile: true, loader: { '.wgsl': 'text' } });
  const paths = new Set([...Object.keys(built.metafile.inputs), ...Object.keys(built.metafile.outputs),
    relative(projectRoot, resolve(projectRoot, configPath)).replaceAll('\\', '/'),
    'tools/gpuBuffers/runPoolNativeAcceptance.mjs', 'tools/gpuBuffers/poolNativePreflight.ps1', 'tools/gpuBuffers/poolNativeDriver.test.mjs',
    'tests/browser/gpuBufferPoolNative/index.html', 'tools/projectTools.mjs', 'package.json', 'package-lock.json',
    'tsconfig.base.json', 'tsconfig.tests.json', 'node_modules/esbuild/package.json', 'node_modules/playwright-core/package.json', 'node_modules/typescript/package.json']);
  const files = [];
  for (const path of [...paths].sort()) { const bytes = await readFile(_workspacePath(path)); files.push({ path, sha256: _sha(bytes), bytes: bytes.length }); }
  const closureSha256 = _sha(JSON.stringify(files.map(({ path, sha256 }) => ({ path, sha256 }))));
  const runId = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-prepare`;
  const output = _workspacePath(`${config.artifactDirectory}/${runId}`);
  const manifest = { schema: 1, taskId: config.taskId, preparedAt: new Date().toISOString(), node: process.version, headless: config.headless,
    closureSha256, files, metafile: built.metafile, scope: 'Prepared only; no browser/native execution', browserExecutable: config.browserExecutable,
    browserExecutableSha256: _sha(await readFile(config.browserExecutable)), budget: config.budget };
  const retainedBytes = await _directoryBytes(_workspacePath(config.artifactDirectory));
  assert.ok(retainedBytes + files.reduce((sum, file) => sum + file.bytes, 0) + Buffer.byteLength(JSON.stringify(manifest, null, 2))
    <= config.budget.evidenceBytes - 2 * 1024 * 1024, 'Prepared closure leaves insufficient bounded space for native evidence.');
  await mkdir(output, { recursive: true });
  for (const file of files) { const target = resolve(output, 'closure', file.path); await mkdir(dirname(target), { recursive: true }); await copyFile(_workspacePath(file.path), target); }
  const manifestPath = relative(projectRoot, resolve(output, 'manifest.json')).replaceAll('\\', '/');
  await _json(resolve(output, 'manifest.json'), manifest);
  await _json(_workspacePath(config.authorizationFile), { authorized: false, closureSha256, manifestPath, reviewedBy: null,
    instruction: 'Main reviewer must explicitly set authorized=true for exactly this closure after reading the complete new test/driver. Never change frozen config to grant authorization.' });
  if (await _optionalJson(_workspacePath(config.budgetStateFile)) === undefined) await _json(_workspacePath(config.budgetStateFile), state);
  process.stdout.write(`Prepared only: ${manifestPath}\nClosure SHA-256: ${closureSha256}\nBrowser launches: 0\n`);
  return { manifestPath, closureSha256, files: files.length, bytes: files.reduce((sum, file) => sum + file.bytes, 0), browserLaunches: 0 };
}

/** @private @param config Checked finite config. @param runId Current execution marker. @returns {Promise<object>} Fresh actual physical display/NVIDIA/process evidence. @throws Native query/JSON/timeout failures. */
function _preflight(config, runId) {
  return new Promise((resolveQuery, rejectQuery) => {
    const child = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', _workspacePath('tools/gpuBuffers/poolNativePreflight.ps1'),
      '-TaskPid', String(process.pid), '-RunId', runId], { cwd: projectRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    /** Only the owned short-lived query process is terminated on a bounded query timeout. */
    const watchdog = setTimeout(() => { child.kill(); }, Math.min(30000, config.deadlineMs));
    /** Bound native query diagnostics; unexpected large output fails instead of filling evidence storage. */
    child.stdout.on('data', bytes => { stdout += bytes.toString(); if (stdout.length > 131072) child.kill(); });
    /** Preserve native query stderr. */
    child.stderr.on('data', bytes => { stderr += bytes.toString(); if (stderr.length > 131072) child.kill(); });
    child.once('error', error => { clearTimeout(watchdog); rejectQuery(error); });
    /** Native completion is the query boundary, with no background wait-for-GPU loop. */
    child.once('exit', code => { clearTimeout(watchdog); if (code !== 0) rejectQuery(new Error(`Preflight failed (${code}): ${stderr.slice(0, 8192)}`));
      else { try { resolveQuery(JSON.parse(stdout.replace(/^\uFEFF/, '').trim())); } catch (error) { rejectQuery(error); } } });
  });
}

/** @private @param manifest Prepared source/output identity. @returns {Promise<void>} Every frozen byte still matches before browser launch. */
async function _verifyClosure(manifest) {
  for (const file of manifest.files) assert.equal(_sha(await readFile(_workspacePath(file.path))), file.sha256, `Frozen closure changed: ${file.path}`);
  assert.equal(_sha(JSON.stringify(manifest.files.map(({ path, sha256 }) => ({ path, sha256 })))), manifest.closureSha256, 'Manifest identity is inconsistent.');
  assert.equal(_sha(await readFile(manifest.browserExecutable)), manifest.browserExecutableSha256, 'Prepared browser executable changed.');
}

/** @private @param config Frozen bounded config. @returns {Promise<object>} Actual native result or unconsumed waiting preflight. @throws Native/host/assertion failure after preserving terminal state. */
async function _run(config) {
  const statePath = _workspacePath(config.budgetStateFile), authorization = await _optionalJson(_workspacePath(config.authorizationFile));
  assert.equal(authorization?.authorized, true, 'Native execution requires main-review authorization for a concrete closure SHA.');
  const manifest = await _optionalJson(_workspacePath(authorization.manifestPath));
  assert.equal(manifest?.closureSha256, authorization.closureSha256, 'Authorization does not bind this prepared closure.');
  assertRunAvailable(await _optionalJson(statePath) ?? { status: 'not-run', browserLaunches: 0 });
  assert.equal(await _optionalJson(_workspacePath(config.exclusiveFile)), undefined, 'Execution claim already exists; never auto-rerun.');
  await _verifyClosure(manifest);
  const runId = `${new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-')}-native`, output = _workspacePath(`${config.artifactDirectory}/${runId}`);
  await mkdir(output, { recursive: true });
  let before;
  try { before = await _preflight(config, runId); await _json(resolve(output, 'hostBefore.json'), before); }
  catch (error) {
    const failed = { status: 'failed', phase: 'preflight', browserLaunches: 0, nodePid: process.pid, finishedAt: new Date().toISOString(),
      closureSha256: manifest.closureSha256, failure: (error.stack ?? String(error)).slice(0, 8192), output };
    await _json(resolve(output, 'results.json'), failed); await _json(statePath, failed); throw error;
  }
  assert.ok(before.monitor.width > 0 && before.monitor.height > 0 && before.gpu.deviceId);
  if (before.status !== 'ready') {
    assert.ok(['waiting-for-gpu', 'task-already-running'].includes(before.status));
    const waiting = { status: before.status, browserLaunches: 0, nodePid: process.pid, updatedAt: new Date().toISOString(), output };
    await _json(statePath, waiting); await _json(resolve(output, 'results.json'), waiting);
    process.stdout.write(`${waiting.status}; browser budget unconsumed. No background retry.\n`); return waiting;
  }
  await writeFile(_workspacePath(config.exclusiveFile), `${JSON.stringify({ runId, nodePid: process.pid, claimedAt: new Date().toISOString(), closureSha256: manifest.closureSha256 })}\n`, { flag: 'wx' });
  const record = { status: 'launching', runId, nodePid: process.pid, browserLaunches: 1, closureSha256: manifest.closureSha256,
    manifestPath: authorization.manifestPath, startedAt: new Date().toISOString(), output, errors: [], actual: undefined };
  await _json(statePath, record);
  let host, context, watchdog, expired = false, closing = false, failure;
  const started = Date.now();
  try {
    process.stdout.write(`[PoolGate] launching one isolated browser; frozen closure ${manifest.closureSha256}\n`);
    /** One host deadline closes only this task's own browser context. */
    watchdog = setTimeout(() => { expired = true; if (context !== undefined) void context.close(); }, config.deadlineMs);
    host = await startServer('127.0.0.1', 0);
    context = await chromium.launchPersistentContext(_workspacePath(`${config.profileDirectory}/${runId}`), { executablePath: config.browserExecutable,
      headless: config.headless, viewport: { width: before.monitor.width, height: before.monitor.height }, deviceScaleFactor: 1,
      args: [`--pool-native-run=${runId}`], timeout: Math.min(60000, config.deadlineMs) });
    record.status = 'running'; await _json(statePath, record);
    const page = context.pages()[0] ?? await context.newPage();
    /** Unexpected page/browser events remain failures; own finally-close is explicitly distinguished. */
    context.on('close', () => { if (!closing && !expired) record.errors.push('Unexpected browser context close.'); });
    page.on('pageerror', error => { if (record.errors.length < 16) record.errors.push(`Page: ${error.message.slice(0, 2048)}`); });
    page.on('console', message => { if (message.type() === 'error' && record.errors.length < 16) record.errors.push(`Console: ${message.text().slice(0, 2048)}`);
      else if (message.text().startsWith('[PoolGate]')) process.stdout.write(`${message.text().slice(0, 256)}\n`); });
    await page.goto(`${host.url}/tests/browser/gpuBufferPoolNative/index.html`, { timeout: Math.min(60000, config.deadlineMs) });
    record.actual = await page.evaluate(async options => await window.runPoolGate(options), {
      width: before.monitor.width, height: before.monitor.height, deviceId: before.gpu.deviceId, budget: config.budget });
    assertNativeResult(record.actual, config.budget); assert.deepEqual(record.errors, []);
    await _verifyClosure(manifest);
    assert.equal(record.actual.page.width, before.monitor.width); assert.equal(record.actual.page.height, before.monitor.height);
    record.status = 'passed';
  } catch (error) { failure = error; record.status = expired ? 'timeout' : 'failed'; record.failure = (error.stack ?? String(error)).slice(0, 8192); }
  finally {
    if (watchdog !== undefined) clearTimeout(watchdog);
    closing = true;
    if (context !== undefined) { try { await context.close(); } catch (error) { record.errors.push(`Browser cleanup: ${String(error).slice(0, 2048)}`); record.status = expired ? 'timeout' : 'failed'; failure ??= error; } }
    if (host !== undefined) { try { await closeServer(host.server); } catch (error) { record.errors.push(`Server cleanup: ${String(error).slice(0, 2048)}`); record.status = expired ? 'timeout' : 'failed'; failure ??= error; } }
    try { await _json(resolve(output, 'hostAfter.json'), await _preflight(config, runId)); } catch (error) { record.errors.push(`Postflight: ${String(error).slice(0, 2048)}`); record.status = 'failed'; failure ??= error; }
    // Events can arrive after the early result assertion while browser close is still draining.
    if (record.errors.length !== 0) { record.status = expired ? 'timeout' : 'failed'; failure ??= new Error('Unexpected host errors survived final cleanup.'); }
    record.finishedAt = new Date().toISOString(); record.wallMs = Date.now() - started;
    const retained = await _directoryBytes(_workspacePath(config.artifactDirectory));
    if (retained + Buffer.byteLength(JSON.stringify(record, null, 2)) >= config.budget.evidenceBytes) {
      record.status = expired ? 'timeout' : 'failed';
      record.failure ??= 'Native evidence byte budget exceeded.';
      failure ??= new Error('Native evidence byte budget exceeded.');
      const compact = { status: record.status, runId, nodePid: process.pid, browserLaunches: 1, closureSha256: record.closureSha256,
        finishedAt: record.finishedAt, wallMs: record.wallMs, failure: record.failure, errors: record.errors, retainedBytes: retained,
        rawEvidenceOmitted: 'Full result would exceed the frozen retained-artifact byte budget.' };
      await _json(statePath, compact);
      if (retained + Buffer.byteLength(JSON.stringify(compact, null, 2)) < config.budget.evidenceBytes) await _json(resolve(output, 'results.json'), compact);
    } else { await _json(resolve(output, 'results.json'), record); await _json(statePath, record); }
    process.stdout.write(`[PoolGate] ${record.status}: ${resolve(output, 'results.json')}\n`);
  }
  if (failure !== undefined || record.status !== 'passed') throw failure ?? new Error(`Native gate ended ${record.status}`);
  return record;
}

/**
 * Prepare a frozen real-source test closure, or execute exactly one explicitly reviewed native gate.
 * @param {string} configPath Complete checked-in finite configuration path.
 * @param {'prepare'|'run'} mode Explicit operation; omitted/unknown modes never launch a browser.
 * @returns {Promise<object>} Prepared identity, waiting state or preserved actual native report.
 * @throws {Error} Configuration, closure, budget, native or assertion failure.
 */
export async function main(configPath, mode) {
  assert.ok(mode === 'prepare' || mode === 'run', 'Mode must be explicitly prepare or run.');
  const config = await readProjectConfig(configPath); _validateConfig(config);
  return mode === 'prepare' ? await _prepare(config, configPath) : await _run(config);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { assert.equal(process.argv.length, 4, 'Usage: node --max-old-space-size=2048 tools/gpuBuffers/runPoolNativeAcceptance.mjs tools/gpuBuffers/poolNativeConfig.json prepare|run'); await main(process.argv[2], process.argv[3]); }
  catch (error) { console.error(error); process.exitCode = 1; }
}
