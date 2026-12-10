import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { chromium } from 'playwright-core';
import { startServer, closeServer } from '../projectTools.mjs';
import { readPrimaryDisplayMode } from '../performance/readPrimaryDisplayMode.mjs';
import { readEvidenceBytes } from './runCompletion.mjs';

/** Verify only the actual formal default entry, after main review authorizes its production build. */
export async function main(configPath, action = 'prepare') {
  assert.ok(getHeapStatistics().heap_size_limit <= 2304 * 1024 * 1024, 'Use --max-old-space-size=2000');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  await mkdir(config.outputDirectory, { recursive: true });
  const budgetPath = resolve(config.outputDirectory, 'budget.json');
  if (action === 'prepare') {
    await writeFile(
      budgetPath,
      JSON.stringify(
        {
          status: 'prepared',
          browserStarts: 0,
          maximumBrowserStarts: 1,
          maximumMs: config.timeoutMs,
          source: 'task revision 5 formal production entry verification',
        },
        null,
        2
      ) + '\n',
      { flag: 'wx' }
    );
    return;
  }
  assert.equal(action, 'run');
  const budget = JSON.parse(await readFile(budgetPath, 'utf8'));
  assert.equal(budget.status, 'prepared');
  assert.equal(budget.browserStarts, 0);
  const quantitative = JSON.parse(
    await readFile(resolve(config.supplementDirectory, 'quantitative.json'), 'utf8')
  );
  assert.equal(quantitative.status, 'passed', 'Supplementary quantitative gate must pass first');
  const supplementaryConfig = JSON.parse(
    await readFile('tools/temporalFramework/completionConfig.json', 'utf8')
  );
  assert.ok(
    (await readEvidenceBytes(supplementaryConfig)) + 67108864 <= config.maximumEvidenceBytes,
    'Formal evidence reserve does not fit shared 2GiB budget'
  );
  const metadata = JSON.parse(await readFile(config.buildMetadataPath, 'utf8'));
  const nativeInputs = new Map(
    JSON.parse(await readFile(resolve(config.supplementDirectory, 'buildInputs.json'), 'utf8')).candidate.map(
      (entry) => [entry.path, entry]
    )
  );
  for (const source of metadata.sources) {
    const path = source.path.replaceAll('\\', '/');
    if (path.startsWith('src/'))
      assert.equal(
        source.sha256,
        _sha(await readFile(resolve(config.candidateDirectory, path))),
        'Formal build source differs from tested candidate: ' + path
      );
    else if (nativeInputs.has(path))
      assert.equal(
        source.sha256,
        nativeInputs.get(path).sha256,
        'Formal common dependency differs from native input: ' + path
      );
  }
  const outputs = new Map(metadata.outputs.map((entry) => [entry.path.replaceAll('\\', '/'), entry]));
  for (const output of metadata.outputs)
    assert.equal(_sha(await readFile(output.path)), output.sha256, 'Formal output drift: ' + output.path);
  const display = await readPrimaryDisplayMode();
  const report = {
    status: 'running',
    display,
    states: [],
    responses: [],
    workers: [],
    errors: [],
    scope:
      'Unmodified formal main/Scene/Resource bundles, public Viewer API, default Worker addressing; no per-Worker GPU/resource probe',
  };
  let browser, host, watchdog;
  try {
    budget.status = 'running';
    budget.browserStarts = 1;
    budget.startedAt = new Date().toISOString();
    await _json(budgetPath, budget);
    browser = await chromium.launch({
      executablePath: config.browserExecutable,
      headless: false,
      args: [
        '--enable-unsafe-webgpu',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--proxy-server=http://127.0.0.1:9',
        '--proxy-bypass-list=127.0.0.1;localhost',
        '--js-flags=--max-old-space-size=2048',
      ],
    });
    watchdog = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close();
    }, config.timeoutMs);
    host = await startServer('127.0.0.1', 0);
    const context = await browser.newContext({
      viewport: { width: display.physicalWidth, height: display.physicalHeight },
      deviceScaleFactor: 1,
    });
    const responses = [];
    context.on('response', (response) => {
      const url = new URL(response.url());
      if (!url.pathname.startsWith('/dist/') || !url.pathname.endsWith('.js')) return;
      const work = (async () => {
        const path = url.pathname.slice(1);
        const expected = outputs.get(path);
        assert.ok(expected, 'Loaded script absent from formal manifest: ' + path);
        const bytes = await response.body();
        const sha256 = _sha(bytes);
        assert.equal(sha256, expected.sha256, 'HTTP response identity: ' + path);
        report.responses.push({ path, status: response.status(), sha256, bytes: bytes.length });
      })();
      responses.push(work);
      void work.catch((error) => report.errors.push(String(error)));
    });
    const page = await context.newPage();
    page.on('pageerror', (error) => report.errors.push(error.message));
    page.on('worker', (worker) => {
      const entry = { url: worker.url(), closed: false };
      report.workers.push(entry);
      worker.on('close', () => {
        entry.closed = true;
      });
    });
    await page.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.origin === host.url || ['data:', 'blob:'].includes(url.protocol)) await route.continue();
      else {
        report.errors.push('Unexpected request ' + url.href);
        await route.abort();
      }
    });
    await page.goto(host.url + '/tests/browser/temporalFramework/formal.html');
    await page.waitForFunction(() => window.initialize !== undefined);
    report.initial = await page.evaluate((size) => window.initialize(size), {
      width: display.physicalWidth,
      height: display.physicalHeight,
    });
    assert.equal(report.initial.width, display.physicalWidth);
    assert.equal(report.initial.height, display.physicalHeight);
    const cdp = await browser.newBrowserCDPSession();
    report.browserGpuInfo = await cdp.send('SystemInfo.getInfo');
    report.adapterLimit =
      'Browser GPU information is not a per-Worker adapter observation; actual Worker NVIDIA identity is established by the separate supplementary probe group.';
    const fullExtent = { width: display.physicalWidth, height: display.physicalHeight };
    await _settled(page, 'cesium', 'off', fullExtent);
    await _capture(page, config, 'cesium-off-initial');
    for (const [hdr, aa] of [
      ['cesium', 'taa'],
      ['unreal', 'taa'],
      ['unreal', 'off'],
      ['cesium', 'off'],
    ]) {
      await page.evaluate(
        async ({ hdr, aa }) => {
          await viewer.scene.updateHdrConfiguration({
            enabled: true,
            pipeline: hdr,
            unreal: { exposure: { physicalCamera: false, compensation: 0 } },
          });
          await viewer.scene.updateAntiAliasingConfiguration({ mode: aa });
        },
        { hdr, aa }
      );
      const state = await _settled(page, hdr, aa, fullExtent);
      report.states.push({ hdr, aa, state });
      await page.evaluate(
        (value) => window.setPhase(value),
        `${hdr} HDR · ${aa} · ${state.width}×${state.height}`
      );
      await _capture(page, config, hdr + '-' + aa);
    }
    await page.evaluate((size) => viewer.resize(size.width - 16, size.height - 16, 1), {
      width: display.physicalWidth,
      height: display.physicalHeight,
    });
    report.resized = await _settled(page, 'cesium', 'off', {
      width: display.physicalWidth - 16,
      height: display.physicalHeight - 16,
    });
    assert.equal(report.resized.width, display.physicalWidth - 16);
    await _capture(page, config, 'resized');
    await page.evaluate((size) => viewer.resize(size.width, size.height, 1), {
      width: display.physicalWidth,
      height: display.physicalHeight,
    });
    report.restored = await _settled(page, 'cesium', 'off', fullExtent);
    assert.equal(report.restored.width, display.physicalWidth);
    await _capture(page, config, 'cesium-off-restored');
    await Promise.all(responses);
    for (const path of ['dist/mapzeta.js', 'dist/workers/sceneWorker.js', 'dist/workers/resourceWorker.js'])
      assert.ok(
        report.responses.some((entry) => entry.path === path),
        'Actual default loaded script: ' + path
      );
    assert.equal(report.workers.length, 2);
    assert.ok(report.workers.every((entry) => new URL(entry.url).pathname.startsWith('/dist/workers/')));
    await page.evaluate(() => viewer.destroy());
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline && report.workers.some((entry) => !entry.closed))
      await new Promise((complete) => setTimeout(complete, 20));
    assert.ok(
      report.workers.every((entry) => entry.closed),
      'Both real default Workers close'
    );
    report.pageErrors = await page.evaluate(() => window.errors);
    assert.deepEqual(report.pageErrors, []);
    assert.deepEqual(report.errors, []);
    report.status = 'formal-entry-passed-image-review-pending';
    budget.status = 'completed';
    await context.close();
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack ?? String(error);
    budget.status = budget.browserStarts === 0 ? 'prepared' : 'failed';
    throw error;
  } finally {
    clearTimeout(watchdog);
    if (browser !== undefined) await browser.close();
    if (host !== undefined) await closeServer(host.server);
    report.nodeMemory = process.memoryUsage();
    await _json(resolve(config.outputDirectory, 'results.json'), report);
    await _json(budgetPath, budget);
  }
}

async function _settled(page, hdr, aa, extent) {
  const deadline = Date.now() + 20000;
  let first;
  while (Date.now() < deadline) {
    const state = await page.evaluate(() => viewer.inspect());
    assert.deepEqual(await page.evaluate(() => window.errors), []);
    assert.notEqual(state.hdr?.status, 'failed');
    assert.notEqual(state.antiAliasing?.status, 'failed');
    if (
      state.hdr?.status === 'ready' &&
      state.hdr.active.pipeline === hdr &&
      state.antiAliasing?.active?.mode === aa &&
      ['ready', 'disabled'].includes(state.antiAliasing.status) &&
      state.width === extent.width &&
      state.height === extent.height &&
      state.hdr.activeRevision === state.hdr.revision &&
      state.antiAliasing.activeRevision === state.antiAliasing.revision
    ) {
      first ??= state.frameSerial;
      if (state.frameSerial >= first + 16) return state;
    } else first = undefined;
    await new Promise((complete) => setTimeout(complete, 20));
  }
  throw new Error('Formal public state did not settle');
}
async function _capture(page, config, label) {
  await page.evaluate(() => {
    document.getElementById('status').style.visibility = 'hidden';
  });
  try {
    await page.locator('canvas').screenshot({ path: resolve(config.outputDirectory, label + '.png') });
  } finally {
    await page.evaluate(() => {
      document.getElementById('status').style.visibility = 'visible';
    });
  }
}
function _sha(data) {
  return createHash('sha256').update(data).digest('hex');
}
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv[2], process.argv[3]);
