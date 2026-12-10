// Derived from the accepted native residency control test; original harness and closed budgets remain unchanged.
import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, open } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { readPreparedGlbOracle } from './readPreparedGlbOracle.mjs';
import { compareNativeGeometry } from './compareNativeGeometry.mjs';
const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
/** @private Record exact input/output identity. */
function _sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
/** @private A stable diagnostic window must contain 32 real new submissions without repeated preparation. */
function _stable(row) {
  assert.equal(row.after.serial - row.before.serial, 32);
  for (const key of ['bufferCreates', 'computes', 'completions']) {
    assert.equal(row.after[key] - row.before[key], 0);
  }
  assert.equal(row.after.submits - row.before.submits, 32);
  assert.deepEqual(row.errors, []);
}
/** @private Preserve the exact numerical gate while bounding failure reporting;Node's deep array diff can block this host's watchdog. */
function _exactGeometry(actual, expected) {
  for (const key of ['positions', 'normals', 'indices']) {
    assert.equal(actual[key].length, expected[key].length, `${key} length`);
    for (let i = 0; i < actual[key].length; i++) {
      if (actual[key][i] !== expected[key][i]) {
        throw new Error(
          `Exact GPU ${key} mismatch at ${i}: actual=${actual[key][i]}, expected=${expected[key][i]}. Full actual arrays remain in results;baseline is identified by config.`
        );
      }
    }
  }
}
/** @private Retain a bounded historical comparison without equating a different execution environment to the paired causal baseline. */
function _difference(actual, expected) {
  const rows = {};
  for (const key of ['positions', 'normals', 'indices']) {
    assert.equal(actual[key].length, expected[key].length);
    let different = 0;
    let maximum = 0;
    for (let i = 0; i < actual[key].length; i++) {
      const delta = Math.abs(actual[key][i] - expected[key][i]);
      if (delta !== 0) {
        different++;
      }
      maximum = Math.max(maximum, delta);
    }
    rows[key] = { different, maximum };
  }
  return rows;
}
/** @private Compare saved compositor PNGs; canvas2d decodes evidence only, never substitutes for scene rendering. */
async function _pixels(page, a, b) {
  return page.evaluate(
    async ({ a, b }) => {
      const data = [];
      for (const bytes of [a, b]) {
        const img = new Image();
        img.src = 'data:image/png;base64,' + bytes;
        await img.decode();
        const c = document.createElement('canvas');
        c.width = img.width;
        c.height = img.height;
        const ctx = c.getContext('2d');
        ctx.drawImage(img, 0, 0);
        data.push({ width: c.width, height: c.height, rgba: ctx.getImageData(0, 0, c.width, c.height).data });
      }
      let max = 0;
      let different = 0;
      let foreground = 0;
      for (let i = 0; i < data[0].rgba.length; i++) {
        const d = Math.abs(data[0].rgba[i] - data[1].rgba[i]);
        max = Math.max(max, d);
        if (d > 2) {
          different++;
        }
        if (i % 4 === 0 && data[0].rgba[i] > 40 && data[0].rgba[i + 1] > 40 && data[0].rgba[i + 2] > 40) {
          foreground++;
        }
      }
      return { width: data[0].width, height: data[0].height, maximum: max, different, foreground };
    },
    { a, b }
  );
}
/** Run one finite real Scene/Resource/GPU incremental installation group.
 * @param {string} configPath Input/sidecar/original-oracle paths,physical dimensions,one-run timeout and optional requiredVendor for a hardware-specific acceptance.
 * @returns {Promise<void>} Retains native arrays, PNGs, lifecycle, source identities and every failure.
 * @throws {Error} On any preparation/native/numerical/pixel/lifetime gate or an exhausted output budget.
 */
export async function main(configPath) {
  const configBytes = await readFile(configPath);
  const config = JSON.parse(configBytes);
  const out = resolve(config.outputDirectory, 'attempt1');
  await mkdir(out);
  // Freeze the host driver too: worker source maps alone cannot identify a later-corrected host assertion.
  const report = {
    status: 'running',
    browserLaunched: false,
    driverSHA256: _sha(await readFile(fileURLToPath(import.meta.url))),
    configSHA256: _sha(configBytes),
    scope:
      'same-device fixed/two-physical-BANK exact paired baseline and bounded shared f32 residency, physical eviction/reinstall, remapped GPU addresses and accepted-submit cut lifetimes, HDR/AA Off; not packed resident/GPU-driven/240FPS',
    config,
    runs: [],
    errors: [],
    http: [],
  };
  let browser;
  let server;
  let watchdog;
  try {
    assert.equal(config.maximumBrowserRuns, 1);
    assert.equal(config.maximumPreparations, 1);
    const built = await build({
      absWorkingDir: project,
      entryPoints: {
        sceneWorker: 'tests/browser/nativeMultiBank/sceneWorker.ts',
        resourceWorker: 'tests/browser/nativeResidencyControl/resourceWorker.ts',
      },
      outdir: resolve(out, 'build'),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      metafile: true,
      sourcemap: true,
      loader: { '.wgsl': 'text' },
    });
    const sources = [];
    for (const path of Object.keys(built.metafile.inputs)) {
      sources.push({ path, sha256: _sha(await readFile(resolve(project, path))) });
    }
    await writeFile(
      resolve(out, 'sources.json'),
      JSON.stringify({ sources, metafile: built.metafile }, null, 2)
    );
    const manifestBytes = await readFile(resolve(config.encodedDirectory, 'manifest.json'));
    const manifest = JSON.parse(manifestBytes);
    const sidecarManifest = JSON.parse(
      await readFile(resolve(config.sidecarDirectory, 'manifest.json'), 'utf8')
    );
    assert.equal(_sha(manifestBytes), sidecarManifest.baseManifestSHA256);
    const resource = manifest.resources.find((r) => r.id === 'mesh90');
    const mesh = manifest.meshes.find((m) => m.root === resource.rootBlock);
    const root = manifest.blocks.find((b) => b.id === resource.rootBlock);
    const stream = manifest.blocks.find((b) => b.id === resource.streamBlock);
    const segment = stream.segments[0];
    const container = manifest.containers.find((c) => c.file === stream.file);
    const directory = sidecarManifest.resources[0];
    assert.equal(stream.segments.length, 1);
    assert.equal(directory.resource, 'mesh90');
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
    const oracle = await readPreparedGlbOracle(config.sourceOracle.file, mesh.sourceMesh.split('.').at(-1));
    await writeFile(
      resolve(out, 'inputs.json'),
      JSON.stringify(
        { baseManifestSHA256: _sha(manifestBytes), directory, root, segment, oracle: oracle.identity },
        null,
        2
      )
    );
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
        const name = path.split('/').at(-1);
        if (
          ['sceneWorker.js', 'resourceWorker.js', 'sceneWorker.js.map', 'resourceWorker.js.map'].includes(
            name
          )
        ) {
          response.setHeader('Content-Type', name.endsWith('.map') ? 'application/json' : 'text/javascript');
          response.end(await readFile(resolve(out, 'build', name)));
          return;
        }
        let body;
        if (path === '/case/mesh90/directory') {
          body = directoryBytes;
        } else if (path === '/case/mesh90/root') {
          body = rootBytes;
        } else if (path === '/case/mesh90/oracle/positions') {
          body = oracle.positions;
        } else if (path === '/case/mesh90/oracle/indices') {
          body = oracle.indices;
        }
        if (body) {
          report.http.push({ path, bytes: body.length });
          response.writeHead(200, { 'Content-Length': body.length });
          response.end(body);
          return;
        }
        if (path === '/case/mesh90/details') {
          const range = `bytes=${segment.storedByteOffset}-${segment.storedByteOffset + detail.length - 1}`;
          assert.equal(request.headers.range, range);
          const slow = report.http.filter((h) => h.path === path).length === 0;
          report.http.push({
            path,
            range,
            bytes: slow ? 1 : detail.length,
            requestedBytes: detail.length,
            slow,
          });
          response.writeHead(206, {
            'Content-Length': detail.length,
            'Content-Range': `bytes ${segment.storedByteOffset}-${segment.storedByteOffset + detail.length - 1}/${container.byteLength}`,
          });
          if (slow) {
            response.write(detail.subarray(0, 1));
          } else {
            response.end(detail);
          }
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
    const origin = `http://127.0.0.1:${server.address().port}`;
    const url = origin + '/case/mesh90';
    const input = {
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
      center: mesh.boundsOrigin,
      radius: mesh.boundsRadius,
      color: mesh.color,
      doubleSided: mesh.twoSided,
      positionPrecision: mesh.positionPrecision,
    };
    // Validate the complete harness input before consuming the actual GPU run budget.
    assert.equal(input.open.geometry.details.length + 1, input.open.geometry.pageCount);
    assert.equal(rootBytes.length, root.storedByteLength);
    assert.equal(directoryBytes.length, directory.storedByteLength);
    browser = await chromium.launch({ executablePath: config.browserExecutable, headless: true });
    report.browserLaunched = true;
    report.browserVersion = browser.version();
    await writeFile(
      resolve(out, 'launch.json'),
      JSON.stringify({ pid: process.pid, maximumBrowserRuns: 1, maximumPreparations: 1 })
    );
    watchdog = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close();
    }, config.timeoutMs);
    for (const reference of [false, true]) {
      const page = await browser.newPage({
        viewport: { width: config.width, height: config.height },
        deviceScaleFactor: 1,
      });
      page.on('pageerror', (error) => report.errors.push(error.message));
      await page.goto(origin);
      const started = await page.evaluate(
        async ({ url, input, reference, label }) => {
          document.querySelector('#label').textContent = label;
          const worker = new Worker(url + '/sceneWorker.js', { type: 'module' });
          const pending = new Map();
          let id = 0;
          window.command = (type, args = {}) =>
            new Promise((resolve, reject) => {
              const key = ++id;
              pending.set(key, { resolve, reject });
              worker.postMessage({ type, id: key, ...args }, args.canvas ? [args.canvas] : []);
            });
          worker.onmessage = (e) => {
            const p = pending.get(e.data.id);
            pending.delete(e.data.id);
            if (e.data.type === 'failure') {
              p.reject(new Error(e.data.message));
            } else {
              p.resolve(e.data.result);
            }
          };
          worker.onerror = (e) => {
            for (const p of pending.values()) {
              p.reject(new Error(e.message));
            }
          };
          return window.command('start', {
            canvas: document.querySelector('canvas').transferControlToOffscreen(),
            url,
            input,
            oracle: reference,
          });
        },
        {
          url,
          input,
          reference,
          label: `mesh90 / TWO PHYSICAL BANKS / ${reference ? 'INPUT GLB ORACLE' : 'INCREMENTAL ROOT'} / HDR Off / AA Off / ${config.width}x${config.height}`,
        }
      );
      const row = { reference, started };
      report.runs.push(row);
      await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
      assert.equal(/swiftshader|software|warp/i.test(JSON.stringify(started.adapter)), false);
      if (config.requiredVendor !== undefined) {
        assert.equal(
          started.adapter.vendor,
          config.requiredVendor,
          'Actual Scene adapter must match the explicitly selected acceptance hardware'
        );
      }
      _stable(started);
      if (!reference) {
        assert.equal(started.state.triangles, 504);
        assert.deepEqual(started.state.errors, []);
        assert.equal(started.after.computes, 4);
        await page.screenshot({ path: resolve(out, 'root-labelled.png') });
        await page.locator('canvas').screenshot({
          style: '#label{visibility:hidden !important}',
          path: resolve(out, 'root-front.png'),
        });
        row.cancelled = await page.evaluate(() => window.command('go', { distance: 5000 }));
        assert.equal(row.cancelled.state.triangles, 126);
        assert.deepEqual(row.cancelled.state.errors, []);
        assert.deepEqual(row.cancelled.rootProbe, started.rootProbe);
        await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
        row.loaded = await page.evaluate(() => window.command('load'));
        await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
        assert.equal(row.loaded.state.triangles, 3500);
        assert.deepEqual(row.loaded.state.errors, []);
        assert.deepEqual(row.loaded.rootProbe, started.rootProbe);
        _stable(row.loaded);
        assert.equal(row.loaded.after.bundleCreates, row.loaded.before.bundleCreates);
        row.numeric = compareNativeGeometry(
          row.loaded.decoded,
          oracle.positions,
          oracle.tangents,
          oracle.indices
        );
        const baseline = JSON.parse(
          await readFile(resolve(config.baselineDirectory, 'attempt1/results.json'), 'utf8')
        );
        const old = baseline.runs.find((r) => r.id === 'mesh90Full').runs[0].decoded;
        row.control = await page.evaluate(() => window.command('control'));
        await writeFile(resolve(out, 'control.json'), JSON.stringify(row.control));
        _exactGeometry(row.control.fixed, row.control.pooled);
        _exactGeometry(row.loaded.decoded, row.control.fixed);
        row.historicalDifference = _difference(row.control.fixed, old);
        assert.equal(row.historicalDifference.positions.different, 0);
        assert.equal(row.historicalDifference.normals.different, 0);
        assert.equal(row.historicalDifference.indices.different, 0);
        assert.equal(row.control.fingerprints.length, 2);
        for (const f of row.control.fingerprints) {
          assert.equal(f.sourceSHA256, f.afterSourceSHA256);
          assert.equal(f.parametersSHA256, f.afterParametersSHA256);
        }
        assert.equal(row.control.modules.length, 2);
        assert.equal(row.control.modules[0].sourceKey, row.control.modules[1].sourceKey);
        assert.equal(row.control.modules[0].moduleKey, row.control.modules[1].moduleKey);
        assert.equal(row.control.modules[0].nativeModule, row.control.modules[1].nativeModule);
        assert.deepEqual(
          row.control.dispatches.slice(0, 8).map((v) => v.pipeline),
          [1, 2, 1, 2, 1, 2, 1, 2]
        );
        assert.equal(row.control.dispatches.length, 9);
        assert.equal(row.control.dispatches[8].pipeline, 3);
        assert.ok(row.control.crossReferenceRows > 0);
        assert.equal(row.control.dispatches[8].clusters, Math.ceil(row.control.crossReferenceRows / 256));
        await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
        assert.deepEqual(row.loaded.after.dispatches.slice(0, 8), [23, 23, 23, 23, 61, 61, 61, 61]);
        assert.equal(row.loaded.after.dispatches.length, 9);
        assert.equal(row.loaded.after.dispatches[8], Math.ceil(row.loaded.after.crossReferenceRows / 256));
        assert.equal(row.loaded.after.physicalLayout.pages[0].bank, 0);
        assert.equal(row.loaded.after.physicalLayout.pages[1].bank, 1);
        for (const page of row.loaded.after.physicalLayout.pages) {
          assert.equal(page.vertexBase, 17);
          assert.equal(page.indexBase, 21);
        }
        assert.ok(row.loaded.drawRanges.some((r) => r.vertexBank === 0 && r.indexBank === 0));
        assert.ok(
          row.loaded.drawRanges.some(
            (r) => r.count === 10500 && r.firstIndex === 6264 && r.vertexBank === 1 && r.indexBank === 1
          )
        );
        for (const range of row.loaded.drawRanges) {
          assert.ok(range.vertexBank >= 0);
          assert.equal(range.vertexBank, range.indexBank);
        }
        row.transitions = [];
        for (const [distance, triangles] of [
          [1500, 882],
          [800, 1764],
          [5000, 126],
          [50, 3500],
        ]) {
          const r = await page.evaluate((distance) => window.command('go', { distance }), distance);
          row.transitions.push({ distance, ...r });
          assert.equal(r.state.triangles, triangles);
          assert.deepEqual(r.state.errors, []);
          assert.deepEqual(r.rootProbe, started.rootProbe);
          assert.equal(r.snapshot.computes, 9);
          await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
        }
        row.orthographic = [];
        for (const [width, triangles] of [
          [10000, 126],
          [100, 3500],
        ]) {
          const r = await page.evaluate((width) => window.command('go', { distance: 50, width }), width);
          row.orthographic.push({ width, ...r });
          assert.equal(r.state.triangles, triangles);
          assert.deepEqual(r.state.errors, []);
        }
        await page.evaluate(() => window.command('go', { distance: 50 }));
        row.rejected = await page.evaluate(() =>
          window.command('fault', { accepted: false, distance: 5000 })
        );
        assert.match(row.rejected.reason, /Scene submit rejection/);
        assert.equal(row.rejected.serialAfter, row.rejected.serial);
        assert.equal(row.rejected.running, false);
        assert.equal(row.rejected.evictedDuringRejected, 0);
        assert.equal(row.rejected.after.triangles, 3500);
        assert.equal(row.rejected.after.activeRevision, row.rejected.before.activeRevision);
        assert.equal(row.rejected.resumed.triangles, 126);
        row.acceptedObserverFailure = await page.evaluate(() =>
          window.command('fault', { accepted: true, distance: 50 })
        );
        assert.match(row.acceptedObserverFailure.reason, /accepted frame observer failure/);
        assert.equal(row.acceptedObserverFailure.serialAfter, row.acceptedObserverFailure.serial + 1);
        assert.equal(row.acceptedObserverFailure.running, false);
        assert.equal(row.acceptedObserverFailure.after.triangles, 3500);
        assert.equal(
          row.acceptedObserverFailure.after.activeRevision,
          row.acceptedObserverFailure.after.selectionRevision
        );
        assert.equal(row.acceptedObserverFailure.resumed.triangles, 3500);
        await page.evaluate(
          (distance) => window.command('go', { distance }),
          Math.max(40, input.radius * 0.01 * 2.4)
        );
        row.stable = await page.evaluate(() => window.command('stable'));
        _stable(row.stable);
        assert.equal(row.stable.after.bundleCreates, row.stable.before.bundleCreates);
        assert.equal(row.stable.state.selectionPasses, row.stable.afterState.selectionPasses);
        row.residency = await page.evaluate(() => window.command('capacity'));
        assert.equal(row.residency.freed, 1);
        assert.equal(row.residency.emptyLayout.pages[1].slot, -1);
        assert.equal(row.residency.waiting.triangles, 504);
        assert.equal(row.residency.waiting.waitingForCapacity, 1);
        _stable(row.residency);
        _stable(row.residency.stable);
        assert.equal(row.residency.after.bundleCreates, row.residency.before.bundleCreates);
        assert.equal(row.residency.loaded.triangles, 3500);
        assert.deepEqual(row.residency.loaded.errors, []);
        _exactGeometry(row.residency.decoded, row.loaded.decoded);
        assert.deepEqual(row.residency.rootProbe, started.rootProbe);
        assert.equal(row.residency.afterLayout.pages[0].vertexBase, 17);
        assert.equal(row.residency.afterLayout.pages[0].indexBase, 21);
        assert.equal(
          row.residency.afterLayout.pages[1].vertexBase,
          row.residency.beforeLayout.pages[1].vertexBase
        );
        assert.ok(
          row.residency.afterLayout.pages[1].generation > row.residency.beforeLayout.pages[1].generation
        );
        await page.evaluate(
          (distance) => window.command('go', { distance }),
          Math.max(40, input.radius * 0.01 * 2.4)
        );
        await page.evaluate(() => {
          document.querySelector('#label').textContent =
            'mesh90 / TWO PHYSICAL BANKS / DYNAMIC NATIVE LOD / FULL / HDR Off / AA Off';
        });
        await page.screenshot({ path: resolve(out, 'full-labelled.png') });
      }
      for (const pose of ['front', 'side', 'restored']) {
        if (pose !== 'front') {
          await page.evaluate((side) => window.command('move', { side }), pose === 'side');
        }
        await page.locator('canvas').screenshot({
          style: '#label{visibility:hidden !important}',
          path: resolve(out, (reference ? 'oracle' : 'full') + '-' + pose + '.png'),
        });
      }
      if (!reference) {
        row.pendingDestroy = await page.evaluate(() => window.command('destroyPending'));
        assert.equal(row.pendingDestroy.waitedForPreparation, true);
        assert.equal(row.pendingDestroy.buffers, 6);
        assert.equal(row.pendingDestroy.registry, 6);
        assert.equal(row.pendingDestroy.pool, 34);
        assert.deepEqual(row.pendingDestroy.errors, []);
      }
      row.remaining = await page.evaluate(() => window.command('destroy'));
      await writeFile(resolve(out, 'partial.json'), JSON.stringify(report, null, 2));
      for (const k of ['buffers', 'textures', 'registry', 'requests']) {
        assert.equal(row.remaining[k], 0);
      }
      assert.deepEqual(row.remaining.errors, []);
      assert.deepEqual(row.remaining.resource.metadata, {
        entries: 0,
        pages: 0,
        pending: 0,
        reservedBytes: 0,
      });
      assert.deepEqual(row.remaining.resource.detached, reference ? [0, 0] : [0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
      await page.close();
    }
    const comparison = await browser.newPage();
    report.pixels = [];
    for (const pose of ['front', 'side', 'restored']) {
      const a = await readFile(resolve(out, 'full-' + pose + '.png'));
      const b = await readFile(resolve(out, 'oracle-' + pose + '.png'));
      const pixels = await _pixels(comparison, a.toString('base64'), b.toString('base64'));
      report.pixels.push({ pose, ...pixels });
      assert.equal(pixels.width, config.width);
      assert.equal(pixels.height, config.height);
      assert.ok(pixels.foreground > 1000);
      assert.ok(pixels.maximum <= 2, JSON.stringify(pixels));
    }
    await comparison.close();
    for (const [path, count] of [
      ['/case/mesh90/directory', 2],
      ['/case/mesh90/root', 2],
      ['/case/mesh90/details', 4],
    ]) {
      assert.equal(report.http.filter((h) => h.path === path).length, count);
    }
    assert.equal(report.http.filter((h) => h.slow).length, 1);
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack;
    throw error;
  } finally {
    clearTimeout(watchdog);
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await writeFile(resolve(out, 'results.json'), JSON.stringify(report, null, 2));
    process.stdout.write(
      JSON.stringify({
        status: report.status,
        output: out,
        pixels: report.pixels,
        numeric: report.runs[0]?.numeric,
        failure: report.failure,
      }) + '\n'
    );
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  await main(resolve(process.argv[2] ?? 'tools/nanite/interop/webNativeMultiBankConfig.json'));
}
