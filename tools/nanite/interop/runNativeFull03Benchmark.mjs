import assert from 'node:assert/strict';
import { readFile, writeFile, mkdir, stat, readdir, open } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { freemem } from 'node:os';
import { getHeapStatistics } from 'node:v8';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';
import { DevtoolsConnection } from '../../performance/DevtoolsConnection.mjs';
import { NativePerformanceObserver } from '../../performance/NativePerformanceObserver.mjs';

const project = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const execute = promisify(execFile);
/** @private Stream hashes avoid retaining the shared details container in host memory. */
async function _shaFile(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) {
    hash.update(bytes);
  }
  return hash.digest('hex');
}
/** @private Persist only this claimed new run's evidence. */
async function _json(path, value) {
  await writeFile(path, JSON.stringify(value, null, 2) + '\n');
}
/** @private Verify actual files;no old native budgets are reused. */
async function _verify(files) {
  for (const row of files) {
    assert.equal(await _shaFile(resolve(project, row.path)), row.sha256, row.path);
  }
}
/** @private Exact current host/display gate,not an inference from an adapter preference. */
async function _host() {
  const { stdout } = await execute(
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
  const result = JSON.parse(stdout.replace(/^\uFEFF/, ''));
  result.freeRamBytes = freemem();
  if (result.freeRamBytes < 4 * 1024 ** 3) {
    result.status = 'waiting-for-memory';
  }
  return result;
}
/** @private Count only new evidence,not the existing full03 data inputs. */
async function _size(path) {
  let total = 0;
  for (const item of await readdir(path, { withFileTypes: true })) {
    const child = resolve(path, item.name);
    total += item.isDirectory() ? await _size(child) : (await stat(child)).size;
  }
  return total;
}
/** @private Host GPU/RAM guard never polls the measured Worker or overlaps its own sampler. */
function _monitor(browser, config, report) {
  let stopped = false;
  let timer;
  let active;
  let tick = 0;
  async function sample() {
    const row = {
      at: new Date().toISOString(),
      freeRamBytes: freemem(),
      nodeRssBytes: process.memoryUsage().rss,
    };
    try {
      const { stdout } = await execute(
        'nvidia-smi',
        [
          '--query-gpu=utilization.gpu,memory.used,power.draw,temperature.gpu',
          '--format=csv,noheader,nounits',
        ],
        { windowsHide: true, timeout: 10000, maxBuffer: 32768 }
      );
      const fields = stdout
        .trim()
        .split(',')
        .map((value) => value.trim());
      row.gpu = {
        utilizationPercent: Number(fields[0]),
        memoryUsedMiB: Number(fields[1]),
        powerW: Number(fields[2]),
        temperatureC: Number(fields[3]),
        raw: fields,
      };
      if (tick++ % 5 === 0) {
        const command = `$all = @(Get-CimInstance Win32_Process); $ids = [Collections.Generic.HashSet[int]]::new(); [void]$ids.Add(${process.pid}); $changed = $true; while($changed) { $changed = $false; foreach($p in $all) { if($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $changed = $true } } }; $private = 0L; foreach($id in $ids) { $p = Get-Process -Id $id -ErrorAction SilentlyContinue; if($null -ne $p) { $private += $p.PrivateMemorySize64 } }; @{privateBytes=$private;processCount=$ids.Count;cpuPercent=(@(Get-CimInstance Win32_Processor | Select-Object -ExpandProperty LoadPercentage) | Measure-Object -Average).Average} | ConvertTo-Json -Compress`;
        const result = await execute('powershell.exe', ['-NoProfile', '-Command', command], {
          windowsHide: true,
          timeout: 15000,
          maxBuffer: 32768,
        });
        row.processes = JSON.parse(result.stdout);
      }
      report.hostSamples.push(row);
      if (
        row.freeRamBytes < 4 * 1024 ** 3 ||
        row.processes?.privateBytes > config.maximumChromePrivateBytes
      ) {
        report.guardFailure = 'Available RAM/descendant private-memory guard';
        await browser.close();
      }
    } catch (error) {
      report.monitorErrors.push(String(error));
    }
    if (!stopped) {
      timer = setTimeout(() => {
        active = sample();
      }, 1000);
    }
  }
  active = sample();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    await active;
  };
}
/** @private Plain interval statistics;GPU time is never inverted into an FPS result. */
function _stats(values) {
  assert.ok(values.length > 0);
  const sorted = [...values].sort((a, b) => a - b);
  const total = values.reduce((sum, value) => sum + value, 0);
  return {
    count: values.length,
    mean: total / values.length,
    p95: sorted[Math.ceil(values.length * 0.95) - 1],
    p99: sorted[Math.ceil(values.length * 0.99) - 1],
    maximum: sorted.at(-1),
    atLeast25: values.filter((value) => value >= 25).length,
    atLeast50: values.filter((value) => value >= 50).length,
    total,
  };
}
/** @private Every recorded interval belongs to real accepted Scene work,with no resource preparation inside its window. */
function _window(row) {
  const intervals = [];
  const cpu = [];
  for (let offset = 0; offset < row.rows.length; offset += 3) {
    intervals.push(row.rows[offset]);
    cpu.push(row.rows[offset + 1]);
  }
  const accepted = row.after.serial - row.before.serial;
  assert.equal(accepted, intervals.length + 1);
  for (const key of ['submits', 'encoders', 'renders']) {
    assert.equal(row.after.counts[key] - row.before.counts[key], accepted, key);
  }
  for (const key of ['buffers', 'computes', 'completions', 'installed']) {
    assert.equal(row.after.counts[key] - row.before.counts[key], 0, key);
  }
  assert.equal(
    row.after.resource.sentRequests,
    row.before.resource.sentRequests,
    'No additional download/preparation while measuring resident geometry'
  );
  for (const snapshot of [row.before, row.after]) {
    assert.equal(snapshot.model.resources, 173);
    assert.equal(snapshot.model.glass, 24);
    assert.equal(snapshot.resource.pending, 0);
    assert.ok(
      snapshot.model.sets.every(
        (item) =>
          item.state.errors.length === 0 && item.state.requests === 0 && item.state.waitingForCapacity === 0
      )
    );
  }
  assert.deepEqual(row.errors, []);
  if (row.gpu) {
    assert.equal(row.gpu.frames, 64);
    for (let offset = 0; offset < row.gpu.rows.length; offset += 8) {
      for (const index of [4, 5, 6, 7]) {
        assert.equal(row.gpu.rows[offset + index], 1, 'Same-encoder GPU probe');
      }
    }
  }
  const frame = _stats(intervals);
  return {
    fps: (intervals.length * 1000) / frame.total,
    intervalsMs: frame,
    cpuWallMs: _stats(cpu),
    bundleCreates: row.after.counts.bundles - row.before.counts.bundles,
    uniformWrites: row.after.counts.writes - row.before.counts.writes,
    actualAcceptedFrames: accepted,
  };
}

/** Freeze or run one full03 Scene/Resource/native pipeline against the saved UE model baseline.
 * @param {string} configPath Explicit source/input/output/budget paths.
 * @param {'prepare'|'run'} mode Preparation launches no browser;run consumes the single claim once.
 * @returns {Promise<void>} Source/input hashes or preserved complete native FPS/errors/lifecycle evidence.
 * @throws {Error} Invalid scope,budget/source change,native failure or a failed functional measurement invariant.
 */
export async function main(configPath, mode) {
  assert.ok(mode === 'prepare' || mode === 'run');
  assert.ok(getHeapStatistics().heap_size_limit <= 2048 * 1024 ** 2);
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const taskRoot = resolve(project, config.taskDirectory);
  const outputRoot = resolve(config.outputDirectory);
  const uniformBatch = config.taskDirectory === '.ai/subagents_tasks/2026-11-16/naniteUniformBatchStage1';
  const sharedView = config.taskDirectory === '.ai/subagents_tasks/2026-11-16/naniteSharedViewStage2';
  if (uniformBatch || sharedView) {
    assert.equal(outputRoot, resolve(project, sharedView ? 'artifacts/migration/naniteSharedViewStage2' : 'artifacts/migration/naniteUniformBatchStage1'));
    assert.ok(config.runName === 'baseline' || config.runName === 'candidate' || (sharedView && config.runName === 'corrected'));
    assert.ok(config.timeoutMs <= 120000);
    if (sharedView) assert.equal(config.unsynchronized, true);
  } else {
    assert.equal(taskRoot, resolve(project, '.ai/subagents_tasks/2026-11-15/nanite-full03-comparison'));
    assert.equal(outputRoot, resolve(project, 'artifacts/migration/naniteFull03Benchmark'));
    assert.ok(
      config.runName === undefined ||
        config.runName === 'authorizedRecovery' ||
        config.runName === 'cpuProfile' ||
        config.runName === 'cpuProfileRecovery'
    );
  }
  if (config.runName === 'cpuProfile' || config.runName === 'cpuProfileRecovery') {
    assert.equal(config.cpuProfile.intervalUs, 1000);
    assert.equal(config.cpuProfile.traceBufferSizeInKb, 8192);
  }
  // The separately authorized recovery has its own immutable claim and evidence;the failed run stays terminal.
  const task = config.runName === undefined ? taskRoot : resolve(taskRoot, config.runName);
  const out = config.runName === undefined ? outputRoot : resolve(outputRoot, config.runName);
  assert.equal(config.maximumBrowserRuns, 1);
  assert.ok(config.timeoutMs <= 240000);
  const preparedPath = resolve(task, 'nativePrepared.json');
  const claim = resolve(task, 'nativeLaunch.json');
  await assert.rejects(stat(claim), { code: 'ENOENT' });
  const catalog = JSON.parse(await readFile(config.catalogFile, 'utf8'));
  const plan = JSON.parse(await readFile(resolve(project, config.workingSetPlan), 'utf8'));
  assert.equal(catalog.resources.length, 173);
  assert.equal(catalog.glass.length, 24);
  assert.equal(plan.allocationFailures, 0);
  if (mode === 'prepare') {
    await assert.rejects(stat(out), { code: 'ENOENT' });
    await assert.rejects(stat(preparedPath), { code: 'ENOENT' });
    const built = await build({
      absWorkingDir: project,
      entryPoints: {
        sceneWorker: 'tests/browser/nativeFull03Benchmark/sceneWorker.ts',
        resourceWorker: 'tests/browser/nativeFull03Benchmark/resourceWorker.ts',
      },
      outdir: resolve(out, 'build'),
      write: false,
      bundle: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      loader: { '.wgsl': 'text' },
      sourcemap: true,
      metafile: true,
    });
    for (const output of Object.values(built.metafile.outputs)) {
      if (!output.entryPoint) {
        continue;
      }
      const paths = Object.keys(output.inputs);
      assert.ok(!paths.some((path) => path.startsWith('src/main/') || path.startsWith('widgets/')));
      assert.ok(
        !paths.some((path) =>
          path.startsWith(output.entryPoint.endsWith('sceneWorker.ts') ? 'src/resource/' : 'src/render/')
        )
      );
    }
    const sources = [];
    for (const path of new Set([
      ...Object.keys(built.metafile.inputs),
      configPath,
      'tools/nanite/interop/runNativeFull03Benchmark.mjs',
      'tools/gpuBuffers/poolNativePreflight.ps1',
      'tools/performance/DevtoolsConnection.mjs',
      'tools/performance/NativePerformanceObserver.mjs',
      'package.json',
      'package-lock.json',
    ])) {
      sources.push({ path, sha256: await _shaFile(path) });
    }
    const inputs = [];
    for (const path of new Set([
      config.catalogFile,
      resolve(project, config.workingSetPlan),
      config.ueBaseline,
      ...catalog.transport.map((row) => row.file),
    ])) {
      inputs.push({ path, sha256: await _shaFile(path) });
    }
    await mkdir(out);
    for (const file of sources) {
      const path = resolve(out, 'source', file.path);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, await readFile(file.path), { flag: 'wx' });
    }
    for (const file of built.outputFiles) {
      await mkdir(dirname(file.path), { recursive: true });
      await writeFile(file.path, file.contents, { flag: 'wx' });
      inputs.push({ path: file.path, sha256: await _shaFile(file.path) });
    }
    const prepared = {
      sources,
      inputs,
      expectedBytes: plan.physical.capacityBytes,
      budgetBytes: plan.budgetBytes,
      browserSha256: await _shaFile(config.browserExecutable),
      created: new Date().toISOString(),
    };
    await _json(preparedPath, prepared);
    await _json(resolve(out, 'prepared.json'), prepared);
    await _json(resolve(out, 'workerMetadata.json'), built.metafile);
    console.log(
      JSON.stringify({
        prepared: true,
        sourceFiles: sources.length,
        inputFiles: inputs.length,
        browserLaunches: 0,
        logicalBudgetBytes: plan.budgetBytes,
      })
    );
    return;
  }
  const prepared = JSON.parse(await readFile(preparedPath, 'utf8'));
  await _verify(prepared.sources);
  await _verify(prepared.inputs);
  assert.equal(await _shaFile(config.browserExecutable), prepared.browserSha256);
  const host = await _host();
  await _json(resolve(out, 'hostBefore.json'), host);
  if (host.status !== 'ready') {
    console.log('No launch: ' + host.status);
    return;
  }
  assert.equal(host.monitor.width, plan.width);
  assert.equal(host.monitor.height, plan.height);
  await writeFile(
    claim,
    JSON.stringify({ pid: process.pid, started: new Date().toISOString(), browserBudgetConsumed: 1 }),
    { flag: 'wx' }
  );
  const report = {
    status: 'running',
    started: new Date().toISOString(),
    config,
    hostSamples: [],
    monitorErrors: [],
    errors: [],
    windowFailures: [],
    cpuProfiles: {},
    progress: [],
    http: [],
    scope:
      'Full03 173 native components+24 ordinary glass,model-only,HDR/AA Off,Worker RAF/presentation. UE is historical unlocked offscreen;not equivalent presentation throughput.',
  };
  let browser;
  let server;
  let watchdog;
  let stopMonitor;
  let observer;
  try {
    const routes = new Map(
      catalog.transport.map((row) => [
        row.path +
          '|' +
          (row.storedByteOffset === undefined
            ? ''
            : `bytes=${row.storedByteOffset}-${row.storedByteOffset + row.storedByteLength - 1}`),
        row,
      ])
    );
    server = createServer((request, response) => {
      void (async () => {
        const path = new URL(request.url, 'http://localhost').pathname;
        if (path === '/') {
          response.setHeader('Content-Type', 'text/html');
          response.end(
            `<style>html,body{margin:0;background:black}canvas{display:block}#label{position:absolute;top:8px;left:8px;background:#000b;color:white;padding:8px;font:16px monospace}</style><canvas width="${host.monitor.width}" height="${host.monitor.height}"></canvas><div id="label"></div>`
          );
          return;
        }
        const name = path.slice(1);
        if (
          ['sceneWorker.js', 'resourceWorker.js', 'sceneWorker.js.map', 'resourceWorker.js.map'].includes(
            name
          )
        ) {
          response.setHeader('Content-Type', name.endsWith('.map') ? 'application/json' : 'text/javascript');
          response.end(await readFile(resolve(out, 'build', name)));
          return;
        }
        const row = routes.get(path + '|' + (request.headers.range ?? ''));
        if (!row) {
          response.writeHead(404).end();
          return;
        }
        const file = await open(row.file, 'r');
        const bytes = Buffer.alloc(row.storedByteLength);
        try {
          assert.equal(
            (await file.read(bytes, 0, bytes.length, row.storedByteOffset ?? 0)).bytesRead,
            bytes.length
          );
        } finally {
          await file.close();
        }
        report.http.push({
          path,
          bytes: bytes.length,
          range: request.headers.range,
          at: new Date().toISOString(),
        });
        const headers = { 'Content-Length': bytes.length };
        if (row.storedByteOffset !== undefined) {
          headers['Content-Range'] =
            `bytes ${row.storedByteOffset}-${row.storedByteOffset + bytes.length - 1}/${row.containerByteLength}`;
        }
        response.writeHead(row.storedByteOffset === undefined ? 200 : 206, headers);
        response.end(bytes);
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
    const warm = new Map(
      plan.resources.map((row) => [row.id, row.prewarmPages.flatMap((flag, page) => (flag ? [page] : []))])
    );
    const input = {
      resources: catalog.resources.map((row) => ({ ...row, preloadPages: warm.get(row.id) })),
      glass: catalog.glass,
      preparedRoots: catalog.preparedRoots,
      focus: catalog.focus,
      frontCamera: catalog.frontCamera,
      budgetBytes: plan.budgetBytes,
    };
    for (const row of input.resources) {
      const gpuBlocks = row.open.geometry.gpuPages?.flatMap(({ metadata, source }) => [metadata, source]) ?? [];
      for (const descriptor of [row.open.directory, row.open.geometry.root, ...row.open.geometry.details]) {
        descriptor.url = origin + new URL(descriptor.url).pathname;
      }
      for (const descriptor of gpuBlocks) descriptor.url = origin + new URL(descriptor.url).pathname;
    }
    for (const row of input.glass) {
      const gpuBlocks = row.gpu === undefined ? [] :
        [row.gpu.positions.metadata, row.gpu.positions.source, row.gpu.indices.metadata, row.gpu.indices.source];
      for (const descriptor of [row.request.positions, row.request.indices, ...gpuBlocks]) {
        descriptor.url = origin + new URL(descriptor.url).pathname;
      }
    }
    if (input.preparedRoots !== undefined) {
      const { catalog: compact, batches, glassBatches = [] } = input.preparedRoots;
      for (const block of [compact, ...[...batches, ...glassBatches].map(({ block }) => block)]) {
        block.url = origin + new URL(block.url).pathname;
      }
    }
    browser = await chromium.launch({
      executablePath: config.browserExecutable,
      headless: true,
      args: [
        '--js-flags=--max-old-space-size=1000 --max-semi-space-size=8',
        ...(sharedView ? ['--disable-frame-rate-limit', '--disable-gpu-vsync'] : []),
        ...(config.cpuProfile === undefined ? [] : ['--remote-debugging-port=0', '--enable-automation']),
      ],
    });
    report.browserVersion = browser.version();
    watchdog = setTimeout(() => {
      report.watchdogExpired = true;
      void browser.close();
    }, config.timeoutMs);
    stopMonitor = _monitor(browser, config, report);
    if (config.cpuProfile !== undefined) {
      const root = await browser.newBrowserCDPSession();
      observer = new NativePerformanceObserver(await DevtoolsConnection.connect(root));
      await root.detach();
      console.log('Owned CDP transport connected before model loading');
    }
    const page = await browser.newPage({
      viewport: { width: host.monitor.width, height: host.monitor.height },
      deviceScaleFactor: 1,
    });
    page.on('pageerror', (error) => report.errors.push(error.message));
    await page.exposeFunction('hostProgress', (row) => {
      report.progress.push({ ...row, at: new Date().toISOString() });
      console.log(JSON.stringify(row));
    });
    await page.goto(origin);
    report.loaded = await page.evaluate(
      async ({ origin, input, width, height }) => {
        document.querySelector('#label').textContent =
          `ChinaZun03 FULL / 173 Nanite +24 glass / HDR Off AA Off / ${width}x${height} / LOADING`;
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
          if (event.data.type === 'progress') {
            void window.hostProgress(event.data);
            return;
          }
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
          input,
        });
      },
      { origin, input, width: host.monitor.width, height: host.monitor.height }
    );
    await _json(resolve(out, 'partial.json'), report);
    await page.screenshot({ path: resolve(out, 'loaded-labelled.png') });
    assert.equal(report.loaded.adapter.vendor, 'nvidia');
    assert.equal(report.loaded.adapter.architecture, 'lovelace');
    assert.equal(report.loaded.applicationFrameCap, null);
    // The source-bound CPU audit identifies the exact eligible page;this is not a required sample quota.
    assert.deepEqual(
      report.loaded.zeroAxisProbes.map(({ resource, page, expected }) => ({ resource, page, expected })),
      config.constantAxisControls
    );
    assert.ok(report.loaded.zeroAxisProbes.every((row) => row.actual === row.expected));
    assert.equal(report.loaded.snapshot.backing.backingBytes, prepared.expectedBytes);
    assert.ok(
      report.loaded.snapshot.counts.largestStorageBufferBytes <=
        report.loaded.limits.maxStorageBufferBindingSize
    );
    if (config.cpuProfile !== undefined) {
      const pageSession = await page.context().newCDPSession(page);
      const { targetInfo } = await pageSession.send('Target.getTargetInfo');
      await pageSession.detach();
      await observer.attachTargets(
        origin + '/sceneWorker.js',
        origin + '/resourceWorker.js',
        targetInfo.targetId
      );
      report.profileTargets = observer.targets;
    }
    for (const motion of [false, true]) {
      console.log(motion ? 'Moving warmup10s + measurement20s' : 'Static warmup10s + measurement20s');
      await page.evaluate((motion) => {
        document.querySelector('#label').textContent =
          `ChinaZun03 FULL / 173 Nanite +24 glass / HDR Off AA Off / ${motion ? 'MOVING' : 'STATIC'} 20s`;
      }, motion);
      const phase = motion ? 'moving' : 'static';
      if (observer !== undefined) {
        if (motion) {
          observer.categories = [
            'toplevel',
            'devtools.timeline',
            'blink.user_timing',
            'disabled-by-default-v8.gc',
            'cppgc',
            'disabled-by-default-cppgc',
          ];
          await observer.connection.send('Tracing.start', {
            transferMode: 'ReturnAsStream',
            traceConfig: {
              recordMode: 'recordContinuously',
              traceBufferSizeInKb: config.cpuProfile.traceBufferSizeInKb,
              includedCategories: observer.categories,
              excludedCategories: ['*'],
            },
          });
        }
        report.cpuProfiles[phase] = { before: await observer.markScene('full03.cpu.' + phase + '.start') };
        await observer.startCpuProfile(config.cpuProfile.intervalUs);
      }
      let row;
      try {
        row = await page.evaluate((motion) => window.command(motion ? 'moving' : 'static'), motion);
      } finally {
        if (observer !== undefined) {
          Object.assign(
            report.cpuProfiles[phase],
            await observer.stopCpuProfile(resolve(out, phase + '.cpuprofile'))
          );
          report.cpuProfiles[phase].after = await observer.markScene('full03.cpu.' + phase + '.end');
          if (motion) {
            report.trace = {
              ...(await observer.finish(resolve(out, 'moving-trace.json'))),
              categories: observer.categories,
            };
          }
        }
      }
      report[motion ? 'moving' : 'static'] = row;
      await _json(resolve(out, 'partial.json'), report);
      try {
        row.summary = _window(row);
      } catch (error) {
        // Keep the failed measurement,then exercise normal restore/disposal within this same browser budget.
        row.validationFailure = String(error.stack ?? error).slice(0, 16384);
        report.windowFailures.push({ phase: motion ? 'moving' : 'static', error: row.validationFailure });
      }
      console.log(
        JSON.stringify({
          phase: motion ? 'moving' : 'static',
          ...row.summary,
          validationFailure: row.validationFailure,
        })
      );
      await page.screenshot({ path: resolve(out, (motion ? 'moving' : 'static') + '-labelled.png') });
    }
    observer?.close();
    observer = undefined;
    report.restored = await page.evaluate(() => window.command('restore'));
    await page
      .locator('canvas')
      .screenshot({ style: '#label{visibility:hidden !important}', path: resolve(out, 'front.png') });
    report.side = await page.evaluate(() => window.command('side'));
    await page
      .locator('canvas')
      .screenshot({ style: '#label{visibility:hidden !important}', path: resolve(out, 'side.png') });
    report.remaining = await page.evaluate(() => window.command('destroy'));
    await _json(resolve(out, 'partial.json'), report);
    for (const key of ['buffers', 'textures', 'registry', 'pending']) {
      assert.equal(report.remaining[key], 0, key);
    }
    for (const key of [
      'backingBytes',
      'budgetChargedBytes',
      'backingCount',
      'retiringBackingBytes',
      'pendingCreateReservedBytes',
    ]) {
      assert.equal(report.remaining.snapshot.backing[key], 0, key);
    }
    assert.equal(report.remaining.snapshot.counts.bufferBytes, 0);
    assert.equal(report.remaining.snapshot.counts.stagingBytes, 0);
    assert.equal(report.remaining.snapshot.counts.completions, 0);
    assert.deepEqual(report.remaining.resource.metadata, {
      entries: 0,
      pages: 0,
      pending: 0,
      reservedBytes: 0,
    });
    assert.ok(report.remaining.resource.detached.every((bytes) => bytes === 0));
    assert.deepEqual(report.remaining.errors, []);
    assert.deepEqual(report.errors, []);
    assert.equal(report.guardFailure, undefined);
    assert.deepEqual(
      report.windowFailures,
      [],
      'Failed measurement invariants remain failures after cleanup.'
    );
    await _verify(prepared.sources);
    await _verify(prepared.inputs);
    report.status = 'passed';
  } catch (error) {
    report.status = 'failed';
    report.failure = String(error.stack ?? error).slice(0, 16384);
    throw error;
  } finally {
    clearTimeout(watchdog);
    observer?.close();
    await stopMonitor?.();
    await browser?.close();
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    report.finished = new Date().toISOString();
    await _json(resolve(out, 'results.json'), report);
    const bytes = await _size(out);
    const result = {
      status: report.status,
      started: report.started,
      finished: report.finished,
      retainedBytes: bytes,
      failure: report.failure,
      static: report.static?.summary,
      moving: report.moving?.summary,
    };
    if (bytes > config.maximumEvidenceBytes) {
      result.status = 'failed';
      result.evidenceLimitExceeded = true;
      process.exitCode = 1;
    }
    await _json(resolve(task, 'nativeResult.json'), result);
    console.log(JSON.stringify(result));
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
