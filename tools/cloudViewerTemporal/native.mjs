import { readFile, writeFile, mkdir, readdir, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { chromium } from 'playwright-core';
import path from 'node:path';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

const c = JSON.parse(await readFile('tools/cloudViewerTemporal/config.json', 'utf8'));
const mode = process.argv[2];
if (!['preflight', 'run'].includes(mode) || !process.execArgv.includes('--max-old-space-size=2000')) throw new Error('Expected bounded2000MiB preflight/run');
const pointer = JSON.parse(await readFile(c.taskDirectory + '/latestPreparation.json', 'utf8'));
const manifestBytes = await readFile(pointer.path);
if (sha256(manifestBytes) !== pointer.sha256) throw new Error('Prepared manifest changed');
const manifest = JSON.parse(manifestBytes);
for (const row of [...manifest.inputs, ...manifest.sources]) {
  if (sha256(await readFile(row.archive)) !== row.sha256) throw new Error('Archived input changed');
  if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Frozen current input changed: ' + row.path);
}
for (const row of [...manifest.assets, ...manifest.gates]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Prepared dependency changed');
const baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline.json', 'utf8'));
const formal = JSON.parse(await readFile(baseline.formalIdentity, 'utf8'));
for (const row of [...formal.formal, formal.formalMetadata, ...baseline.protectedAcceptedCloud]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Protected formal/cloud changed');

async function storage() {
  const rows = [];
  for (const root of c.storageRoots) {
    let bytes = 0, files = 0;
    const pending = [root];
    while (pending.length) {
      const directory = pending.pop();
      let entries;
      try { entries = await readdir(directory, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        const file = directory + '/' + entry.name;
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile()) { bytes += (await stat(file)).size; files++; }
        else throw new Error('Retained ledger does not follow links');
      }
    }
    rows.push({ root, bytes, files });
  }
  return { roots: rows, bytes: rows.reduce((sum, row) => sum + row.bytes, 0), limitBytes: c.maximumRetainedBytes, reserveBytes: c.launchReserveBytes };
}
const host = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tools/cloudViewerTemporal/hostPreflight.ps1', '-TaskPid', String(process.pid)], { encoding: 'utf8', windowsHide: true, timeout: 20000 }));
const ledger = await storage();
if (ledger.bytes + c.launchReserveBytes > c.maximumRetainedBytes) throw new Error('Full retained storage and configured reserve exceed2GiB');
const preflight = { createdAt: new Date().toISOString(), manifest: pointer, host, storage: ledger, browserStarted: false };
if (mode === 'preflight') {
  const file = manifest.directory + '/preflight-' + Date.now() + '.json';
  await writeFile(file, JSON.stringify(preflight, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ file, manifestSHA: pointer.sha256, screen: host.primaryScreen, gpu: host.gpu, storageBytes: ledger.bytes, reserveBytes: c.launchReserveBytes }));
} else {
  const approval = JSON.parse(await readFile(c.taskDirectory + '/' + c.nativeApprovalFile, 'utf8'));
  if (approval.manifestSHA !== pointer.sha256 || approval.maximumLaunches !== 1 || approval.deadlineMs !== 300000 || !approval.decision) throw new Error('Main reviewer approval does not bind this one launch');
  const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-native';
  await mkdir(directory, { recursive: true });
  const budgetPath = c.taskDirectory + '/' + c.nativeBudgetFile;
  const budget = { state: 'running', directory, maximumLaunches: 1, launched: 0, deadlineMs: 300000, manifestSHA: pointer.sha256, approval, startedAt: new Date().toISOString() };
  await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n', { flag: 'wx' });
  const report = { directory, preflight, status: 'running', errors: [], workers: [], screenshots: [], captures: [], telemetry: [] };
  const raw = { windows: [] };
  let server, context, page, deadline, monitor;
  const started = Date.now();
  const save = async () => writeFile(directory + '/raw.json', JSON.stringify(raw, null, 2) + '\n');
  const gpu = () => { try { report.telemetry.push({ at: Date.now(), csv: execFileSync('nvidia-smi', ['--query-gpu=utilization.gpu,memory.used,memory.total', '--format=csv,noheader,nounits'], { encoding: 'utf8', windowsHide: true, timeout: 5000 }) }); } catch (error) { report.errors.push(error.message); } };
  try {
    const routes = new Map([...manifest.sources.filter(row => row.route), ...manifest.assets].map(row => [row.route, row]));
    server = createServer(async (request, response) => {
      try {
        const route = new URL(request.url, 'http://127.0.0.1').pathname, row = routes.get(route);
        if (!row) { response.writeHead(404); response.end(); return; }
        const bytes = await readFile(row.archive ?? row.path);
        if (sha256(bytes) !== row.sha256) throw new Error('HTTP input changed: ' + route);
        response.writeHead(200, { 'content-type': route === '/' ? 'text/html; charset=utf-8' : route.endsWith('.js') ? 'text/javascript' : route.endsWith('.png') ? 'image/png' : 'application/octet-stream' });
        response.end(bytes);
      } catch (error) { report.errors.push(error.message); response.writeHead(500); response.end(); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const body = async () => {
      budget.launched = 1;
      await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
      context = await chromium.launchPersistentContext(path.resolve(c.stage + '/acceptanceProfile'), { executablePath: c.browserExecutable, headless: false, viewport: null, ignoreDefaultArgs: ['--enable-automation'], args: ['--cloud-viewer-temporal-native=20261116-registered-inputs', '--js-flags=--max-old-space-size=2048', '--force-device-scale-factor=1', '--high-dpi-support=1', '--kiosk', '--window-position=0,0'], timeout: 30000 });
      page = context.pages()[0] ?? await context.newPage();
      page.setDefaultTimeout(30000);
      await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
      page.on('pageerror', error => report.errors.push(error.message));
      page.on('worker', worker => { const row = { url: worker.url(), openedAt: Date.now() }; report.workers.push(row); worker.on('close', () => { row.closedAt = Date.now(); }); });
      const observe = (action, options = {}) => page.evaluate(({ action, options }) => window.probe(action, options), { action, options });
      const frames = count => page.evaluate(count => window.frames(count), count);
      const configure = async patch => { await page.evaluate(patch => window.configure(patch), patch); await page.evaluate(() => window.ready()); };
      const hdr = async pipeline => { await page.evaluate(pipeline => viewer.scene.updateHdrConfiguration({ pipeline }), pipeline); await page.evaluate(() => window.readyHdr()); await frames(2); };
      const aa = async mode => { await page.evaluate(mode => viewer.scene.updateAntiAliasingConfiguration({ mode }), mode); await page.evaluate(() => readyField('antiAliasing', 'antiAliasingState')); await frames(2); };
      const reference = async name => {
        const item = await page.evaluate(() => window.binaryProbe()), bytes = Buffer.from(item.base64, 'base64');
        if (bytes.length !== item.metadata.layout.byteLength) throw new Error('Small reference binary extent mismatch');
        await writeFile(directory + '/' + name + '.bin', bytes, { flag: 'wx' });
        const metadata = { ...item.metadata, binary: { sha256: sha256(bytes), bytes: bytes.length } };
        await writeFile(directory + '/' + name + '.json', JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx' });
        report.captures.push({ name, ...metadata.binary });
      };
      await page.goto(url);
      await page.bringToFront();
      const session = await context.newCDPSession(page);
      const nativeWindow = await session.send('Browser.getWindowForTarget');
      raw.hostWindowBefore = nativeWindow;
      await session.send('Browser.setWindowBounds', { windowId: nativeWindow.windowId, bounds: { windowState: 'fullscreen' } });
      try {
        await page.waitForFunction(({ width, height }) => {
          const state = { width: innerWidth, height: innerHeight, devicePixelRatio, visibility: document.visibilityState, focused: document.hasFocus() };
          const rows = window.hostWindowObservations ??= [];
          if (!rows.length || JSON.stringify(rows.at(-1).state) !== JSON.stringify(state)) rows.push({ at: performance.now(), state });
          return state.width === width && state.height === height && state.devicePixelRatio === 1 && state.visibility === 'visible' && state.focused;
        }, host.primaryScreen, { timeout: 5000 });
      } finally {
        raw.hostWindowObservations = await page.evaluate(() => window.hostWindowObservations ?? []);
        raw.hostWindowAfter = await session.send('Browser.getWindowBounds', { windowId: nativeWindow.windowId });
        await save();
      }
      raw.visibleWindow = await page.evaluate(() => ({ width: innerWidth, height: innerHeight, devicePixelRatio, visibility: document.visibilityState, focused: document.hasFocus() }));
      if (raw.visibleWindow.width !== host.primaryScreen.width || raw.visibleWindow.height !== host.primaryScreen.height || raw.visibleWindow.devicePixelRatio !== 1 || raw.visibleWindow.visibility !== 'visible' || !raw.visibleWindow.focused) throw new Error('Visible primary-window physical extent/focus mismatch');
      raw.initial = await page.evaluate(() => window.create());
      await page.evaluate(() => window.ready());
      await frames(8);
      raw.compositionControls = await observe('controls');
      await save();
      if (raw.compositionControls.status !== 'passed') throw new Error('Production composition controls failed');
      await observe('armTransition', { enabled: true, coverage: .6 });
      await configure({ clouds: { enabled: true, coverage: .6 } });
      raw.enabled = await observe('transition');
      raw.jitter = await observe('jitter');
      await reference('small-cesium-local');
      await page.evaluate(() => window.pose('surface'));
      raw.shadowBefore = await observe('surface');
      await observe('armTransition', { enabled: true, coverage: .9 });
      await configure({ clouds: { coverage: .9 } });
      raw.contentChanged = await observe('transition');
      raw.shadowAfter = await observe('surface');
      await page.evaluate(() => window.pose('local'));
      await frames(8);
      await reference('small-cesium-dense');
      raw.exposureBefore = await observe('state');
      await configure({ naturalLighting: { exposureEV100: 14, moonEnabled: false } });
      raw.exposureAfter = await observe('state');
      await configure({ naturalLighting: { exposureEV100: 15, moonEnabled: false } });
      await hdr('unreal');
      await frames(8);
      await reference('small-unreal-local');
      await page.evaluate(() => viewer.configureRenderLoop({ enabled: false, targetFrameRate: 240, loadTimeRatio: .5 }));
      raw.submitFault = await observe('manual', { kind: 'submit' });
      raw.recovery = await observe('manual', { kind: 'normal' });
      raw.acceptedFault = await observe('manual', { kind: 'accepted' });
      await page.evaluate(() => viewer.configureRenderLoop({ enabled: true, targetFrameRate: 240, loadTimeRatio: .5 }));
      await page.evaluate(({ width, height }) => viewer.resize(width, height, 1), host.primaryScreen);
      await frames(8);
      raw.mainExtent = await observe('state');
      for (const pipeline of ['cesium', 'unreal']) {
        await hdr(pipeline);
        for (const mode of ['off', 'taa']) {
          await aa(mode);
          for (const move of [false, true]) {
            await page.evaluate(() => window.pose('local'));
            await frames(8);
            const name = pipeline + '-' + mode + '-' + (move ? 'move' : 'static');
            await page.evaluate(text => window.label(text), 'Ordinary Viewer · ' + pipeline + ' HDR · clouds ' + (mode === 'taa' ? 'temporal + scene TAA' : 'full + AA off') + ' · ' + host.primaryScreen.width + '×' + host.primaryScreen.height + ' · ' + (move ? 'moving' : 'static'));
            gpu();
            monitor = setInterval(gpu, 1000);
            const visibility = await page.evaluate(() => ({ visibility: document.visibilityState, focused: document.hasFocus() }));
            if (visibility.visibility !== 'visible' || !visibility.focused) throw new Error('Native measurement window lost foreground visibility');
            try { raw.windows.push({ name, pipeline, mode, visibility, ...await observe('window', { count: manifest.qualityGates.windowFrames, durationMs: manifest.qualityGates.windowDurationMs, maximumFrames: manifest.qualityGates.maximumWindowFrames, move }) }); }
            finally { clearInterval(monitor); monitor = undefined; gpu(); }
            if (!move || mode === 'taa') {
              const file = name + '.png';
              await page.screenshot({ path: directory + '/' + file });
              report.screenshots.push({ file, width: host.primaryScreen.width, height: host.primaryScreen.height });
            }
            await save();
          }
        }
      }
      await observe('armTransition', { enabled: false });
      await configure({ clouds: { enabled: false } });
      raw.disabled = await observe('transition');
      await page.evaluate(() => viewer.resize(160, 90, 1));
      await configure({ clouds: { enabled: true, coverage: .6 } });
      await frames(4);
      raw.restored = await observe('state');
      raw.environmentErrors = await page.evaluate(() => environmentErrors);
      await page.evaluate(() => viewer.destroy());
      raw.final = await page.evaluate(() => finalResourcesPromise);
      await save();
      if (report.errors.length || raw.final.errors.length) throw new Error('Unexpected native errors');
      report.status = 'executed-awaiting-analysis-and-visual-review';
    };
    const timeout = new Promise((_, reject) => { deadline = setTimeout(() => reject(new Error('Single native group exceeded300 seconds')), c.deadlineMs); });
    await Promise.race([body(), timeout]);
  } catch (error) {
    report.status = 'failed'; report.failure = error.stack ?? String(error); process.exitCode = 1;
    if (page && !page.isClosed()) {
      let evidenceTimeout;
      try { raw.failureState = await Promise.race([page.evaluate(() => window.probe?.('state')), new Promise((_, reject) => { evidenceTimeout = setTimeout(() => reject(new Error('Failure observation exceeded2 seconds; state unknown')), 2000); })]); }
      catch (reason) { raw.failureState = { status: 'unknown', reason: reason.message }; }
      finally { clearTimeout(evidenceTimeout); }
    }
  } finally {
    clearTimeout(deadline); clearInterval(monitor);
    let closeTimeout;
    try { await Promise.race([context?.close(), new Promise((_, reject) => { closeTimeout = setTimeout(() => reject(new Error('Own browser cleanup exceeded10 seconds')), 10000); })]); }
    catch (error) {
      report.errors.push(error.message); report.status = 'failed'; process.exitCode = 1;
      // The exact task launch marker scopes forced process-tree cleanup to this browser only.
      const cleanup = "$pids = @(Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'chrome.exe' -and $_.CommandLine -like '*--cloud-viewer-temporal-native=20261116*' -and $_.CommandLine -like '*cloudViewerTemporal*acceptanceProfile*' } | Select-Object -ExpandProperty ProcessId); foreach ($browserPid in $pids) { & taskkill.exe /PID $browserPid /T /F }";
      try { report.forcedOwnBrowserCleanup = execFileSync('powershell.exe', ['-NoProfile', '-Command', cleanup], { encoding: 'utf8', windowsHide: true, timeout: 10000 }); }
      catch (reason) { report.errors.push(reason.message); }
    } finally { clearTimeout(closeTimeout); }
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
    await save();
    report.storage = await storage();
    if (report.storage.bytes > c.maximumRetainedBytes) { report.status = 'failed'; report.errors.push('Cumulative storage cap exceeded'); process.exitCode = 1; }
    report.elapsedMs = Date.now() - started;
    budget.state = report.status === 'failed' ? 'failed-terminal' : 'completed';
    budget.finishedAt = new Date().toISOString(); budget.elapsedMs = report.elapsedMs;
    await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
    await writeFile(directory + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ directory, status: report.status, elapsedMs: report.elapsedMs, screenshots: report.screenshots.length, captures: report.captures.length, storageBytes: report.storage.bytes }));
    if (report.failure) console.error(report.failure);
  }
}
