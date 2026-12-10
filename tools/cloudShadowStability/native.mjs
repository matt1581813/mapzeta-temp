import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { createSnapshotServer } from './createSnapshotServer.mjs';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

const c = JSON.parse(await readFile('tools/cloudShadowStability/config.json', 'utf8'));
const mode = process.argv[2];
if (!['preflight', 'run'].includes(mode) || !process.execArgv.includes('--max-old-space-size=2000'))
  throw new Error('Expected bounded2000MiB preflight/run');
const pointer = JSON.parse(await readFile(c.taskDirectory + '/latestPreparation.json', 'utf8'));
const manifestBytes = await readFile(pointer.path);
if (sha256(manifestBytes) !== pointer.sha256) throw new Error('Prepared manifest changed');
const manifest = JSON.parse(manifestBytes);
for (const row of [...manifest.inputs, ...manifest.sources]) {
  if (sha256(await readFile(row.archive)) !== row.sha256) throw new Error('Archived input changed');
  if ((row.current || row.originalPath) && sha256(await readFile(row.path)) !== row.sha256)
    throw new Error('Frozen current input changed: ' + row.path);
}
for (const row of [...manifest.assets, ...manifest.gates])
  if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Prepared dependency changed');
const baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline.json', 'utf8'));
const formal = JSON.parse(await readFile(baseline.formalIdentity, 'utf8'));
for (const row of [...formal.formal, formal.formalMetadata, ...baseline.protectedAcceptedCloud])
  if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Protected formal/cloud changed');

async function storage() {
  const rows = [];
  for (const root of c.storageRoots) {
    let bytes = 0,
      files = 0;
    const pending = [root];
    while (pending.length) {
      const directory = pending.pop();
      let entries;
      try {
        entries = await readdir(directory, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      for (const entry of entries) {
        const file = directory + '/' + entry.name;
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile()) {
          bytes += (await stat(file)).size;
          files++;
        } else throw new Error('Retained ledger does not follow links');
      }
    }
    rows.push({ root, bytes, files });
  }
  return {
    roots: rows,
    bytes: rows.reduce((sum, row) => sum + row.bytes, 0),
    limitBytes: c.maximumRetainedBytes,
    reserveBytes: c.launchReserveBytes,
  };
}
const host = JSON.parse(
  execFileSync(
    'powershell.exe',
    [
      '-NoProfile',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      'tools/cloudViewerTemporal/hostPreflight.ps1',
      '-TaskPid',
      String(process.pid),
    ],
    { encoding: 'utf8', windowsHide: true, timeout: 20000 }
  )
);
if (host.gpu.utilizationPercent >= c.gpuBlockPercent)
  throw new Error('Whole-card GPU must be below60 percent before launch');
const ledger = await storage();
if (ledger.bytes + c.launchReserveBytes > c.maximumRetainedBytes)
  throw new Error('Full retained storage and configured reserve exceed2GiB');
const preflight = {
  createdAt: new Date().toISOString(),
  manifest: pointer,
  host,
  storage: ledger,
  browserStarted: false,
};
if (mode === 'preflight') {
  const file = manifest.directory + '/preflight-' + Date.now() + '.json';
  await writeFile(file, JSON.stringify(preflight, null, 2) + '\n', { flag: 'wx' });
  console.log(
    JSON.stringify({
      file,
      manifestSHA: pointer.sha256,
      screen: host.primaryScreen,
      gpu: host.gpu,
      storageBytes: ledger.bytes,
      reserveBytes: c.launchReserveBytes,
    })
  );
} else {
  const smoke = JSON.parse(await readFile(c.taskDirectory + '/httpSmoke.json', 'utf8'));
  if (smoke.status !== 'passed' || smoke.manifest.sha256 !== pointer.sha256)
    throw new Error('Current frozen HTTP smoke must pass before the one launch');
  const approval = JSON.parse(await readFile(c.taskDirectory + '/' + c.nativeApprovalFile, 'utf8'));
  if (
    approval.manifestSHA !== pointer.sha256 ||
    approval.maximumLaunches !== 1 ||
    approval.deadlineMs !== c.deadlineMs ||
    !approval.decision
  )
    throw new Error('Main reviewer approval does not bind this one launch');
  const directory =
    c.taskDirectory +
    '/runs/' +
    new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') +
    '-native';
  await mkdir(directory, { recursive: true });
  const budgetPath = c.taskDirectory + '/' + c.nativeBudgetFile;
  const budget = {
    state: 'running',
    directory,
    maximumLaunches: 1,
    launched: 0,
    deadlineMs: c.deadlineMs,
    manifestSHA: pointer.sha256,
    approval,
    startedAt: new Date().toISOString(),
  };
  await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n', { flag: 'wx' });
  const report = {
    directory,
    preflight,
    status: 'running',
    errors: [],
    workers: [],
    screenshots: [],
    captures: [],
    telemetry: [],
  };
  const raw = { windows: [] };
  let server, context, page, deadline, monitor;
  const started = Date.now();
  const save = async () => writeFile(directory + '/raw.json', JSON.stringify(raw, null, 2) + '\n');
  const gpu = () => {
    try {
      report.telemetry.push({
        at: Date.now(),
        csv: execFileSync(
          'nvidia-smi',
          ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'],
          { encoding: 'utf8', windowsHide: true, timeout: 5000 }
        ),
      });
    } catch (error) {
      report.errors.push(error.message);
    }
  };
  try {
    server = createSnapshotServer(manifest, (error) => report.errors.push(error.message));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const body = async () => {
      budget.launched = 1;
      await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
      context = await chromium.launchPersistentContext(path.resolve(c.profile), {
        executablePath: c.browserExecutable,
        headless: false,
        viewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [
          '--cloud-shadow-stability-native=20261116',
          '--js-flags=--max-old-space-size=2048',
          '--force-device-scale-factor=1',
          '--high-dpi-support=1',
          '--kiosk',
          '--window-position=0,0',
        ],
        timeout: 30000,
      });
      page = context.pages()[0] ?? (await context.newPage());
      page.setDefaultTimeout(30000);
      await context.route('**/*', (route) =>
        new URL(route.request().url()).origin === url ? route.continue() : route.abort()
      );
      page.on('pageerror', (error) => report.errors.push(error.message));
      page.on('worker', (worker) => {
        const row = { url: worker.url(), openedAt: Date.now() };
        report.workers.push(row);
        worker.on('close', () => {
          row.closedAt = Date.now();
        });
      });
      const observe = (action, options = {}) =>
        page.evaluate(({ action, options }) => window.probe(action, options), { action, options });
      const shadow = (action, options = {}) =>
        page.evaluate(({ action, options }) => window.shadowProbe(action, options), { action, options });
      const frames = (count) => page.evaluate((count) => window.frames(count), count);
      const configure = async (patch) => {
        await page.evaluate((patch) => window.configure(patch), patch);
        await page.evaluate(() => window.ready());
      };
      const hdr = async (pipeline) => {
        await page.evaluate((pipeline) => viewer.scene.updateHdrConfiguration({ pipeline }), pipeline);
        await page.evaluate(() => window.readyHdr());
        await frames(2);
      };
      raw.variants = [];
      const measure = async (variant, pipeline, move, durationMs = manifest.qualityGates.measureMs) => {
        await page.evaluate(() => window.pose('local'));
        const visibility = await page.evaluate(() => ({
          visibility: document.visibilityState,
          focused: document.hasFocus(),
        }));
        if (visibility.visibility !== 'visible' || !visibility.focused)
          throw new Error('Measurement lost visible foreground');
        gpu();
        monitor = setInterval(gpu, 1000);
        try {
          const warmupStartedAt = Date.now();
          const warmup = await shadow('window', { durationMs: manifest.qualityGates.warmupMs, move: false });
          const before = await observe('state');
          const startedAt = Date.now();
          const measured = await shadow('window', { durationMs, move });
          const finishedAt = Date.now();
          const after = await observe('state');
          const row = {
            name: variant + '-' + pipeline + '-' + (move ? 'move' : 'static'),
            variant,
            pipeline,
            visibility,
            warmupStartedAt,
            warmup,
            startedAt,
            finishedAt,
            before,
            after,
            ...measured,
          };
          // Keep the true native counters separate from the lightweight shadow metadata snapshots.
          row.nativeBefore = before;
          row.nativeAfter = after;
          raw.windows.push(row);
          await save();
          return row;
        } finally {
          clearInterval(monitor);
          monitor = undefined;
          gpu();
        }
      };
      for (const variant of ['baseline', 'candidate']) {
        const result = { variant };
        raw.variants.push(result);
        await page.goto(url + '/' + variant + '/');
        await page.bringToFront();
        const session = await context.newCDPSession(page);
        const nativeWindow = await session.send('Browser.getWindowForTarget');
        await session.send('Browser.setWindowBounds', {
          windowId: nativeWindow.windowId,
          bounds: { windowState: 'fullscreen' },
        });
        await page.waitForFunction(
          ({ width, height }) =>
            innerWidth === width &&
            innerHeight === height &&
            devicePixelRatio === 1 &&
            document.visibilityState === 'visible' &&
            document.hasFocus(),
          host.primaryScreen,
          { timeout: 5000 }
        );
        result.hostWindow = await session.send('Browser.getWindowBounds', {
          windowId: nativeWindow.windowId,
        });
        result.visibleWindow = await page.evaluate(() => ({
          width: innerWidth,
          height: innerHeight,
          devicePixelRatio,
          visibility: document.visibilityState,
          focused: document.hasFocus(),
        }));
        result.initial = await page.evaluate(() => window.create());
        await page.evaluate(() => window.ready());
        await configure({ clouds: { enabled: true, coverage: 0.9 } });
        await page.evaluate(({ width, height }) => viewer.resize(width, height, 1), host.primaryScreen);
        await frames(8);
        await page.evaluate(
          (text) => window.label(text),
          'Cloud shadow stability �� ' + variant + ' �� Cesium TAA �� primary physical extent'
        );
        await measure(variant, 'cesium', false);
        const file = variant + '-cesium-static.png';
        await page.screenshot({ path: directory + '/' + file });
        report.screenshots.push({ file, width: host.primaryScreen.width, height: host.primaryScreen.height });
        await measure(variant, 'cesium', true);
        if (variant === 'candidate') {
          result.raster = await observe('jitter');
          result.resizeBefore = await shadow('state');
          await page.evaluate(
            ({ width, height }) => viewer.resize(width - 16, height - 16, 1),
            host.primaryScreen
          );
          await frames(8);
          result.resizeSmall = await shadow('state');
          await page.evaluate(({ width, height }) => viewer.resize(width, height, 1), host.primaryScreen);
          await frames(8);
          result.resizeAfter = await shadow('state');
          await configure({
            light: { kind: 'directional', direction: [-0.8, -0.4, -0.5], illuminanceLux: 100000 },
          });
          await frames(8);
          result.lightAfter = await shadow('state');
          await configure({ clouds: { coverage: 0.7 } });
          await frames(8);
          result.densityAfter = await shadow('state');
          await hdr('unreal');
          await measure(variant, 'unreal', false, 1000);
          await page.evaluate(() =>
            viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240, loadTimeRatio: 0.5 })
          );
          await shadow('dirtyPose', { metres: 4096 });
          result.rejectBefore = await shadow('state');
          result.rejected = await observe('manual', { kind: 'submit' });
          result.rejectAfter = await shadow('state');
          result.recovery = await observe('manual', { kind: 'normal' });
          result.recoveryAfter = await shadow('state');
          await shadow('dirtyPose', { metres: 4096 });
          result.acceptedBefore = await shadow('state');
          result.acceptedObserver = await observe('manual', { kind: 'accepted' });
          result.acceptedAfter = await shadow('state');
        }
        result.environmentErrors = await page.evaluate(() => environmentErrors);
        await page.evaluate(() => viewer.destroy());
        result.final = await page.evaluate(() => finalResourcesPromise);
        await save();
        if (result.environmentErrors.length || result.final.errors.length)
          throw new Error('Unexpected variant native errors');
      }
      if (report.errors.length) throw new Error('Unexpected page errors');
      report.status = 'executed-awaiting-analysis-and-visual-review';
    };
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error('Single native group exceeded180 seconds')), c.deadlineMs);
    });
    await Promise.race([body(), timeout]);
  } catch (error) {
    report.status = 'failed';
    report.failure = error.stack ?? String(error);
    process.exitCode = 1;
    if (page && !page.isClosed()) {
      let evidenceTimeout;
      try {
        raw.failureState = await Promise.race([
          page.evaluate(() => window.probe?.('state')),
          new Promise((_, reject) => {
            evidenceTimeout = setTimeout(
              () => reject(new Error('Failure observation exceeded2 seconds; state unknown')),
              2000
            );
          }),
        ]);
      } catch (reason) {
        raw.failureState = { status: 'unknown', reason: reason.message };
      } finally {
        clearTimeout(evidenceTimeout);
      }
    }
  } finally {
    clearTimeout(deadline);
    clearInterval(monitor);
    let closeTimeout;
    try {
      await Promise.race([
        context?.close(),
        new Promise((_, reject) => {
          closeTimeout = setTimeout(() => reject(new Error('Own browser cleanup exceeded10 seconds')), 10000);
        }),
      ]);
    } catch (error) {
      report.errors.push(error.message);
      report.status = 'failed';
      process.exitCode = 1;
      // The exact task launch marker scopes forced process-tree cleanup to this browser only.
      const cleanup =
        "$pids = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like '*--cloud-shadow-stability-native=20261116*' -and $_.CommandLine -like '*cloudViewerTemporal*acceptanceProfile*' } | Select-Object -ExpandProperty ProcessId); foreach ($browserPid in $pids) { & taskkill.exe /PID $browserPid /T /F }";
      try {
        report.forcedOwnBrowserCleanup = execFileSync('powershell.exe', ['-NoProfile', '-Command', cleanup], {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10000,
        });
      } catch (reason) {
        report.errors.push(reason.message);
      }
    } finally {
      clearTimeout(closeTimeout);
    }
    if (server) {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    }
    await save();
    report.storage = await storage();
    if (report.storage.bytes > c.maximumRetainedBytes) {
      report.status = 'failed';
      report.errors.push('Cumulative storage cap exceeded');
      process.exitCode = 1;
    }
    report.elapsedMs = Date.now() - started;
    budget.state = report.status === 'failed' ? 'failed-terminal' : 'completed';
    budget.finishedAt = new Date().toISOString();
    budget.elapsedMs = report.elapsedMs;
    await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
    await writeFile(directory + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(
      JSON.stringify({
        directory,
        status: report.status,
        elapsedMs: report.elapsedMs,
        screenshots: report.screenshots.length,
        captures: report.captures.length,
        storageBytes: report.storage.bytes,
      })
    );
    if (report.failure) console.error(report.failure);
  }
}
