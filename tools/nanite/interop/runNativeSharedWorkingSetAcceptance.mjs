import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat, statfs, readdir, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { getHeapStatistics } from 'node:v8';
import { freemem } from 'node:os';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { readPreparedGlbOracle } from './readPreparedGlbOracle.mjs';
import { compareNativeGeometry } from './compareNativeGeometry.mjs';
import {
  assertStableWorkingSet,
  assertNativeSharedWorkingSetReport,
} from './assertNativeSharedWorkingSetReport.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const executeFile = promisify(execFile);
/** @private Hash exact bounded source/input bytes. */
function _sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @private Persist task evidence; callers claim a fresh output directory first. */
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
/** @private Inspect physical display/load and reject competing runs before consuming the single native budget. */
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
  const host = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  const { stdout: processes } = await executeFile(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      "@(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'node.exe' -and $_.CommandLine -match 'runNativeSharedWorkingSetAcceptance.mjs.+run' } | Select-Object -ExpandProperty ProcessId) | ConvertTo-Json -Compress",
    ],
    { windowsHide: true, timeout: 30000, maxBuffer: 32768 }
  );
  const parsed = processes.trim() ? JSON.parse(processes) : [];
  host.otherSharedRuns = (Array.isArray(parsed) ? parsed : [parsed]).filter((pid) => pid !== process.pid);
  host.freeRamBytes = freemem();
  const disk = await statfs(project);
  host.freeDiskBytes = disk.bavail * disk.bsize;
  if (host.otherSharedRuns.length) {
    host.status = 'task-already-running';
  }
  if (host.freeRamBytes < 4 * 1024 ** 3) {
    host.status = 'waiting-for-memory';
  }
  if (host.freeDiskBytes < 512 * 1024 ** 2) {
    host.status = 'waiting-for-disk';
  }
  return host;
}
/** @private Sum this new evidence directory only. */
async function _size(path) {
  let bytes = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, entry.name);
    bytes += entry.isDirectory() ? await _size(child) : (await stat(child)).size;
  }
  return bytes;
}
/** @private Verify the actual frozen dependency/input set. */
async function _verify(files) {
  for (const file of files) {
    assert.equal(
      _sha(await readFile(resolve(project, file.path))),
      file.sha256,
      'Changed frozen input: ' + file.path
    );
  }
}
/** @private Capture both real components, including bounded original-GLB accessor reads. */
async function _data(config) {
  const manifestBytes = await readFile(resolve(config.encodedDirectory, 'manifest.json'));
  const manifest = JSON.parse(manifestBytes);
  const sidecars = JSON.parse(await readFile(resolve(config.sidecarDirectory, 'manifest.json'), 'utf8'));
  assert.equal(sidecars.baseManifestSHA256, _sha(manifestBytes));
  const rows = [];
  for (const id of config.resources) {
    const resource = manifest.resources.find((row) => row.id === id);
    const mesh = manifest.meshes.find((row) => row.root === resource.rootBlock);
    const root = manifest.blocks.find((row) => row.id === resource.rootBlock);
    const stream = manifest.blocks.find((row) => row.id === resource.streamBlock);
    const directory = sidecars.resources.find((row) => row.resource === id);
    assert.equal(stream.segments.length, 1);
    const segment = stream.segments[0];
    const container = manifest.containers.find((row) => row.file === stream.file);
    const directorySource = await readFile(resolve(config.sidecarDirectory, id + '.lod.json'));
    const decoded = JSON.parse(directorySource);
    const rootBytes = await readFile(resolve(config.encodedDirectory, root.file));
    const directoryBytes = await readFile(resolve(config.sidecarDirectory, directory.file));
    const detail = Buffer.alloc(segment.storedByteLength);
    const file = await open(resolve(config.encodedDirectory, stream.file), 'r');
    try {
      assert.equal(
        (await file.read(detail, 0, detail.length, segment.storedByteOffset)).bytesRead,
        detail.length
      );
    } finally {
      await file.close();
    }
    const oracle = await readPreparedGlbOracle(config.sourceOracle, mesh.sourceMesh.split('.').at(-1));
    assert.equal(rootBytes.length, root.storedByteLength);
    assert.equal(directoryBytes.length, directory.storedByteLength);
    const text = JSON.stringify(decoded);
    const padded = Buffer.from(text + ' '.repeat((4 - (Buffer.byteLength(text) % 4)) % 4));
    assert.equal(_sha(padded), directory.sha256);
    const url = '/case/' + id;
    rows.push({
      input: {
        id,
        center: mesh.boundsOrigin,
        radius: mesh.boundsRadius,
        color: mesh.color,
        doubleSided: mesh.twoSided,
        positionPrecision: mesh.positionPrecision,
        vertices: decoded.vertexCount,
        indices: decoded.indexCount,
        bankVertices: decoded.pages[1].vertexCount + 17,
        bankIndices: decoded.pages[1].triangleCount * 3 + 21,
        open: {
          action: 'open',
          directory: {
            url: url + '/directory',
            byteLength: directory.byteLength,
            storedByteLength: directory.storedByteLength,
            sha256: directory.sha256,
            crc32: directory.crc32,
          },
          geometry: {
            root: {
              url: url + '/root',
              byteLength: root.byteLength,
              storedByteLength: root.storedByteLength,
              sha256: root.sha256,
              crc32: root.crc32,
            },
            details: [
              {
                url: url + '/details',
                pageIndex: segment.pageIndex,
                byteLength: segment.byteLength,
                paddedByteLength: segment.paddedByteLength,
                storedByteLength: segment.storedByteLength,
                storedByteOffset: segment.storedByteOffset,
                sha256: segment.sha256,
                crc32: segment.crc32,
                dependencyPageIndices: segment.dependencyPageIndices,
                containerByteLength: container.byteLength,
              },
            ],
            pageCount: 2,
            cut: 'root',
          },
        },
      },
      identity: { root, directory, segment, oracle: oracle.identity },
      assets: {
        root: rootBytes,
        directory: directoryBytes,
        details: detail,
        positions: oracle.positions,
        indices: oracle.indices,
        tangents: oracle.tangents,
      },
    });
  }
  return rows;
}
/** @private Preserve exact comparison with bounded failure text. */
function _exact(actual, expected) {
  for (const key of ['positions', 'normals', 'indices']) {
    assert.equal(actual[key].length, expected[key].length);
    for (let i = 0; i < actual[key].length; i++) {
      if (actual[key][i] !== expected[key][i]) {
        throw new Error(`Same-device ${key} mismatch at ${i}: ${actual[key][i]} vs ${expected[key][i]}`);
      }
    }
  }
}
/** @private Compare saved actual compositor images; canvas2d only decodes the saved PNGs. */
async function _pixels(page, a, b) {
  return page.evaluate(
    async ({ a, b }) => {
      const rows = [];
      for (const bytes of [a, b]) {
        const img = new Image();
        img.src = 'data:image/png;base64,' + bytes;
        await img.decode();
        const canvas = document.createElement('canvas');
        canvas.width = img.width;
        canvas.height = img.height;
        const context = canvas.getContext('2d');
        context.drawImage(img, 0, 0);
        rows.push(context.getImageData(0, 0, canvas.width, canvas.height));
      }
      let maximum = 0;
      let different = 0;
      let foreground = 0;
      for (let i = 0; i < rows[0].data.length; i++) {
        const delta = Math.abs(rows[0].data[i] - rows[1].data[i]);
        maximum = Math.max(maximum, delta);
        if (delta > 2) {
          different++;
        }
        if (i % 4 === 0 && rows[0].data[i] > 40 && rows[0].data[i + 1] > 40 && rows[0].data[i + 2] > 40) {
          foreground++;
        }
      }
      return { width: rows[0].width, height: rows[0].height, maximum, different, foreground };
    },
    { a, b }
  );
}
/** @private One bounded browser; save partial results after every externally visible phase. */
async function _run(config, prepared, out) {
  const cases = JSON.parse(await readFile(resolve(out, 'cases.json'), 'utf8'));
  const report = {
    status: 'running',
    scope:
      'Two real native components/three fixed BANKs/shared working-set lifecycle; no Viewer/HDR/TAA/FPS claim',
    config,
    runs: [],
    errors: [],
    http: [],
  };
  let browser;
  let server;
  let watchdog;
  try {
    server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url, 'http://localhost').pathname;
        if (path === '/') {
          response.setHeader('Content-Type', 'text/html');
          response.end(
            `<style>html,body{margin:0;background:black}canvas{display:block}#label{position:absolute;top:8px;left:8px;color:white;background:#000b;padding:8px;font:16px monospace}</style><canvas width="${config.width}" height="${config.height}"></canvas><div id="label"></div>`
          );
          return;
        }
        const worker = path.slice(1);
        if (
          ['sceneWorker.js', 'resourceWorker.js', 'sceneWorker.js.map', 'resourceWorker.js.map'].includes(
            worker
          )
        ) {
          response.setHeader(
            'Content-Type',
            worker.endsWith('.map') ? 'application/json' : 'text/javascript'
          );
          response.end(await readFile(resolve(out, 'build', worker)));
          return;
        }
        for (const row of cases) {
          const prefix = '/case/' + row.input.id + '/';
          if (!path.startsWith(prefix)) {
            continue;
          }
          const name = path.slice(prefix.length).replace('oracle/', '');
          if (!['root', 'directory', 'details', 'positions', 'indices'].includes(name)) {
            break;
          }
          const bytes = await readFile(resolve(out, 'assets', row.input.id, name));
          report.http.push({ path, bytes: bytes.length, range: request.headers.range });
          if (name === 'details') {
            const detail = row.input.open.geometry.details[0];
            assert.equal(
              request.headers.range,
              `bytes=${detail.storedByteOffset}-${detail.storedByteOffset + detail.storedByteLength - 1}`
            );
            response.writeHead(206, {
              'Content-Length': bytes.length,
              'Content-Range': `bytes ${detail.storedByteOffset}-${detail.storedByteOffset + bytes.length - 1}/${detail.containerByteLength}`,
            });
          } else {
            response.writeHead(200, { 'Content-Length': bytes.length });
          }
          response.end(bytes);
          return;
        }
        response.writeHead(404).end();
      })().catch((error) => {
        report.errors.push(String(error));
        response.destroy(error);
      });
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const origin = 'http://127.0.0.1:' + server.address().port;
    const inputs = cases.map((row) => {
      const input = structuredClone(row.input);
      input.open.directory.url = origin + input.open.directory.url;
      input.open.geometry.root.url = origin + input.open.geometry.root.url;
      for (const detail of input.open.geometry.details) {
        detail.url = origin + detail.url;
      }
      return input;
    });
    browser = await chromium.launch({ executablePath: config.browserExecutable, headless: true });
    report.browserVersion = browser.version();
    report.browserLaunched = true;
    watchdog = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close().catch((error) => report.errors.push(String(error)));
    }, config.timeoutMs);
    for (const reference of [false, true]) {
      const page = await browser.newPage({
        viewport: { width: config.width, height: config.height },
        deviceScaleFactor: 1,
      });
      page.on('pageerror', (error) => report.errors.push(error.message));
      await page.goto(origin);
      console.log('Starting ' + (reference ? 'original GLB' : 'shared native components'));
      const started = await page.evaluate(
        async ({ origin, inputs, reference, width, height }) => {
          document.querySelector('#label').textContent =
            `mesh89 + mesh90 / SHARED 3 BANKS / ${reference ? 'ORIGINAL GLB' : 'NATIVE LOD'} / HDR Off / AA Off / ${width}x${height}`;
          const worker = new Worker(origin + '/sceneWorker.js', { type: 'module' });
          const pending = new Map();
          let next = 0;
          window.command = (type, args = {}) =>
            new Promise((resolve, reject) => {
              const id = ++next;
              pending.set(id, { resolve, reject });
              worker.postMessage({ type, id, ...args }, args.canvas ? [args.canvas] : []);
            });
          worker.onmessage = (event) => {
            const request = pending.get(event.data.id);
            pending.delete(event.data.id);
            if (event.data.type === 'failure') {
              request.reject(new Error(event.data.message));
            } else {
              request.resolve(event.data.result);
            }
          };
          worker.onerror = (event) => {
            for (const request of pending.values()) {
              request.reject(new Error(event.message));
            }
          };
          return window.command('start', {
            canvas: document.querySelector('canvas').transferControlToOffscreen(),
            origin,
            inputs,
            oracle: reference,
          });
        },
        { origin, inputs, reference, width: config.width, height: config.height }
      );
      const row = { reference, started };
      report.runs.push(row);
      await _json(resolve(out, 'partial.json'), report);
      assert.equal(started.adapter.vendor, 'nvidia');
      assert.equal(started.adapter.architecture, 'lovelace');
      assert.equal(started.width, config.width);
      assert.equal(started.height, config.height);
      assertStableWorkingSet(started.full);
      if (!reference) {
        for (let index = 0; index < cases.length; index++) {
          const control = started.controls[index];
          const data = cases[index];
          assert.equal(control.id, data.input.id);
          _exact(control.pooled, control.fixed);
          control.numeric = compareNativeGeometry(
            control.pooled,
            await readFile(resolve(out, 'assets', data.input.id, 'positions')),
            await readFile(resolve(out, 'assets', data.input.id, 'tangents')),
            await readFile(resolve(out, 'assets', data.input.id, 'indices'))
          );
        }
        await _json(resolve(out, 'partial.json'), report);
      }
      for (const pose of ['front', 'side', 'restored']) {
        if (pose !== 'front') {
          await page.evaluate((side) => window.command('move', { side }), pose === 'side');
        }
        await page.locator('canvas').screenshot({
          style: '#label{visibility:hidden !important}',
          path: resolve(out, (reference ? 'oracle' : 'native') + '-' + pose + '.png'),
        });
      }
      if (!reference) {
        await page.screenshot({ path: resolve(out, 'native-labelled.png') });
        console.log('Exercising capacity wait, removal, reopen and recovery');
        row.capacity = await page.evaluate(() => window.command('capacity'));
        await _json(resolve(out, 'partial.json'), report);
      }
      row.remaining = await page.evaluate(() => window.command('destroy'));
      await _json(resolve(out, 'partial.json'), report);
      await page.close();
    }
    const comparison = await browser.newPage();
    report.pixels = [];
    for (const pose of ['front', 'side', 'restored']) {
      const pixels = await _pixels(
        comparison,
        (await readFile(resolve(out, 'native-' + pose + '.png'))).toString('base64'),
        (await readFile(resolve(out, 'oracle-' + pose + '.png'))).toString('base64')
      );
      report.pixels.push({ pose, ...pixels });
      assert.equal(pixels.width, config.width);
      assert.equal(pixels.height, config.height);
      assert.ok(pixels.foreground > 1000);
      assert.ok(pixels.maximum <= 2, JSON.stringify(pixels));
    }
    await comparison.close();
    report.accounting = assertNativeSharedWorkingSetReport(report, prepared.expectedBytes);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = String(error.stack ?? error).slice(0, 8192);
    throw error;
  } finally {
    clearTimeout(watchdog);
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await _json(resolve(out, 'results.json'), report);
  }
}

/** Prepare once without a browser, or consume the one native budget using the frozen sources and data.
 * @param {string} configPath Dedicated shared-working-set JSON config.
 * @param {'prepare'|'run'} mode Explicit phase.
 * @returns {Promise<void>} Persisted source/input identity or a retained complete native result.
 * @throws {Error} Invalid scope, changed frozen input, exhausted budget or an actual acceptance failure.
 */
export async function main(configPath, mode) {
  assert.ok(mode === 'prepare' || mode === 'run');
  assert.ok(
    getHeapStatistics().heap_size_limit <= 2048 * 1024 ** 2,
    'Requires Node --max-old-space-size=2000 --max-semi-space-size=16'
  );
  const configBytes = await readFile(resolve(project, configPath));
  const config = JSON.parse(configBytes);
  assert.equal(config.maximumBrowserRuns, 1);
  assert.equal(config.maximumPreparations, 1);
  assert.equal(config.requiredVendor, 'nvidia');
  assert.deepEqual(config.resources, ['mesh89', 'mesh90']);
  assert.ok(config.timeoutMs > 0 && config.timeoutMs <= 240000);
  const out = resolve(config.outputDirectory);
  const task = resolve(project, config.taskDirectory);
  const budget = config.budget ?? 'initial';
  assert.ok(budget === 'initial' || budget === 'recovery01');
  const recovery = budget === 'recovery01';
  assert.equal(
    out,
    resolve(
      project,
      'artifacts/migration/' + (recovery ? 'naniteSharedWorkingSetRecovery01' : 'naniteSharedWorkingSet')
    )
  );
  assert.equal(
    task,
    resolve(
      project,
      '.ai/subagents_tasks/2026-11-15/nanite-shared-working-set' + (recovery ? '/recovery01' : '')
    )
  );
  const preparedPath = resolve(task, 'nativePrepared.json');
  const claim = resolve(task, 'nativeLaunch.json');
  await assert.rejects(readFile(claim), { code: 'ENOENT' });
  if (mode === 'prepare') {
    await assert.rejects(readFile(preparedPath), { code: 'ENOENT' });
    await assert.rejects(stat(out), { code: 'ENOENT' });
    const data = await _data(config);
    const expectedBytes =
      3 *
      (Math.max(...data.map((row) => row.input.bankVertices)) * 24 +
        Math.max(...data.map((row) => row.input.bankIndices)) * 4);
    assert.ok(expectedBytes > 0 && expectedBytes <= config.maximumGeometryBytes);
    const built = await build({
      absWorkingDir: project,
      entryPoints: {
        sceneWorker: 'tests/browser/nativeSharedWorkingSet/sceneWorker.ts',
        resourceWorker: 'tests/browser/nativeSharedWorkingSet/resourceWorker.ts',
      },
      outdir: resolve(out, 'build'),
      write: false,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      metafile: true,
      sourcemap: true,
      loader: { '.wgsl': 'text' },
    });
    const paths = new Set([
      ...Object.keys(built.metafile.inputs),
      configPath,
      'tools/nanite/interop/runNativeSharedWorkingSetAcceptance.mjs',
      'tools/nanite/interop/assertNativeSharedWorkingSetReport.mjs',
      'tools/nanite/interop/readPreparedGlbOracle.mjs',
      'tools/nanite/interop/compareNativeGeometry.mjs',
      'tools/gpuBuffers/poolNativePreflight.ps1',
      'package.json',
      'package-lock.json',
    ]);
    const files = [];
    for (const path of paths) {
      const bytes = await readFile(resolve(project, path));
      files.push({ path, sha256: _sha(bytes) });
    }
    const browserSha256 = _sha(await readFile(config.browserExecutable));
    await mkdir(out);
    for (const file of files) {
      const path = resolve(out, 'source', file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await readFile(resolve(project, file.path)), { flag: 'wx' });
    }
    const inputs = [];
    for (const row of data) {
      await mkdir(resolve(out, 'assets', row.input.id), { recursive: true });
      for (const [name, bytes] of Object.entries(row.assets)) {
        const path = resolve(out, 'assets', row.input.id, name);
        await writeFile(path, bytes, { flag: 'wx' });
        inputs.push({ path, sha256: _sha(bytes) });
      }
    }
    const casesPath = resolve(out, 'cases.json');
    await _json(
      casesPath,
      data.map(({ input, identity }) => ({ input, identity }))
    );
    inputs.push({ path: casesPath, sha256: _sha(await readFile(casesPath)) });
    for (const file of built.outputFiles) {
      await mkdir(dirname(file.path), { recursive: true });
      await writeFile(file.path, file.contents, { flag: 'wx' });
      inputs.push({ path: file.path, sha256: _sha(file.contents) });
    }
    await _json(resolve(task, 'nativeWorkerMetadata.json'), built.metafile);
    const prepared = {
      files,
      inputs,
      expectedBytes,
      browserSha256,
      configSha256: _sha(configBytes),
      created: new Date().toISOString(),
      budget: { preparations: 1, browserRuns: 0 },
    };
    await _json(preparedPath, prepared);
    await _json(resolve(out, 'prepared.json'), prepared);
    console.log(JSON.stringify({ prepared: true, sources: files.length, expectedBytes, browsers: 0 }));
    return;
  }
  const prepared = JSON.parse(await readFile(preparedPath, 'utf8'));
  assert.equal(_sha(configBytes), prepared.configSha256);
  await _verify(prepared.files);
  await _verify(prepared.inputs);
  assert.equal(_sha(await readFile(config.browserExecutable)), prepared.browserSha256);
  const before = await _host();
  await _json(resolve(out, 'hostBefore.json'), before);
  if (before.status !== 'ready') {
    console.log('No browser: ' + before.status);
    return;
  }
  const runtime = { ...config, width: before.monitor.width, height: before.monitor.height };
  await _json(resolve(out, 'runtimeConfig.json'), runtime);
  await writeFile(
    claim,
    JSON.stringify({ pid: process.pid, started: new Date().toISOString(), browserBudgetConsumed: 1 }),
    { flag: 'wx' }
  );
  const summary = {
    status: 'running',
    pid: process.pid,
    started: new Date().toISOString(),
    expectedBytes: prepared.expectedBytes,
  };
  await _json(resolve(task, 'nativeResult.json'), summary);
  try {
    await _run(runtime, prepared, out);
    await _verify(prepared.files);
    await _verify(prepared.inputs);
    summary.status = 'passed';
  } catch (error) {
    summary.status = 'failed';
    summary.failure = String(error.stack ?? error).slice(0, 8192);
    throw error;
  } finally {
    await _json(resolve(out, 'hostAfter.json'), await _host());
    summary.retainedBytes = await _size(out);
    summary.finished = new Date().toISOString();
    if (summary.retainedBytes > config.maximumEvidenceBytes) {
      summary.status = 'failed';
      summary.evidenceLimitExceeded = true;
    }
    await _json(resolve(task, 'nativeResult.json'), summary);
    console.log(JSON.stringify(summary));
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
