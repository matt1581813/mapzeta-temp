import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdir, open, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { closeServer, projectRoot, readProjectConfig } from './projectTools.mjs';

const assets = resolve(process.argv[2]);
const output = resolve(process.argv[3], new Date().toISOString().replace(/[:.]/g, '-'));
const residencyCandidate = process.argv[4] === '--residency';
const render = process.argv[4] === '--render' || residencyCandidate;
const fixture = residencyCandidate
  ? 'tests/browser/mzttCache/residencySceneWorker.ts'
  : '.tmp/.build/mzttSegment03Residency-20261124/sceneWorker.ts';
const result = { status: 'running', render, residencyCandidate, requests: [], pageErrors: [], runs: {} };
await mkdir(output, { recursive: true });

let context;
let host;
let watchdog;
try {
  const receipt = JSON.parse(await readFile(resolve(assets, 'assetReceipt.json'), 'utf8'));
  const [packetBytes, detailBytes] = await Promise.all([
    readFile(resolve(assets, 'full03Meshopt.mztt')),
    readFile(resolve(assets, 'detailIndex.bin')),
  ]);
  const packetInfo = { byteLength: packetBytes.length };
  result.packet = packetInfo;
  let bounds;
  if (residencyCandidate) {
    const manifestPath = resolve(dirname(resolve(process.argv[5])), 'viewer.json');
    const manifestBytes = await readFile(manifestPath);
    bounds = JSON.parse(manifestBytes).bounds;
  }
  let native;
  if (process.argv[5] !== undefined) {
    const catalog = JSON.parse(await readFile(resolve(process.argv[5]), 'utf8'));
    const model = catalog.resources[0];
    const detail = model.open.geometry.details[0];
    const route = catalog.transport.find(
      (entry) =>
        entry.path === new URL(detail.url).pathname &&
        entry.storedByteOffset === detail.storedByteOffset &&
        entry.storedByteLength === detail.storedByteLength
    );
    const file = await open(route.file, 'r');
    const bytes = Buffer.alloc(detail.storedByteLength);
    try {
      assert.equal((await file.stat()).size, detail.containerByteLength);
      assert.equal(
        (await file.read(bytes, 0, bytes.length, detail.storedByteOffset)).bytesRead,
        bytes.length
      );
    } finally {
      await file.close();
    }
    native = { detail, bytes };
    result.nativeAsset = {
      ...detail,
      path: route.file,
      model: model.id,
    };
  }
  const built = await build({
    absWorkingDir: projectRoot,
    entryPoints: {
      resourceWorker: 'tests/browser/mzttCache/worker.mjs',
      ...(render ? { sceneWorker: fixture } : {}),
    },
    outdir: output,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    loader: { '.wgsl': 'text' },
    write: false,
    metafile: true,
    define: { __MZTT_PACKET__: JSON.stringify(packetInfo) },
  });
  result.build = Object.keys(built.metafile.inputs).filter((name) => !name.startsWith('<define:'));
  const scripts = new Map(built.outputFiles.map((file) => [file.path.split(/[\\/]/).pop(), file.contents]));
  const html =
    '<!doctype html><meta charset="utf-8"><title>MZTT 缓存验收</title>' +
    '<style>html,body{margin:0;overflow:hidden;background:black}canvas{display:block;width:100vw;height:100vh}' +
    '#label{position:absolute;top:0;left:0;background:#17232f;color:white;padding:5px}</style>' +
    '<canvas></canvas><div id="label">MZTT 03 段缓存验收</div>';
  let sawPendingRange;
  const pendingRange = new Promise((resolve) => {
    sawPendingRange = resolve;
  });
  host = createServer((request, response) => {
    const { pathname } = new URL(request.url, 'http://127.0.0.1');
    const headers = { 'cache-control': 'max-age=3600' };
    if (pathname === '/')
      return response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(html);
    const file = pathname.slice(1);
    if (scripts.has(file))
      return response.writeHead(200, { 'content-type': 'text/javascript' }).end(scripts.get(file));
    if (pathname === '/favicon.ico') return response.writeHead(204).end();
    if (pathname === '/wait-for-range') {
      void pendingRange.then(() => response.writeHead(204, { 'cache-control': 'no-store' }).end());
      return;
    }
    if (pathname === '/native-page.bin' && native !== undefined) {
      const { detail, bytes } = native;
      const interval = `${detail.storedByteOffset}-${detail.storedByteOffset + bytes.length - 1}`;
      if (request.headers.range !== `bytes=${interval}`) return response.writeHead(416).end();
      result.requests.push({ pathname, range: request.headers.range, status: 206, bytes: bytes.length });
      return response
        .writeHead(206, {
          ...headers,
          'content-range': `bytes ${interval}/${detail.containerByteLength}`,
          'content-length': bytes.length,
        })
        .end(bytes);
    }
    let bytes = pathname.endsWith('/tile.mztt') ? packetBytes : detailBytes;
    let status = 200;
    const range = request.headers.range;
    if (range !== undefined && !pathname.startsWith('/status/')) {
      const match = /^bytes=(\d+)-(\d+)$/.exec(range);
      const start = Number(match?.[1]);
      const end = Number(match?.[2]);
      if (match === null || start > end || end >= bytes.length) return response.writeHead(416).end();
      headers['content-range'] =
        `bytes ${start + Number(pathname.startsWith('/range/'))}-${end}/${bytes.length}`;
      bytes = bytes.subarray(start, end + 1);
      if (pathname.startsWith('/length/')) bytes = bytes.subarray(0, bytes.length - 1);
      if (pathname.startsWith('/codec/')) {
        bytes = Buffer.from(bytes);
        bytes[0] = 0;
      }
      status = 206;
    }
    if (pathname === '/slow/detailIndex.bin') {
      const record = { pathname, range, status: 'held', bytes: 0, canceled: false };
      result.requests.push(record);
      const timer = setTimeout(() => response.writeHead(504).end(), 8000);
      response.once('close', () => {
        clearTimeout(timer);
        record.canceled = !response.writableEnded;
      });
      sawPendingRange();
      return;
    }
    result.requests.push({ pathname, range, status, bytes: bytes.length });
    response.writeHead(status, { ...headers, 'content-length': bytes.length }).end(bytes);
  });
  await new Promise((done, fail) => {
    host.once('error', fail);
    host.listen(0, '127.0.0.1', done);
  });
  const origin = `http://127.0.0.1:${host.address().port}`;
  const packet = { ...packetInfo, url: origin + '/tile.mztt' };
  const first = receipt.ranges[0];
  const probe = {
    url: origin + '/detailIndex.bin',
    page: 0,
    byteLength: first.bytes,
    range: { offset: first.offset, total: detailBytes.length },
  };
  const probes = [
    { ...probe, kind: 'geometry' },
    { ...probe, kind: 'texture', mip: 2 },
    { ...probe, kind: 'texture', mip: 3 },
  ];
  const nativePage =
    native === undefined
      ? undefined
      : {
          resource: {
            url: origin + '/native-page.bin',
            kind: 'geometry',
            page: native.detail.pageIndex,
            byteLength: native.bytes.length,
            range: { offset: native.detail.storedByteOffset, total: native.detail.containerByteLength },
          },
          paddedByteLength: native.detail.paddedByteLength,
          decodedByteLength: native.detail.byteLength,
        };
  const config = await readProjectConfig('tools/projectConfig.json');
  const launch = () =>
    chromium.launchPersistentContext(resolve(output, 'chrome-profile'), {
      executablePath: config.tests.browserExecutable,
      headless: !render,
      viewport: null,
      args: ['--force-device-scale-factor=1', '--js-flags=--max-old-space-size=512 --max-semi-space-size=8'],
      timeout: 15000,
    });
  context = await launch();
  watchdog = setTimeout(() => {
    void context.close();
  }, 90000);
  for (const mode of ['disabled', 'cold', 'warm', 'isolated', 'budget', 'revision', 'cancel', 'invalid', 'sourceScope']) {
    if (mode === 'warm') {
      await context.close();
      context = await launch();
      result.browserRestartedBeforeWarm = true;
    }
    const page = await context.newPage();
    page.on('pageerror', (error) => result.pageErrors.push(error.message));
    await page.goto(origin);
    const cursor = result.requests.length;
    const report = await page.evaluate(
      (input) =>
        new Promise((done, fail) => {
          const worker = new Worker('/resourceWorker.js', { type: 'module' });
          worker.onerror = (event) => {
            worker.terminate();
            fail(new Error(event.message));
          };
          worker.onmessage = ({ data }) => {
            worker.terminate();
            if (data.type === 'result') done(data.result);
            else fail(new Error(data.message));
          };
          worker.postMessage(input);
        }),
      { mode, packet, probes, nativePage }
    );
    result.runs[mode] = { ...report, requests: result.requests.slice(cursor) };
    await page.close();
  }

  const { disabled, cold, warm, isolated, budget, revision, cancel, invalid } = result.runs;
  assert.deepEqual(disabled.databases, []);
  for (const run of [disabled, cold, warm, isolated, budget, revision]) {
    assert.equal(run.geometries, 197);
    assert.equal(run.sameTile, true);
    assert.equal(run.sameRange, true);
    assert.equal(run.firstRangeBytes, first.decoded);
    assert.equal(run.metadataBytes, 118240);
    assert.equal(run.stats.index.memoryHits, 1);
  }
  const extra = Number(native !== undefined);
  assert.equal(cold.requests.length, 6 + extra);
  assert.equal(cold.stats.index.networkLoads, 1);
  assert.equal(cold.stats.resources.storageHits, 1);
  assert.equal(cold.stats.resources.bytes, first.bytes + (native?.bytes.length ?? 0));
  assert.equal(cold.recoveredFromNewBuffer, true);
  assert.equal(cold.recoveredRangeBytes, first.decoded);
  assert.equal(cold.secondRangeBytes, receipt.ranges[1].decoded);
  assert.equal(cold.stats.resources.evictions, 5);
  assert.equal(cold.disk.entries, 6 + extra);
  assert.equal(warm.requests.length, 0);
  assert.equal(warm.stats.index.storageHits, 1);
  assert.equal(warm.stats.resources.storageHits, 5 + extra);
  assert.equal(warm.rootBytes, cold.rootBytes);
  assert.equal(warm.secondRangeBytes, cold.secondRangeBytes);
  assert.deepEqual(cold.assetLengths, [first.bytes, first.bytes, first.bytes]);
  assert.deepEqual(warm.assetLengths, cold.assetLengths);
  if (native !== undefined) {
    assert.deepEqual(cold.realPage, { stored: native.bytes.byteLength, decoded: native.detail.byteLength });
    assert.deepEqual(warm.realPage, cold.realPage);
  }
  assert.equal(isolated.requests.length, 2);
  assert.equal(isolated.stats.index.storageHits + isolated.stats.resources.storageHits, 0);
  assert.equal(budget.requests.length, 3);
  assert.equal(budget.afterIndexEviction.index.evictions, 1);
  assert.equal(budget.afterIndexEviction.resources.evictions, 0);
  assert.equal(budget.stats.index.storageHits, 1);
  assert.equal(budget.restoredTile, true);
  assert.equal(budget.preservedRange, true);
  assert.equal(revision.update, 'changed');
  assert.equal(revision.afterInvalidation.index.bytes, 0);
  assert.equal(revision.afterInvalidation.resources.bytes, 0);
  assert.match(revision.staleTile.message, /expired cache generation/);
  assert.equal(revision.next.index.networkLoads, 1);
  assert.equal(revision.next.resources.networkLoads, 1);
  assert.equal(revision.next.index.entries + revision.next.resources.entries, 0);
  assert.equal(revision.disk.entries, 2);
  assert.equal(result.runs.sourceScope.keptRoot, true);
  assert.equal(result.runs.sourceScope.keptIndex, true);
  assert.equal(result.runs.sourceScope.replacement, true);
  assert.match(result.runs.sourceScope.staleRoutes.message, /expired cache generation/);
  assert.equal(cancel.update, 'changed');
  assert.equal(cancel.pending.name, 'AbortError');
  assert.equal(cancel.stats.index.bytes + cancel.stats.resources.bytes, 0);
  assert.equal(cancel.disk.entries, 0);
  assert.deepEqual(
    invalid.failures.map(({ name }) => name),
    ['ResourceRequestError', 'RangeError', 'RangeError', 'Error']
  );
  assert.match(invalid.failures[1].message, /Content-Range/);
  assert.match(invalid.failures[2].message, /length/);
  assert.match(invalid.failures[3].message, /malformed|invalid|decode/i);
  assert.equal(invalid.stats.resources.entries, 0);
  assert.equal(invalid.disk.writes, 4);
  assert.equal(invalid.disk.entries, 2);
  assert.equal(invalid.disk.bytes, packetInfo.byteLength * 2);

  if (render) {
    result.scene = [];
    for (const mode of residencyCandidate ? ['cold', 'warm', 'shared'] : ['cold', 'warm']) {
      const page = await context.newPage();
      page.on('pageerror', (error) => result.pageErrors.push(error.message));
      await page.goto(origin);
      const setup = await page.evaluate((label) => {
        const match = document.querySelector('#label');
        match.textContent = 'MZTT 03 段缓存验收';
        const canvas = document.querySelector('canvas');
        canvas.width = screen.width;
        canvas.height = screen.height;
        const offscreen = canvas.transferControlToOffscreen();
        const worker = new Worker('/sceneWorker.js', { type: 'module' });
        const messages = [];
        worker.onmessage = ({ data }) => messages.push(data);
        worker.onerror = (event) => messages.push({ type: 'failure', message: event.message });
        window.mztt = { worker, messages };
        worker.postMessage({ type: 'initialize', canvas: offscreen }, [offscreen]);
        return { label, width: canvas.width, height: canvas.height };
      }, mode);
      const sceneMessage = async (type, after = 0) => {
        const handle = await page.waitForFunction(
          ({ target, after }) =>
            window.mztt.messages.slice(after).find((item) => item.type === 'failure' || item.type === target),
          { target: type, after },
          { timeout: 25000 }
        );
        const message = await handle.jsonValue();
        assert.notEqual(message.type, 'failure', message.message);
        return message;
      };
      const initialized = await sceneMessage('ready');
      assert.equal(initialized.adapter.vendor, 'nvidia');
      const command = (type, fields = {}) =>
        page.evaluate(
          ({ type, fields }) => {
            const { worker, messages } = window.mztt;
            worker.postMessage({ type, ...fields });
            return messages.length;
          },
          { type, fields }
        );
      await command('load', {
        url: packet.url,
        label: 'cache',
        mode: 'batch',
        bounds,
        shared: mode === 'shared',
      });
      const submit = await sceneMessage('submitted');
      assert.equal(submit.draws, mode === 'shared' ? 394 : 197);
      assert.equal(submit.resource.index[mode === 'cold' ? 'networkLoads' : 'storageHits'], 1);
      const waitForPresentation = () =>
        page.evaluate(
          () =>
            new Promise((done) => {
              let remaining = 6;
              const next = () => (--remaining === 0 ? done() : requestAnimationFrame(next));
              requestAnimationFrame(next);
            })
        );
      const residency = async () => {
        const after = await page.evaluate(() => {
          const { worker, messages } = window.mztt;
          worker.postMessage({ type: 'sampleMemory' });
          return messages.length;
        });
        return await sceneMessage('residency', after);
      };
      await waitForPresentation();
      const image = await page.screenshot({ path: resolve(output, `${mode}.png`), timeout: 12000 });
      const nonBackground = (image) =>
        page.evaluate(async (png) => {
          const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + png)).blob());
          const surface = new OffscreenCanvas(192, 108);
          const context = surface.getContext('2d');
          context.drawImage(image, 0, 0, surface.width, surface.height);
          image.close();
          const data = context.getImageData(0, 10, surface.width, surface.height - 10).data;
          const background = data.slice(-4);
          let different = 0;
          for (let pixel = 0; pixel < data.length; pixel += 4) {
            if (
              data[pixel] !== background[0] ||
              data[pixel + 1] !== background[1] ||
              data[pixel + 2] !== background[2]
            ) {
              different++;
            }
          }
          return different;
        }, image.toString('base64'));
      const sample = await nonBackground(image);
      assert.ok(sample > 100, 'The screenshot did not contain enough non-background model pixels.');
      if (mode === 'warm') {
        const visible = await residency();
        await page.evaluate(() => window.mztt.worker.postMessage({ type: 'lookAway' }));
        await waitForPresentation();
        const awayImage = await page.screenshot({
          path: resolve(output, 'out-of-frustum.png'),
          timeout: 12000,
        });
        const outside = await residency();
        const outsidePixels = await nonBackground(awayImage);
        assert.equal(outsidePixels, 0);
        assert.ok(outside.frameSerial > visible.frameSerial, 'No new frame after turning away.');
        const cursor = result.requests.length;
        const returnCursor = await command('measure', { mode: 'static' });
        const restored = residencyCandidate ? await sceneMessage('submitted', returnCursor) : undefined;
        await waitForPresentation();
        const returnImage = await page.screenshot({ path: resolve(output, 'returned.png'), timeout: 12000 });
        const returned = await residency();
        assert.ok(returnImage.equals(image));
        result.frustum = {
          visible,
          outside,
          returned,
          outsidePixels,
          returnedResourceRequests: result.requests.slice(cursor),
          releasedBytes: visible.trackedBytes - outside.trackedBytes,
          residencyReleased: outside.trackedBytes < visible.trackedBytes,
          restored,
        };
        if (residencyCandidate) {
          assert.equal(visible.trackedBytes, 10689552);
          assert.equal(outside.draws, 0);
          assert.equal(outside.trackedBytes, 0);
          assert.equal(outside.trackedCount, 0);
          assert.equal(outside.retirements, 1);
          assert.equal(restored.draws, 197);
          assert.equal(returned.trackedBytes, visible.trackedBytes);
          assert.equal(restored.resource.index.memoryHits, submit.resource.index.memoryHits + 1);
          assert.equal(restored.resource.index.storageHits, submit.resource.index.storageHits);
          assert.deepEqual(result.frustum.returnedResourceRequests, []);
          assert.equal(restored.rootSubmits - submit.rootSubmits, 6);

          await command('lookAway');
          await waitForPresentation();
          await command('holdPublication');
          const holdCursor = await command('measure');
          await sceneMessage('publicationHeld', holdCursor);
          const held = await residency();
          assert.equal(held.installing, true);
          assert.equal(held.draws, 0);
          assert.equal(held.trackedBytes, visible.trackedBytes);
          await command('lookAway');
          await waitForPresentation();
          const canceled = await residency();
          assert.equal(canceled.canceled, 1);
          assert.equal(canceled.adoptions, returned.adoptions);
          assert.equal(canceled.draws, 0);
          assert.equal(canceled.trackedBytes, 0);
          const final = await sceneMessage('submitted', await command('measure'));
          assert.equal(final.adoptions, returned.adoptions + 1);
          assert.equal(final.draws, 197);
          assert.deepEqual(result.requests.slice(cursor), []);
          result.cancellation = { held, canceled, recovered: final };
        }
      } else if (mode === 'shared') {
        const both = await residency();
        await command('measure');
        await waitForPresentation();
        const one = await residency();
        const oneImage = await page.screenshot({
          path: resolve(output, 'shared-one-visible.png'),
          timeout: 12000,
        });
        assert.ok(oneImage.equals(await readFile(result.scene[0].imagePath)));
        await command('lookAway');
        await waitForPresentation();
        const none = await residency();
        assert.deepEqual([both.visible, one.visible, none.visible], [2, 1, 0]);
        assert.deepEqual([both.draws, one.draws, none.draws], [394, 197, 0]);
        assert.deepEqual([both.trackedBytes, one.trackedBytes, none.trackedBytes], [10689552, 10689552, 0]);
        assert.equal(one.rootSubmits, both.rootSubmits);
        assert.deepEqual([both.retirements, one.retirements, none.retirements], [0, 0, 1]);
        result.shared = { both, one, none };
      }
      await page.evaluate(() => window.mztt.worker.postMessage({ type: 'close' }));
      const closed = await sceneMessage('closed');
      assert.equal(closed.buffers + closed.textures + closed.metadata.pending, 0);
      result.scene.push({
        mode,
        setup,
        initialized,
        submit,
        closed,
        nonBackgroundSamplePixels: sample,
        imagePath: resolve(output, `${mode}.png`),
      });
      await page.close();
    }
    assert.deepEqual(await readFile(result.scene[0].imagePath), await readFile(result.scene[1].imagePath));
  }
  assert.deepEqual(result.pageErrors, []);
  result.status = 'passed';
} catch (error) {
  result.status = 'failed';
  result.failure = error.stack ?? String(error);
  process.exitCode = 1;
} finally {
  clearTimeout(watchdog);
  await context?.close();
  if (host?.listening) await closeServer(host);
  await writeFile(resolve(output, 'results.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(`${result.status}: ${resolve(output, 'results.json')}\n`);
  if (result.failure !== undefined) process.stderr.write(result.failure + '\n');
}
