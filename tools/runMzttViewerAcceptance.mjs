import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, open, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, extname, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Cartesian3, FixedFrameTransforms, Matrix4 } from '@cesium/core';
import { chromium } from 'playwright-core';
import { build } from 'esbuild';
import { closeServer, projectRoot, readProjectConfig } from './projectTools.mjs';
import { readPrimaryDisplayMode } from './performance/readPrimaryDisplayMode.mjs';
import { startWholeCardTelemetry } from './performance/startWholeCardTelemetry.mjs';
import { runMzttPair } from './performance/runMzttPair.mjs';

const [
  distArgument,
  assetArgument,
  manifestArgument,
  evidenceArgument,
  catalogArgument,
  mode,
  candidateRoot,
] = process.argv.slice(2);
const dist = resolve(distArgument);
const evidence = resolve(evidenceArgument, new Date().toISOString().replace(/[:.]/g, '-'));
const packet = await readFile(resolve(assetArgument, 'full03Meshopt.mztt'));
const receipt = JSON.parse(await readFile(resolve(assetArgument, 'assetReceipt.json')));
const manifestBytes = await readFile(resolve(manifestArgument));
const { bounds, preparedRoots } = JSON.parse(manifestBytes);
const routes = new Map();
if (catalogArgument !== undefined) {
  const catalogBytes = await readFile(resolve(catalogArgument));
  for (const route of JSON.parse(catalogBytes).transport) {
    if (!routes.has(route.path)) {
      routes.set(route.path, route);
    }
  }
}
const detailCatalog = catalogArgument === undefined ? undefined : preparedRoots.catalog;
const pair = mode === '--pair';
const admissionLifecycle = mode === '--indexed-admission-lifecycle';
const indexedAdmission = mode === '--indexed-orbit-admission' || admissionLifecycle;
const admissionCandidate = mode === '--gpu-orbit-admission' || indexedAdmission;
const auditAdmission = admissionCandidate || mode === '--gpu-orbit-admission-control';
const rootCadence = mode === '--root-cadence-control' || mode === '--root-cadence-shared';
const clearNearDemand = mode === '--near-cadence-clear-demand';
const nearCadence = mode === '--near-cadence-shared' || clearNearDemand;
const sharedRoot =
  mode === '--gpu-orbit-shared-root' || mode === '--root-cadence-shared' || nearCadence || admissionLifecycle;
const auditSharedRoot = sharedRoot || rootCadence || mode === '--gpu-orbit-root-control';
const retainPredecessor = mode === '--gpu-orbit-retained' || auditSharedRoot || auditAdmission;
const gpuOrbitPair = mode === '--gpu-orbit-pair' || retainPredecessor;
const orbitDiagnostics = mode === '--orbit-diagnostics' || gpuOrbitPair;
const detailOnly = mode === '--detail' || orbitDiagnostics;
const detailIndex = detailCatalog === undefined ? undefined : resolve(assetArgument, 'detailIndex.bin');
if (detailIndex !== undefined) {
  routes.set('/detailIndex.bin', { file: detailIndex, containerByteLength: receipt.indexPack.bytes });
}
const identity = receipt.output.find(({ name }) => name === 'full03Meshopt');
await mkdir(evidence, { recursive: true });
const enu = FixedFrameTransforms.eastNorthUpToFixedFrame(
  new Cartesian3(packet.readDoubleLE(16), packet.readDoubleLE(24), packet.readDoubleLE(32))
);
const center = new Cartesian3(bounds[0], bounds[1], bounds[2]);
const destination = Matrix4.multiplyByPoint(
  enu,
  new Cartesian3(
    center.x + 292.72 * Math.cos(Math.PI / 4),
    center.y + 292.72 * Math.sin(Math.PI / 4),
    center.z
  ),
  new Cartesian3()
);
const focus = Matrix4.multiplyByPoint(enu, center, new Cartesian3());
const direction = Cartesian3.normalize(
  Cartesian3.subtract(focus, destination, new Cartesian3()),
  new Cartesian3()
);
const up = Matrix4.multiplyByPointAsVector(enu, Cartesian3.UNIT_Z, new Cartesian3());
const visiblePose = { destination, orientation: { direction, up } };
const farPose = {
  destination: Cartesian3.add(
    focus,
    Cartesian3.multiplyByScalar(direction, -4000, new Cartesian3()),
    new Cartesian3()
  ),
  orientation: { direction, up },
};
const awayPose = {
  destination,
  orientation: { direction: Cartesian3.negate(direction, new Cartesian3()), up },
};
const report = { status: 'running', identity, traffic: [], errors: [] };
let browser;
let probeModule;
let monitor;
let phase = 'startup';
const host = createServer(async (request, response) => {
  const path = new URL(request.url, 'http://localhost').pathname;
  const at = Date.now();
  if (path === '/') {
    response
      .writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(
        '<!doctype html><title>MZTT 正式 Viewer 验收</title><style>body{margin:0;overflow:hidden}#label{position:absolute;top:0;left:0;background:#17232f;color:white;z-index:1;padding:6px}</style><div id="label">MZTT 正式 Viewer 验收</div><div id="stage"></div>'
      );
    return;
  }
  if (path === '/tile.mztt') {
    report.traffic.push({ path, bytes: packet.length, phase, at });
    response.writeHead(200, { 'cache-control': 'max-age=3600', 'content-length': packet.length }).end(packet);
    return;
  }
  if (path === '/favicon.ico') {
    response.writeHead(204).end();
    return;
  }
  if (probeModule !== undefined && path === '/workers/sceneWorker.js') {
    response
      .writeHead(200, { 'content-type': 'text/javascript', 'cache-control': 'no-store' })
      .end(probeModule);
    return;
  }
  const route = routes.get(path);
  if (route !== undefined) {
    const requestPhase = phase;
    try {
      if (request.headers.range === undefined && path === detailCatalog.url) {
        const data = await readFile(route.file);
        report.traffic.push({ path, bytes: data.length, phase: requestPhase, type: 'catalog', at });
        response.writeHead(200, { 'cache-control': 'max-age=3600', 'content-length': data.length }).end(data);
        return;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? '');
      const start = Number(range?.[1]);
      const end = Number(range?.[2]);
      if (
        range === null ||
        start > end ||
        end >= route.containerByteLength ||
        end - start >= 8 * 1024 * 1024
      ) {
        response.writeHead(416).end();
        return;
      }
      const file = await open(route.file, 'r');
      const bytes = Buffer.alloc(end - start + 1);
      try {
        assert.equal((await file.read(bytes, 0, bytes.length, start)).bytesRead, bytes.length);
      } finally {
        await file.close();
      }
      report.traffic.push({
        path,
        bytes: bytes.length,
        phase: requestPhase,
        range: request.headers.range,
        type: path === '/detailIndex.bin' ? 'index' : 'geometry',
        at,
      });
      response
        .writeHead(206, {
          'cache-control': 'max-age=3600',
          'content-range': `bytes ${start}-${end}/${route.containerByteLength}`,
          'content-length': bytes.length,
        })
        .end(bytes);
    } catch (error) {
      report.errors.push(String(error));
      response.writeHead(500).end();
    }
    return;
  }
  const file = resolve(dist, '.' + path);
  const child = relative(dist, file);
  if (child.startsWith('..' + sep) || child === '..') {
    response.writeHead(403).end();
    return;
  }
  try {
    const data = await readFile(file);
    response
      .writeHead(200, {
        'content-type': extname(file) === '.js' ? 'text/javascript' : 'application/octet-stream',
      })
      .end(data);
  } catch (error) {
    response.writeHead(error.code === 'ENOENT' ? 404 : 500).end();
  }
});

try {
  if (pair || detailOnly) {
    assert.ok(detailCatalog, 'The performance pair needs the real 03 detail catalog.');
    report.display = await readPrimaryDisplayMode();
    const metadata = await readFile(resolve(dist, '..', 'buildMetadata.json'));
    const verified = JSON.parse(metadata);
    const manifest = new Set(verified.sources.map(({ path }) => path));
    const frozen = new Map();
    const restoredSources = new Set();
    const rootChanges = new Set([
      'src/render/features/model/ModelCollection.ts',
      'src/render/features/virtualGeometry/mztt/TileGpuResidency.ts',
      'src/render/features/virtualGeometry/mztt/installTile.ts',
    ]);
    const admissionChanges = new Set(
      [
        'NativeGeometryPool.ts',
        'NativeGeometryBank.ts',
        'NativeGeometrySet.ts',
        'NativeLodState.ts',
        'NativeGpuLodBatch.ts',
        'NativeGpuLodFeedback.ts',
        'prepareNativeGpuLod.ts',
        'shaders/nativeGpuLodSelection.wgsl',
        'shaders/nativeGpuLodBatch.wgsl',
        'mztt/MzttViewDetail.ts',
      ].map((name) => 'src/render/features/virtualGeometry/' + name)
    );
    const candidateSources = {};
    for (const name of await readdir(dist, { recursive: true })) {
      if (!name.endsWith('.js.map')) continue;
      const { sources, sourcesContent } = JSON.parse(await readFile(resolve(dist, name)));
      for (const [index, source] of sources.entries()) {
        if (!source.startsWith('file:')) continue;
        const path = relative(projectRoot, fileURLToPath(source)).split(sep).join('/');
        const contents = sourcesContent[index];
        if (manifest.has(path) && typeof contents === 'string') {
          frozen.set(path, contents);
        }
      }
    }
    // Check native Worker inputs at build time so unrelated workspace edits cannot enter the pair.
    const built = await build({
      absWorkingDir: projectRoot,
      entryPoints: [
        orbitDiagnostics
          ? 'tests/browser/mzttCache/orbitSceneWorker.ts'
          : 'tests/browser/mzttCache/performanceSceneWorker.ts',
      ],
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      write: false,
      metafile: true,
      loader: { '.wgsl': 'text' },
      plugins: [
        {
          name: 'frozen-scene-worker',
          setup(builder) {
            builder.onLoad({ filter: /\.(ts|wgsl)$/ }, async ({ path }) => {
              const name = relative(projectRoot, path).split(sep).join('/');
              if (!name.startsWith('src/')) return;
              const candidate =
                (sharedRoot && rootChanges.has(name)) || (admissionCandidate && admissionChanges.has(name));
              const useSnapshot = candidate || (auditAdmission && admissionChanges.has(name));
              let contents = await readFile(
                useSnapshot && candidateRoot !== undefined ? resolve(candidateRoot, name) : path
              );
              if (candidate) {
                candidateSources[name] = useSnapshot && candidateRoot ? resolve(candidateRoot, name) : path;
              } else {
                const baseline = frozen.get(name);
                assert.ok(baseline !== undefined, 'Missing baseline source for ' + name);
                contents = baseline;
                restoredSources.add(name);
              }
              return { contents, resolveDir: dirname(path), loader: path.endsWith('.ts') ? 'ts' : 'text' };
            });
          },
        },
      ],
    });
    probeModule = built.outputFiles[0].contents;
    report.sourceCount = manifest.size;
    report.restoredSources = [...restoredSources].sort();
    if (auditSharedRoot) {
      report.sharedRoot = sharedRoot;
      report.candidateSources = candidateSources;
    }
    if (auditAdmission) {
      report.admissionCandidate = admissionCandidate;
      report.candidateSources = candidateSources;
    }
    assert.equal(
      Object.keys(candidateSources).length,
      (sharedRoot ? rootChanges.size : 0) + (admissionCandidate ? admissionChanges.size : 0)
    );
    monitor = startWholeCardTelemetry();
    await monitor.ready;
    assert.ok(monitor.rows[0].gpuPercent < 60, 'Whole-card GPU is busy before measurement entry.');
  }
  await new Promise((resolve, reject) => {
    host.once('error', reject);
    host.listen(0, '127.0.0.1', resolve);
  });
  const config = await readProjectConfig('tools/projectConfig.json');
  browser = await chromium.launch({
    executablePath: config.tests.browserExecutable,
    headless: false,
    args: ['--force-device-scale-factor=1', '--js-flags=--max-old-space-size=512 --max-semi-space-size=8'],
    timeout: 15000,
  });
  if (pair || detailOnly) {
    await runMzttPair({
      browser,
      host,
      report,
      monitor,
      evidence,
      packet,
      identity,
      bounds,
      detailCatalog,
      farPose,
      visiblePose,
      awayPose,
      labels: indexedAdmission
        ? ['indexed']
        : retainPredecessor
          ? ['cluster']
          : gpuOrbitPair
            ? ['indexed', 'cluster']
            : detailOnly
              ? ['detail']
              : ['coarse', 'detail'],
      orbitDiagnostics,
      gpuOrbitPair,
      retainPredecessor,
      admissionCandidate,
      admissionLifecycle,
      auditSharedRoot,
      rootCadence,
      nearCadence,
      clearNearDemand,
      setPhase: (value) => {
        phase = value;
      },
    });
  } else {
    const page = await browser.newPage({ viewport: null });
    page.on('pageerror', (error) => report.errors.push(error.message));
    await page.goto(`http://127.0.0.1:${host.address().port}`);
    const initialize = (pose) =>
      page.evaluate(
        async ({ pose }) => {
          const { Viewer } = await import('/mapzeta.js');
          window.errors = [];
          window.viewer = await Viewer.create('stage', {
            width: screen.width,
            height: screen.height,
            pixelRatio: 1,
            globe: false,
            clearColor: [0.025, 0.035, 0.05, 1],
            camera: { view: pose },
            hdrConfiguration: {
              enabled: true,
              pipeline: 'unreal',
              unreal: { exposure: { physicalCamera: false, compensation: 0 } },
            },
            antiAliasingConfiguration: { mode: 'taa' },
            resourceCache: { applicationId: 'mztt-viewer-acceptance', partitionId: 'test', enabled: true },
          });
          for (const event of ['error', 'hdrerror', 'antiAliasingerror']) {
            window.viewer.addEventListener(event, (error) =>
              window.errors.push(error.message ?? String(error.error))
            );
          }
        },
        { pose }
      );
    await initialize(detailCatalog === undefined ? visiblePose : farPose);
    const waitFor = async (draws, after = -1, details = false, maxBuffers) =>
      page.evaluate(
        async ({ draws, after, details, maxBuffers }) => {
          const limit = performance.now() + 15000;
          let sample;
          do {
            sample = await window.viewer.inspect();
            if (window.errors.length) throw new Error(window.errors.join('\n'));
            if (sample.gpu.fineErrors > 0)
              throw new Error('MZTT fine page preparation failed: ' + JSON.stringify(sample.gpu));
            if (
              (details
                ? sample.gpu.draws > 0 && sample.gpu.fineClusters > 0
                : sample.gpu.draws === draws && !sample.gpu.fineClusters) &&
              (maxBuffers === undefined || sample.gpu.buffers <= maxBuffers) &&
              sample.frameSerial > after &&
              sample.hdr?.status === 'ready' &&
              sample.antiAliasing?.status === 'ready' &&
              sample.antiAliasing?.active?.mode === 'taa'
            )
              return sample;
            await new Promise((done) => setTimeout(done, 25));
          } while (performance.now() < limit);
          throw new Error('Viewer did not reach requested model state: ' + JSON.stringify(sample));
        },
        { draws, after, details, maxBuffers }
      );
    report.baseline = await waitFor(0);
    const addModel = () =>
      page.evaluate(
        async (descriptor) => {
          const cache = await window.viewer.scene.resourceCache.createCachePolicy({
            id: 'tower',
            authPartition: 'public',
            category: 'model',
            contentRevision: '03-v1',
          });
          window.cache = cache;
          window.model = await window.viewer.scene.models.load({
            type: 'mztt',
            url: '/tile.mztt',
            mztt: descriptor,
            cache,
          });
          return await window.model.inspect();
        },
        { byteLength: identity.bytes, bounds, detailCatalog }
      );
    report.model = await addModel();
    report.visible = await waitFor(197, report.baseline.frameSerial);
    await page.screenshot({ path: resolve(evidence, 'visible.png') });
    if (detailCatalog !== undefined) {
      assert.deepEqual(
        report.traffic.map(({ path }) => path),
        ['/tile.mztt']
      );
      phase = 'zoom-in';
      await page.evaluate((pose) => window.viewer.camera.setView(pose), visiblePose);
      report.near = await waitFor(0, report.visible.frameSerial, true);
      await page.screenshot({ path: resolve(evidence, 'near.png') });
      assert.ok(report.traffic.some(({ type, phase }) => type === 'geometry' && phase === 'zoom-in'));
      phase = 'zoom-out';
      await page.evaluate((pose) => window.viewer.camera.setView(pose), farPose);
      report.zoomedOut = await waitFor(197, report.near.frameSerial);
      assert.equal(report.zoomedOut.gpu.fineClusters, 0);
      phase = 'zoom-again';
      await page.evaluate((pose) => window.viewer.camera.setView(pose), visiblePose);
      report.nearAgain = await waitFor(0, report.zoomedOut.frameSerial, true);
      assert.ok(report.nearAgain.gpu.fineClusters > 0);
    }
    phase = 'outside';
    await page.evaluate((pose) => window.viewer.camera.setView(pose), awayPose);
    report.outside = await waitFor(0, report.visible.frameSerial, false, report.baseline.gpu.buffers);
    await page.screenshot({ path: resolve(evidence, 'outside.png') });
    phase = 'return';
    await page.evaluate(
      (pose) => window.viewer.camera.setView(pose),
      detailCatalog === undefined ? visiblePose : farPose
    );
    report.restored = await waitFor(197, report.outside.frameSerial);
    await page.screenshot({ path: resolve(evidence, 'restored.png') });
    if (detailCatalog !== undefined) {
      phase = 'refine-after-retirement';
      await page.evaluate((pose) => window.viewer.camera.setView(pose), visiblePose);
      report.recoveredFine = await waitFor(0, report.restored.frameSerial, true);
    }
    report.cache = await page.evaluate(() => window.viewer.scene.resourceCache.getStats(window.cache));
    report.closed = await page.evaluate(async () => {
      const snapshot = await window.model.destroy();
      await window.viewer.destroy();
      return snapshot;
    });
    report.errors.push(...(await page.evaluate(() => window.errors)));
    if (detailCatalog !== undefined) {
      phase = 'new-worker';
      const before = report.traffic.length;
      await initialize(farPose);
      await addModel();
      report.reopenedCoarse = await waitFor(197);
      await page.evaluate((pose) => window.viewer.camera.setView(pose), visiblePose);
      report.reopenedFine = await waitFor(0, report.reopenedCoarse.frameSerial, true);
      report.reopenedCache = await page.evaluate(() =>
        window.viewer.scene.resourceCache.getStats(window.cache)
      );
      const earlier = new Set(report.traffic.slice(0, before).map(({ path, range }) => path + ' ' + range));
      report.reopenedHttp = report.traffic.slice(before);
      assert.ok(report.reopenedCache.hits >= 4);
      assert.ok(report.reopenedHttp.every(({ path, range }) => !earlier.has(path + ' ' + range)));
      await page.evaluate(async () => {
        await window.model.destroy();
        await window.viewer.destroy();
      });
      report.errors.push(...(await page.evaluate(() => window.errors)));
    }
    assert.equal(report.model.status, 'ready');
    assert.ok(report.visible.gpu.buffers - report.outside.gpu.buffers >= 567);
    assert.equal(report.restored.gpu.draws, 197);
    assert.deepEqual(
      report.traffic.filter(({ path }) => path === '/tile.mztt').map(({ bytes }) => bytes),
      [packet.length]
    );
    if (detailCatalog === undefined) {
      assert.equal(report.cache.writes, 1);
    } else {
      assert.ok(report.cache.writes > 1);
      assert.ok(
        report.traffic.filter(({ type }) => type === 'geometry').length < preparedRoots.storage.pages
      );
      assert.ok(report.traffic.filter(({ type }) => type === 'catalog').length === 1);
      const earlier = new Set(
        report.traffic
          .filter(({ type, phase }) => type === 'geometry' && phase !== 'refine-after-retirement')
          .map(({ path, range }) => path + ' ' + range)
      );
      const reconsidered = report.traffic.filter(
        ({ type, phase }) => type === 'geometry' && phase === 'refine-after-retirement'
      );
      assert.ok(reconsidered.every(({ path, range }) => !earlier.has(path + ' ' + range)));
    }
    assert.equal(report.cache.hits, 0);
    assert.equal(report.closed.status, 'destroyed');
    assert.deepEqual(report.errors, []);
    report.status = 'passed';
  }
} catch (error) {
  process.exitCode = 1;
  report.status = 'failed';
  report.failure = error.stack ?? String(error);
  process.stderr.write(report.failure + '\n');
} finally {
  await browser?.close();
  if (monitor !== undefined) {
    monitor.child.kill();
    report.telemetryStatus = await monitor.done;
    await writeFile(resolve(evidence, 'gpu-samples.json'), JSON.stringify(monitor.rows, null, 2) + '\n');
  }
  if (host.listening) await closeServer(host);
  const file = resolve(evidence, 'results.json');
  await writeFile(file, JSON.stringify(report, null, 2) + '\n');
  process.stdout.write(`${report.status}: ${file}\n`);
}
