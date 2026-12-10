import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { projectRoot, startServer, closeServer } from '../projectTools.mjs';
import { createSourceBaselinePlugins, readEffectiveBuildSource } from '../createSourceBaselinePlugin.mjs';
import { readPrimaryDisplayMode } from '../performance/readPrimaryDisplayMode.mjs';
import { startWholeCardTelemetry } from '../performance/startWholeCardTelemetry.mjs';
import { storage as cloudEvidenceStorage } from '../cloudNvidiaTemporal/storage.mjs';

/** Build both exact source variants without touching dist or the shared browserTests tree. */
export async function prepare(config) {
  const baseline = JSON.parse(
    await readFile(resolve(config.taskDirectory, 'baseline/manifest.json'), 'utf8')
  );
  for (const entry of baseline.manifest.filter((entry) => entry.snapshot)) {
    const data = await readFile(resolve(config.baselineDirectory, entry.path));
    assert.equal(_sha(data), entry.sha256, `Frozen baseline changed: ${entry.path}`);
  }
  const inputs = {};
  for (const variant of ['baseline', 'candidate']) {
    const source = variant === 'baseline' ? config.baselineDirectory : undefined;
    const directory = resolve(config.buildDirectory, variant);
    const result = await build({
      absWorkingDir: projectRoot,
      entryPoints: {
        mapzeta: 'src/index.ts',
        'workers/sceneWorker': 'tests/browser/temporalFramework/sceneWorker.ts',
        'workers/resourceWorker': 'src/resource/resourceWorker.ts',
      },
      outdir: directory,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      metafile: true,
      loader: { '.wgsl': 'text' },
      plugins: createSourceBaselinePlugins(source),
      logLevel: 'warning',
    });
    inputs[variant] = [];
    for (const path of [
      ...Object.keys(result.metafile.inputs),
      ...Object.keys(result.metafile.outputs),
      'tests/browser/temporalFramework/index.html',
      'tools/temporalFramework/runAcceptance.mjs',
      'tools/temporalFramework/config.json',
      'package-lock.json',
    ]) {
      const data = await readEffectiveBuildSource(path, source);
      inputs[variant].push({ path, bytes: data.length, sha256: _sha(data) });
    }
  }
  await mkdir(config.outputDirectory, { recursive: true });
  await writeFile(
    resolve(config.outputDirectory, 'buildInputs.json'),
    JSON.stringify(inputs, null, 2) + '\n'
  );
  return inputs;
}

/** One bounded native browser run; preparation alone never starts Chromium. */
export async function main(configPath, action = 'prepare') {
  assert.ok(getHeapStatistics().heap_size_limit <= 2304 * 1024 * 1024, 'Use --max-old-space-size=2000');
  const config = JSON.parse(await readFile(resolve(configPath), 'utf8'));
  if (action === 'prepare') {
    await prepare(config);
    console.log('Prepared isolated native comparison builds; no GPU run started.');
    return;
  }
  assert.equal(action, 'run');
  const inputs = JSON.parse(await readFile(resolve(config.outputDirectory, 'buildInputs.json'), 'utf8'));
  for (const [variant, entries] of Object.entries(inputs)) {
    for (const entry of entries) {
      const data = await readEffectiveBuildSource(
        entry.path,
        variant === 'baseline' ? config.baselineDirectory : undefined
      );
      assert.equal(_sha(data), entry.sha256, `Prepared input drift: ${variant}/${entry.path}`);
    }
  }
  const budgetPath = resolve(config.outputDirectory, 'budget.json');
  const budget = JSON.parse(await readFile(budgetPath, 'utf8'));
  assert.equal(budget.status, 'prepared', 'Do not repeat a consumed native budget');
  assert.equal(budget.browserStarts, 0);
  const priorStorage = await cloudEvidenceStorage(
    JSON.parse(await readFile('tools/cloudNvidiaTemporal/config.json', 'utf8'))
  );
  let bytes = priorStorage.combinedBytes;
  for (const root of config.evidenceRoots) {
    bytes += await _directoryBytes(resolve(root));
  }
  assert.ok(bytes + config.reserveBytes <= config.maximumEvidenceBytes, 'Evidence reserve does not fit');
  const display = await readPrimaryDisplayMode();
  const telemetry = startWholeCardTelemetry();
  let browser;
  let watchdog;
  let host;
  const report = {
    status: 'running',
    display,
    configuration: config,
    windows: [],
    errors: [],
    scope:
      'Ordinary Worker, local geographic glTF, two HDR paths, Off/TAA; no cloud/terrain/imagery acceptance.',
    visualInputs:
      'Fixed camera/rigid sequence; only temporal numeric time is replayed at 240Hz and UE dither seed reset. Worker rAF and loading timestamps remain native. Performance has no such override.',
    gpuTimestamp: 'not measured',
    gc: 'not measured',
  };
  try {
    await telemetry.ready;
    assert.ok(telemetry.rows[0].gpuPercent < 60, 'Whole-card GPU is busy; browser not started');
    Object.assign(budget, {
      status: 'running',
      browserStarts: 1,
      pid: process.pid,
      startedAt: new Date().toISOString(),
    });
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
    for (const variant of ['baseline', 'candidate']) {
      host = await startServer('127.0.0.1', 0, resolve(config.buildDirectory, variant));
      for (const hdr of ['cesium', 'unreal']) {
        for (const aa of ['off', 'taa']) {
          const label = `${variant}-${hdr}-${aa}`;
          console.log(`Starting ${label}`);
          const entry = { variant, hdr, aa, status: 'running' };
          report.windows.push(entry);
          const context = await browser.newContext({
            viewport: { width: display.physicalWidth, height: display.physicalHeight },
            deviceScaleFactor: 1,
          });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(25000);
            page.on('pageerror', (error) => report.errors.push(`${label}: ${error.message}`));
            await page.route('**/*', async (route) => {
              const url = new URL(route.request().url());
              if (url.origin === host.url || url.protocol === 'data:' || url.protocol === 'blob:') {
                await route.continue();
              } else {
                report.errors.push(`Unexpected request: ${url.origin}`);
                await route.abort();
              }
            });
            await page.goto(host.url + '/tests/browser/temporalFramework/index.html');
            await page.waitForFunction(() => window.initialize !== undefined);
            entry.initial = await page.evaluate((options) => window.initialize(options), {
              variant,
              hdr,
              aa,
              width: display.physicalWidth,
              height: display.physicalHeight,
            });
            assert.equal(entry.initial.width, display.physicalWidth);
            assert.equal(entry.initial.height, display.physicalHeight);
            const worker = page.workers().find((worker) => worker.url().endsWith('/sceneWorker.js'));
            assert.ok(worker, 'Actual Scene Worker is present');
            entry.ready = await _ready(worker);
            assert.equal(entry.ready.adapter.vendor.toLowerCase(), 'nvidia');
            assert.equal(entry.ready.history === null, aa === 'off');
            await page.evaluate(() => window.setPhase('原生时间性能窗口 · 无截图/读回'));
            entry.performanceStart = Date.now();
            entry.measurement = await worker.evaluate(
              async (url) => (await import(url)).measureFrames(),
              worker.url()
            );
            entry.performanceEnd = Date.now();
            entry.performance = _statistics(entry.measurement);
            for (const key of ['textures', 'views', 'groups', 'waits']) {
              assert.equal(
                entry.measurement.after[key] - entry.measurement.before[key],
                0,
                `${label} stable ${key}`
              );
            }
            assert.equal(entry.measurement.after.submits - entry.measurement.before.submits, 32);
            await page.evaluate(() => window.setPhase('画质：静止 → 相机/刚体移动 → 停止恢复'));
            const captures = await worker.evaluate(
              async ({ url, id }) => (await import(url)).captureSequence(id),
              { url: worker.url(), id: entry.initial.model }
            );
            entry.captures = [];
            for (const capture of captures) {
              const stem = `${label}-frame${capture.step}`;
              const { png, roi, ...metadata } = capture;
              await writeFile(resolve(config.outputDirectory, `${stem}.png`), _dataUrl(png));
              await writeFile(resolve(config.outputDirectory, `${stem}.rgba32f`), _dataUrl(roi));
              entry.captures.push({ ...metadata, image: `${stem}.png`, roi: `${stem}.rgba32f` });
            }
            await page
              .locator('body')
              .screenshot({ path: resolve(config.outputDirectory, `${label}-label.png`) });
            if (variant === 'candidate' && aa === 'taa') {
              entry.faults = [];
              for (const kind of ['rejected', 'accepted-observer']) {
                const fault = await worker.evaluate(
                  async ({ url, kind }) => (await import(url)).checkSubmissionFault(kind),
                  { url: worker.url(), kind }
                );
                entry.faults.push(fault);
                const advance = kind === 'rejected' ? 0 : 1;
                assert.equal(fault.after.serial - fault.before.serial, advance);
                assert.equal(fault.after.history.serial - fault.before.history.serial, advance);
                assert.equal(fault.after.history.phase, (fault.before.history.phase + advance) % 8);
              }
              await page.evaluate(() => window.setPhase('生命周期：resize → reset → Off/TAA'));
              await page.evaluate(({ width, height }) => viewer.resize(width - 16, height - 16, 1), {
                width: display.physicalWidth,
                height: display.physicalHeight,
              });
              const resized = await _ready(worker);
              assert.equal(resized.width, display.physicalWidth - 16);
              await page.evaluate(({ width, height }) => viewer.resize(width, height, 1), {
                width: display.physicalWidth,
                height: display.physicalHeight,
              });
              await _ready(worker);
              await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'off' }));
              assert.equal((await _ready(worker)).history, null);
              await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'taa' }));
              entry.recovered = await _ready(worker);
              assert.ok(entry.recovered.history !== null);
            }
            await page.evaluate(() => viewer.destroy());
            await page.waitForFunction(() => window.retired !== undefined);
            entry.final = await page.evaluate(() => ({ resources: window.retired, errors: window.errors }));
            assert.deepEqual(entry.final, {
              resources: { textures: 0, buffers: 0, registry: 0, requests: 0, errors: [] },
              errors: [],
            });
            entry.status = 'passed';
          } finally {
            await context.close();
            await _json(resolve(config.outputDirectory, 'results.json'), report);
          }
        }
      }
      await closeServer(host.server);
      host = undefined;
    }
    assert.deepEqual(report.errors, []);
    for (const candidate of report.windows.filter((entry) => entry.variant === 'candidate')) {
      const baseline = report.windows.find(
        (entry) => entry.variant === 'baseline' && entry.hdr === candidate.hdr && entry.aa === candidate.aa
      );
      assert.equal(
        candidate.performance.passesPerFrame,
        baseline.performance.passesPerFrame,
        'No additional physical pass'
      );
    }
    report.status = 'functional-passed-visual-review-pending';
    budget.status = 'completed';
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack ?? String(error);
    budget.status = budget.browserStarts === 0 ? 'prepared' : 'failed';
    throw error;
  } finally {
    clearTimeout(watchdog);
    if (browser !== undefined) await browser.close();
    if (host !== undefined) await closeServer(host.server);
    telemetry.child.kill();
    report.telemetryExit = await telemetry.done;
    report.wholeCard = telemetry.rows;
    report.nodeMemory = process.memoryUsage();
    await _json(resolve(config.outputDirectory, 'results.json'), report);
    await _json(budgetPath, budget);
  }
}

async function _ready(worker) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const state = await worker.evaluate(async (url) => (await import(url)).getState(), worker.url());
    assert.deepEqual(state.errors, []);
    assert.notEqual(state.hdr?.status, 'failed');
    assert.notEqual(state.aa?.status, 'failed');
    if (state.hdr?.status === 'ready' && ['ready', 'disabled'].includes(state.aa?.status)) return state;
    await new Promise((complete) => setTimeout(complete, 25));
  }
  throw new Error('Native owners did not become ready within the bounded wait');
}

function _statistics(sample) {
  const intervals = sample.timestamps.slice(1).map((value, index) => value - sample.timestamps[index]);
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    frames: sample.timestamps.length,
    fps: (1000 * intervals.length) / intervals.reduce((a, b) => a + b, 0),
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    p99: sorted[Math.ceil(sorted.length * 0.99) - 1],
    maximum: sorted.at(-1),
    over25: intervals.filter((value) => value >= 25).length,
    over50: intervals.filter((value) => value >= 50).length,
    meanCpuWallMs: sample.cpu.reduce((a, b) => a + b, 0) / sample.cpu.length,
    meanSubmitMs: sample.submit.reduce((a, b) => a + b, 0) / sample.submit.length,
    passesPerFrame: (sample.after.passes - sample.before.passes) / sample.timestamps.length,
  };
}

function _dataUrl(value) {
  assert.match(value, /^data:[^,]*;base64,/);
  return Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
}

function _sha(value) {
  return createHash('sha256').update(value).digest('hex');
}
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
async function _directoryBytes(directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let bytes = 0;
  const { stat } = await import('node:fs/promises');
  for (const entry of entries) {
    const path = resolve(directory, entry.name);
    if (entry.isDirectory()) bytes += await _directoryBytes(path);
    else if (entry.isFile()) bytes += (await stat(path)).size;
  }
  return bytes;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main(process.argv[2], process.argv[3]);
}
