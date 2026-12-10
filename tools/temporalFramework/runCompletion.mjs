import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { resolve, relative, dirname, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { getHeapStatistics } from 'node:v8';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { projectRoot, startServer, closeServer } from '../projectTools.mjs';
import { readEffectiveBuildSource } from '../createSourceBaselinePlugin.mjs';
import { readPrimaryDisplayMode } from '../performance/readPrimaryDisplayMode.mjs';
import { startWholeCardTelemetry } from '../performance/startWholeCardTelemetry.mjs';
import { storage as cloudEvidenceStorage } from '../cloudNvidiaTemporal/storage.mjs';

const exec = promisify(execFile);

/** Prepare both real three-entry graphs, with latest common dependencies and only the framework factor reversed in reference. */
export async function prepare(config) {
  const budgetPath = resolve(config.outputDirectory, 'budget.json');
  let preparedBudget;
  try {
    preparedBudget = JSON.parse(await readFile(budgetPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (preparedBudget !== undefined) {
    assert.equal(preparedBudget.status, 'prepared');
    assert.equal(preparedBudget.browserStarts, 0);
  }
  const inputs = {};
  const store = resolve(config.outputDirectory, 'sourceStore');
  await mkdir(store, { recursive: true });
  for (const variant of ['reference', 'candidate']) {
    const source = variant === 'reference' ? config.referenceDirectory : config.candidateDirectory;
    const compiled = new Map();
    const plugin = {
      name: 'frozen-compiled-input-bytes',
      setup(context) {
        context.onLoad({ filter: /\.(?:[cm]?[jt]s|wgsl|json)$/ }, async (args) => {
          const path = relative(projectRoot, args.path).replaceAll('\\', '/');
          const data = await readFile(path.startsWith('src/') ? resolve(source, path) : args.path);
          const sha256 = _sha(data);
          compiled.set(path, { data, sha256 });
          await writeFile(resolve(store, sha256), data);
          const extension = extname(path);
          return {
            contents: data,
            resolveDir: dirname(args.path),
            loader:
              extension === '.wgsl'
                ? 'text'
                : extension === '.json'
                  ? 'json'
                  : extension.endsWith('ts')
                    ? 'ts'
                    : 'js',
          };
        });
      },
    };
    const result = await build({
      absWorkingDir: projectRoot,
      entryPoints: {
        mapzeta: 'src/index.ts',
        'workers/sceneWorker': 'tests/browser/temporalFramework/completionWorker.ts',
        'workers/resourceWorker': 'src/resource/resourceWorker.ts',
      },
      outdir: resolve(config.buildDirectory, variant),
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      metafile: true,
      loader: { '.wgsl': 'text' },
      plugins: [plugin],
      logLevel: 'warning',
    });
    inputs[variant] = [];
    for (const path of [
      ...Object.keys(result.metafile.inputs),
      ...Object.keys(result.metafile.outputs),
      'tests/browser/temporalFramework/completion.html',
      'tools/temporalFramework/runCompletion.mjs',
      'tools/temporalFramework/completionConfig.json',
      'tools/temporalFramework/compareCompletion.py',
      'package-lock.json',
    ]) {
      const data = await readEffectiveBuildSource(path, source);
      const actual = compiled.get(path);
      if (actual !== undefined)
        assert.equal(_sha(data), actual.sha256, 'Input changed during build: ' + path);
      const bytes = actual?.data ?? data;
      await writeFile(resolve(store, _sha(bytes)), bytes);
      inputs[variant].push({ path, bytes: bytes.length, sha256: _sha(bytes) });
    }
  }
  const reference = new Map(inputs.reference.map((entry) => [entry.path, entry]));
  const factorManifest = JSON.parse(
    await readFile(resolve(config.taskDirectory, '../candidate/manifest.json'), 'utf8')
  ).changedFiles.filter((entry) => entry.path.startsWith('src/'));
  const factor = factorManifest.map((entry) => entry.path);
  const candidatePaths = new Set(inputs.candidate.map((entry) => entry.path));
  const referenceOnly = inputs.reference
    .filter((entry) => entry.path.startsWith('src/') && !candidatePaths.has(entry.path))
    .map((entry) => entry.path);
  const candidateOnly = inputs.candidate
    .filter((entry) => entry.path.startsWith('src/') && !reference.has(entry.path))
    .map((entry) => entry.path);
  assert.deepEqual(referenceOnly, [], 'Unexpected reference-only production input');
  const admittedNewModules = factorManifest
    .filter((entry) => entry.before === null)
    .map((entry) => entry.path);
  for (const path of candidateOnly)
    assert.ok(admittedNewModules.includes(path), 'Unexpected candidate-only production input: ' + path);
  for (const entry of inputs.candidate) {
    const other = reference.get(entry.path);
    if (other !== undefined && !entry.path.startsWith(config.buildDirectory) && !factor.includes(entry.path))
      assert.equal(entry.sha256, other.sha256, 'Common dependency differs: ' + entry.path);
  }
  await mkdir(config.outputDirectory, { recursive: true });
  await _json(resolve(config.outputDirectory, 'buildInputs.json'), inputs);
  await _json(resolve(config.outputDirectory, 'sourceSets.json'), {
    referenceOnly,
    candidateOnly,
    admittedNewModules,
    commonDependencies: 'SHA exact except the 15 explicitly approved framework product paths',
  });
  try {
    await readFile(budgetPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await _json(budgetPath, {
      status: 'prepared',
      browserStarts: 0,
      maximumBrowserStarts: 1,
      maximumMs: config.timeoutMs,
      source: 'task revision 5 supplementary acceptance',
    });
  }
  return inputs;
}

/** Execute the single supplementary GPU group only after offline preparation and main review. */
export async function main(configPath, action = 'prepare') {
  assert.ok(getHeapStatistics().heap_size_limit <= 2304 * 1024 * 1024, 'Use --max-old-space-size=2000');
  const config = JSON.parse(await readFile(resolve(configPath), 'utf8'));
  if (action === 'prepare') return await prepare(config);
  assert.equal(action, 'run');
  const inputs = JSON.parse(await readFile(resolve(config.outputDirectory, 'buildInputs.json'), 'utf8'));
  for (const [variant, entries] of Object.entries(inputs))
    for (const entry of entries)
      assert.equal(
        _sha(
          await readEffectiveBuildSource(
            entry.path,
            variant === 'reference' ? config.referenceDirectory : config.candidateDirectory
          )
        ),
        entry.sha256,
        'Prepared input drift: ' + variant + '/' + entry.path
      );
  const budgetPath = resolve(config.outputDirectory, 'budget.json');
  const budget = JSON.parse(await readFile(budgetPath, 'utf8'));
  assert.equal(budget.status, 'prepared');
  assert.equal(budget.browserStarts, 0);
  const evidence = await readEvidenceBytes(config);
  assert.ok(
    evidence + config.reserveBytes <= config.maximumEvidenceBytes,
    'Combined cloud/temporal evidence reserve does not fit'
  );
  const display = await readPrimaryDisplayMode();
  const report = {
    status: 'running',
    configuration: config,
    display,
    windows: [],
    errors: [],
    scope:
      'Latest common dependency closure; actual Worker rAF; supplementary temporal lifecycle, tracked mesh-edge time series, no cloud/terrain/imagery acceptance',
  };
  const telemetry = startWholeCardTelemetry();
  let browser, host, watchdog;
  try {
    await telemetry.ready;
    assert.ok(telemetry.rows[0].gpuPercent < 60, 'Whole-card GPU busy before launch');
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
    const cdp = await browser.newBrowserCDPSession();
    for (const variant of ['reference', 'candidate']) {
      host = await startServer('127.0.0.1', 0, resolve(config.buildDirectory, variant));
      for (const hdr of ['cesium', 'unreal'])
        for (const aa of ['off', 'taa']) {
          const label = `${variant}-${hdr}-${aa}`;
          const entry = { variant, hdr, aa, status: 'running' };
          report.windows.push(entry);
          console.log('Starting supplementary ' + label);
          const context = await browser.newContext({
            viewport: { width: display.physicalWidth, height: display.physicalHeight },
            deviceScaleFactor: 1,
          });
          try {
            const page = await context.newPage();
            page.setDefaultTimeout(25000);
            page.on('pageerror', (error) => report.errors.push(label + ': ' + error.message));
            await page.route('**/*', async (route) => {
              const url = new URL(route.request().url());
              if (url.origin === host.url || ['data:', 'blob:'].includes(url.protocol))
                await route.continue();
              else {
                report.errors.push('Unexpected request ' + url.href);
                await route.abort();
              }
            });
            await page.goto(host.url + '/tests/browser/temporalFramework/completion.html');
            await page.waitForFunction(() => window.initialize !== undefined);
            entry.initial = await page.evaluate((options) => window.initialize(options), {
              variant,
              hdr,
              aa,
              width: display.physicalWidth,
              height: display.physicalHeight,
            });
            const worker = page.workers().find((value) => value.url().endsWith('/sceneWorker.js'));
            assert.ok(worker);
            entry.ready = await _ready(worker, {
              hdr,
              aa,
              width: display.physicalWidth,
              height: display.physicalHeight,
            });
            assert.equal(entry.ready.adapter.vendor.toLowerCase(), 'nvidia');
            // Initialize deterministic pose identity before any readback, while retaining the native scheduling path.
            entry.initialImages = await _still(config, worker, entry.initial.model, label + '-initial');
            entry.memoryBefore = await _memory(cdp);
            await page.evaluate(() => window.setPhase('原生时间：8预热+32静止性能帧，无截图/读回'));
            entry.performance = await worker.evaluate(
              async (url) => (await import(url)).measureFrames(),
              worker.url()
            );
            for (const key of ['textures', 'views', 'groups', 'buffers', 'pipelines', 'waits'])
              assert.equal(
                entry.performance.after[key] - entry.performance.before[key],
                0,
                label + ' stable ' + key
              );
            assert.equal(entry.performance.after.submits - entry.performance.before.submits, 32);
            entry.performanceStatistics = _statistics(entry.performance);
            await page.evaluate(() => window.setPhase('边缘时序：静止连续帧→相机/刚体运动→停止收敛'));
            const captures = await worker.evaluate(
              async ({ url, id }) => (await import(url)).captureSequence(id, 'timeline'),
              { url: worker.url(), id: entry.initial.model }
            );
            entry.captures = await _captures(config, label, captures);
            if (aa === 'taa') entry.lifecycle = await _lifecycle(config, page, worker, entry, display, label);
            entry.memoryAfter = await _memory(cdp);
            await page
              .locator('body')
              .screenshot({ path: resolve(config.outputDirectory, label + '-label.png') });
            entry.beforeDestroy = await _state(worker);
            await page.evaluate(() => viewer.destroy());
            await page.waitForFunction(() => window.retired !== undefined);
            entry.final = await page.evaluate(() => ({
              resources: window.retired,
              errors: window.errors,
              expectedErrors: window.expectedErrors,
            }));
            for (const key of ['textures', 'buffers', 'registry', 'requests'])
              assert.equal(entry.final.resources[key], 0, label + ' final ' + key);
            assert.deepEqual(entry.final.resources.errors, []);
            assert.deepEqual(entry.final.errors, []);
            entry.status = 'passed';
          } finally {
            await context.close();
            await _json(resolve(config.outputDirectory, 'results.json'), report);
          }
        }
      await closeServer(host.server);
      host = undefined;
    }
    assert.deepEqual(report.errors, []);
    for (const candidate of report.windows.filter((entry) => entry.variant === 'candidate')) {
      const reference = report.windows.find(
        (entry) => entry.variant === 'reference' && entry.hdr === candidate.hdr && entry.aa === candidate.aa
      );
      assert.equal(
        candidate.performanceStatistics.passesPerFrame,
        reference.performanceStatistics.passesPerFrame
      );
    }
    report.status = 'functional-passed-quantitative-comparison-pending';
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

async function _lifecycle(config, page, worker, entry, display, label) {
  const output = { transitions: [], faults: [] };
  const base = { hdr: entry.hdr, aa: 'taa', width: display.physicalWidth, height: display.physicalHeight };
  const owner = (await _state(worker)).history.id;
  for (const hdr of [entry.hdr === 'cesium' ? 'unreal' : 'cesium', entry.hdr]) {
    const target = { ...base, hdr };
    const capture = worker.evaluate(
      async ({ url, target, label }) => (await import(url)).captureAdoption(label, target),
      { url: worker.url(), target, label: 'hdr-' + hdr }
    );
    await page.evaluate(
      (hdr) =>
        viewer.scene.updateHdrConfiguration({
          enabled: true,
          pipeline: hdr,
          unreal: { exposure: { physicalCamera: false, compensation: 0 } },
        }),
      hdr
    );
    const first = await capture;
    const state = await _ready(worker, target);
    assert.equal(state.history.id, owner, 'Same-extent HDR records share history owner');
    output.transitions.push({
      kind: 'hdr-' + hdr,
      state,
      first: await _captures(config, label + '-hdr-' + hdr + '-adoption', [first]),
      stable: await _still(config, worker, entry.initial.model, label + '-hdr-' + hdr + '-recovery'),
    });
  }
  for (const resize of [true, false]) {
    const target = {
      ...base,
      width: display.physicalWidth - (resize ? 16 : 0),
      height: display.physicalHeight - (resize ? 16 : 0),
    };
    const capture = worker.evaluate(
      async ({ url, target }) => (await import(url)).captureAdoption('resize', target),
      { url: worker.url(), target }
    );
    await page.evaluate((target) => viewer.resize(target.width, target.height, 1), target);
    const first = await capture;
    const state = await _ready(worker, target);
    output.transitions.push({
      kind: resize ? 'resize-small' : 'resize-return',
      state,
      first: await _captures(
        config,
        label + (resize ? '-resize-small-adoption' : '-resize-return-adoption'),
        [first]
      ),
      stable: await _still(
        config,
        worker,
        entry.initial.model,
        label + (resize ? '-resize-small-recovery' : '-resize-return-recovery')
      ),
    });
  }
  const beforeReset = await _state(worker);
  const resetCapture = worker.evaluate(
    async ({ url, target }) => (await import(url)).captureAdoption('explicit-reset', target),
    { url: worker.url(), target: { ...base, generation: beforeReset.history.generation + 1 } }
  );
  await page.evaluate(() => viewer.scene.resetAntiAliasingHistory());
  const resetFirst = await resetCapture;
  const afterReset = await _state(worker);
  assert.equal(afterReset.history.id, beforeReset.history.id);
  assert.equal(afterReset.history.generation, beforeReset.history.generation + 1);
  output.transitions.push({
    kind: 'explicit-reset',
    beforeReset,
    afterReset,
    first: await _captures(config, label + '-reset-first', [resetFirst]),
    stable: await _still(config, worker, entry.initial.model, label + '-reset'),
  });
  for (const kind of ['encode', 'rejected', 'accepted-observer']) {
    const result = await worker.evaluate(async ({ url, kind }) => (await import(url)).checkFault(kind), {
      url: worker.url(),
      kind,
    });
    const advance = kind === 'accepted-observer' ? 1 : 0;
    assert.equal(result.after.serial - result.before.serial, advance);
    assert.equal(result.after.history.serial - result.before.history.serial, advance);
    assert.equal(result.after.history.phase, (result.before.history.phase + advance) % 8);
    assert.equal(result.after.pose.serial - result.before.pose.serial, advance);
    assert.equal(result.after.pose.materialSerial - result.before.pose.materialSerial, advance);
    if (!advance) {
      assert.deepEqual(result.after.history, result.before.history);
      assert.deepEqual(result.after.pose, result.before.pose);
      assert.deepEqual(result.after.photometry, result.before.photometry);
      assert.equal(result.after.dither, result.before.dither);
    }
    output.faults.push({
      kind,
      result,
      recovery: await _still(config, worker, entry.initial.model, label + '-' + kind),
    });
  }
  output.transitions.push({
    kind: 'off',
    ...(await _changeAa(config, page, worker, entry.initial.model, { ...base, aa: 'off' }, label + '-off')),
  });
  await worker.evaluate(async (url) => (await import(url)).armPreparation('fail'), worker.url());
  await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'taa' }));
  await _wait(worker, (state) => state.aa.status === 'failed', 'actual preparation failure');
  output.prepareFailure = await worker.evaluate(
    async (url) => (await import(url)).preparationState(),
    worker.url()
  );
  assert.equal(output.prepareFailure.entered, true);
  assert.equal(output.prepareFailure.candidate.serial, 0);
  assert.equal(output.prepareFailure.candidate.destroyed, true);
  assert.ok(
    output.prepareFailure.enteredState.resources.textures > output.prepareFailure.before.resources.textures,
    'Real candidate native targets were prepared'
  );
  assert.equal(output.prepareFailure.state.candidates.length, 0);
  assert.equal(
    output.prepareFailure.state.resources.textures,
    output.prepareFailure.before.resources.textures
  );
  assert.equal(output.prepareFailure.state.history, null);
  assert.equal(output.prepareFailure.state.hdr.status, 'ready');
  output.prepareFailure.oldRecordImage = await _still(
    config,
    worker,
    entry.initial.model,
    label + '-prepare-failed-old'
  );
  await worker.evaluate(async (url) => (await import(url)).clearPreparation(), worker.url());
  output.prepareFailure.recovery = await _changeAa(
    config,
    page,
    worker,
    entry.initial.model,
    base,
    label + '-prepare-retry'
  );
  await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'off' }));
  await _ready(worker, { ...base, aa: 'off' });
  await worker.evaluate(async (url) => (await import(url)).armPreparation('hold'), worker.url());
  await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'taa' }));
  await _waitPreparation(worker, (state) => state.entered, 'native preparation barrier');
  output.cancelEntered = await worker.evaluate(
    async (url) => (await import(url)).preparationState(),
    worker.url()
  );
  assert.equal(output.cancelEntered.candidate.serial, 0);
  assert.equal(output.cancelEntered.state.history, null);
  assert.ok(
    output.cancelEntered.enteredState.resources.textures > output.cancelEntered.before.resources.textures
  );
  await page.evaluate(() => viewer.scene.updateAntiAliasingConfiguration({ mode: 'off' }));
  await _ready(worker, { ...base, aa: 'off' });
  output.cancelHeldImage = await _still(config, worker, entry.initial.model, label + '-cancel-held-old');
  await worker.evaluate(async (url) => (await import(url)).releasePreparation(), worker.url());
  output.cancelled = await _waitPreparation(
    worker,
    (state) => state.candidate?.destroyed,
    'product cancellation cleanup'
  );
  assert.equal(output.cancelled.candidate.serial, 0);
  assert.equal(output.cancelled.state.history, null);
  assert.equal(output.cancelled.state.candidates.length, 0);
  assert.equal(output.cancelled.state.resources.textures, output.cancelled.before.resources.textures);
  output.cancelled.oldRecordImage = await _still(
    config,
    worker,
    entry.initial.model,
    label + '-cancelled-old'
  );
  await worker.evaluate(async (url) => (await import(url)).clearPreparation(), worker.url());
  output.cancelled.recovery = await _changeAa(
    config,
    page,
    worker,
    entry.initial.model,
    base,
    label + '-cancel-retry'
  );
  return output;
}
async function _changeAa(config, page, worker, id, target, label) {
  const capturing = worker.evaluate(
    async ({ url, target, label }) => (await import(url)).captureAdoption(label, target),
    { url: worker.url(), target, label }
  );
  await page.evaluate((mode) => viewer.scene.updateAntiAliasingConfiguration({ mode }), target.aa);
  const first = await capturing;
  const state = await _ready(worker, target);
  return {
    state,
    first: await _captures(config, label + '-first', [first]),
    stable: await _still(config, worker, id, label),
  };
}
async function _still(config, worker, id, label) {
  return await _captures(
    config,
    label,
    await worker.evaluate(async ({ url, id }) => (await import(url)).captureSequence(id, 'still'), {
      url: worker.url(),
      id,
    })
  );
}
/** Count the shared cloud/temporal evidence roots for both separately budgeted native groups. */
export async function readEvidenceBytes(config) {
  const old = await cloudEvidenceStorage(
    JSON.parse(await readFile('tools/cloudNvidiaTemporal/config.json', 'utf8'))
  );
  let bytes = old.combinedBytes;
  for (const root of config.evidenceRoots) bytes += await _directoryBytes(resolve(root));
  return bytes;
}
async function _captures(config, label, captures) {
  const result = [];
  for (const [index, capture] of captures.entries()) {
    const stem = `${label}-${capture.step ?? index}`;
    const { png, binary, ...metadata } = capture;
    await writeFile(resolve(config.outputDirectory, stem + '.png'), _dataUrl(png), { flag: 'wx' });
    await writeFile(resolve(config.outputDirectory, stem + '.bin'), _dataUrl(binary), { flag: 'wx' });
    result.push({ ...metadata, image: stem + '.png', binary: stem + '.bin' });
  }
  return result;
}
async function _state(worker) {
  return await worker.evaluate(async (url) => (await import(url)).getState(), worker.url());
}
async function _wait(worker, predicate, reason) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const state = await _state(worker);
    assert.deepEqual(state.errors, []);
    if (predicate(state)) return state;
    await new Promise((complete) => setTimeout(complete, 20));
  }
  throw new Error('Timed out: ' + reason);
}
async function _waitPreparation(worker, predicate, reason) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const state = await worker.evaluate(async (url) => (await import(url)).preparationState(), worker.url());
    assert.deepEqual(state.state.errors, []);
    if (predicate(state)) return state;
    await new Promise((complete) => setTimeout(complete, 20));
  }
  throw new Error('Timed out: ' + reason);
}
async function _ready(worker, target) {
  return await _wait(
    worker,
    (state) => {
      assert.notEqual(state.hdr.status, 'failed');
      assert.notEqual(state.aa.status, 'failed');
      return (
        state.hdr.status === 'ready' &&
        ['ready', 'disabled'].includes(state.aa.status) &&
        state.hdr.active?.pipeline === target.hdr &&
        state.aa.active?.mode === target.aa &&
        state.width === target.width &&
        state.height === target.height &&
        state.hdr.activeRevision === state.hdr.revision &&
        state.aa.activeRevision === state.aa.revision
      );
    },
    'adopted profile/AA/extent'
  );
}
async function _memory(cdp) {
  const { processInfo } = await cdp.send('SystemInfo.getProcessInfo');
  const ids = processInfo.map((entry) => Number(entry.id));
  const { stdout } = await exec(
    'powershell.exe',
    [
      '-NoProfile',
      '-Command',
      'Get-Process -Id ' +
        ids.join(',') +
        ' -ErrorAction SilentlyContinue | Select-Object Id,WorkingSet64,PrivateMemorySize64 | ConvertTo-Json -Compress',
    ],
    { windowsHide: true, maxBuffer: 1024 * 1024 }
  );
  return {
    at: Date.now(),
    processes: JSON.parse(stdout),
    node: process.memoryUsage(),
    scope:
      'Browser-reported process IDs; point-in-time RSS/private bytes, not a peak or exclusive Worker attribution',
  };
}
function _statistics(sample) {
  const intervals = sample.times.slice(1).map((value, i) => value - sample.times[i]);
  const sorted = [...intervals].sort((a, b) => a - b);
  return {
    frames: sample.times.length,
    fps: (1000 * intervals.length) / intervals.reduce((a, b) => a + b, 0),
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1],
    p99: sorted.at(-1),
    max: sorted.at(-1),
    over25: intervals.filter((value) => value >= 25).length,
    over50: intervals.filter((value) => value >= 50).length,
    meanCpuWall: sample.cpu.reduce((a, b) => a + b, 0) / sample.cpu.length,
    meanSubmit: sample.submit.reduce((a, b) => a + b, 0) / sample.submit.length,
    passesPerFrame: (sample.after.passes - sample.before.passes) / sample.times.length,
  };
}
function _sha(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}
function _dataUrl(value) {
  assert.match(value, /^data:[^,]*;base64,/);
  return Buffer.from(value.slice(value.indexOf(',') + 1), 'base64');
}
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
async function _directoryBytes(path) {
  let entries;
  try {
    entries = await readdir(path, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  let bytes = 0;
  for (const entry of entries) {
    const child = resolve(path, entry.name);
    if (entry.isDirectory()) bytes += await _directoryBytes(child);
    else if (entry.isFile()) bytes += (await stat(child)).size;
  }
  return bytes;
}

if (import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  await main(process.argv[2], process.argv[3]);
