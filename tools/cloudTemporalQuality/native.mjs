import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

const c = JSON.parse(await readFile('tools/cloudTemporalQuality/config.json', 'utf8'));
const mode = process.argv[2];
if (!['preflight', 'run'].includes(mode)) throw new Error('Expected preflight or run');
if (!process.execArgv.includes('--max-old-space-size=2000')) throw new Error('Parent requires 2000 MiB old-space');
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const pointer = JSON.parse(await readFile(c.taskDirectory + '/latestPreparation.json', 'utf8'));
const manifestBytes = await readFile(pointer.path);
if (hash(manifestBytes) !== pointer.sha256) throw new Error('Prepared manifest changed');
const manifest = JSON.parse(manifestBytes), baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline/manifest.json', 'utf8'));
for (const row of [...manifest.inputs, ...manifest.sources]) {
  if (hash(await readFile(row.archive)) !== row.sha256) throw new Error('Compiler archive changed: ' + row.path);
  if (row.namespace === 'file' && hash(await readFile(row.path)) !== row.sha256) throw new Error('Prepared current input changed: ' + row.path);
}
for (const row of [...manifest.assets, ...manifest.gates, ...baseline.formal, baseline.formalMetadata]) if (hash(await readFile(row.path)) !== row.sha256) throw new Error('Prepared identity changed: ' + row.path);

async function storage() {
  const roots = baseline.storage.roots.map(row => row.root), rows = [];
  for (const root of roots) {
    let bytes = 0, files = 0, pending = [root];
    while (pending.length) {
      const current = pending.pop(); let entries;
      try { entries = await readdir(current, { withFileTypes: true }); }
      catch (error) { if (error.code === 'ENOENT') continue; throw error; }
      for (const entry of entries) {
        const file = current + '/' + entry.name;
        if (entry.isDirectory()) pending.push(file);
        else if (entry.isFile()) { bytes += (await stat(file)).size; files++; }
        else throw new Error('Evidence ledger does not follow links: ' + file);
      }
    }
    rows.push({ root, bytes, files });
  }
  return { roots: rows, bytes: rows.reduce((sum, row) => sum + row.bytes, 0), limitBytes: c.maximumRetainedBytes, reserveBytes: c.launchReserveBytes };
}
const host = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', 'tools/cloudTemporalQuality/hostPreflight.ps1', '-TaskPid', String(process.pid)], { encoding: 'utf8', windowsHide: true, timeout: 20000 }));
const ledger = await storage();
if (ledger.bytes + c.launchReserveBytes > c.maximumRetainedBytes) throw new Error('Cumulative evidence reserve exceeds 2 GiB');
const preflight = { createdAt: new Date().toISOString(), manifest: pointer, host, storage: ledger, matrix: { numeric: manifest.numericCases, visual: manifest.visualCases, visualExtent: manifest.visualExtent }, browserStarted: false };
if (mode === 'preflight') {
  const file = manifest.directory + '/preflight-' + Date.now() + '.json';
  await writeFile(file, JSON.stringify(preflight, null, 2) + '\n', { flag: 'wx' });
  console.log(JSON.stringify({ file, manifestSHA: pointer.sha256, physicalScreen: host.primaryScreen, gpu: host.gpu, storageBytes: ledger.bytes, reserveBytes: ledger.reserveBytes }));
} else {
  const approval = JSON.parse(await readFile(c.taskDirectory + '/' + c.nativeApprovalFile, 'utf8'));
  if (approval.manifestSHA !== pointer.sha256 || approval.maximumLaunches !== 1 || approval.deadlineMs !== 300000 || !approval.decision) throw new Error('Main reviewer approval is missing or does not bind this manifest');
  const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-native';
  await mkdir(directory, { recursive: true });
  const budgetPath = c.taskDirectory + '/' + c.nativeBudgetFile;
  const budget = { state: 'running', directory, maximumLaunches: 1, launched: 0, deadlineMs: 300000, startedAt: new Date().toISOString(), manifestSHA: pointer.sha256, approval };
  await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n', { flag: 'wx' });
  const report = { status: 'running', directory, preflight, artifacts: [], metadata: [], workers: [], errors: [] };
  let server, context, deadline, timedOut = false;
  const started = Date.now();
  try {
    const routes = new Map(manifest.assets.map(row => [row.route, row]));
    const worker = manifest.sources.find(row => row.path.endsWith('/qualityWorker.js'));
    routes.set('/qualityWorker.js', worker);
    const html = `<!doctype html><meta charset="utf-8"><title>Cloud quality 512×288 fixture / no performance claim</title><canvas width="16" height="16"></canvas><script>
window.startQuality=()=>{window.qualityDone=new Promise((resolve,reject)=>{const worker=new Worker('/qualityWorker.js',{type:'module'});window.qualityWorker=worker;worker.onerror=e=>reject(new Error(e.message));worker.onmessage=async event=>{const m=event.data;try{if(m.type==='cloudNvidiaInitialization'){await window.qualityMetadata(m);return;}if(m.type==='qualityArtifact'){const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(new Blob([m.data]));});await window.saveQualityArtifact(m.name,base64,m.layout,m.meta);worker.postMessage({artifactAck:true});return;}resolve(m);}catch(error){reject(error);}};const canvas=document.querySelector('canvas').transferControlToOffscreen();worker.postMessage({canvas},[canvas]);});};
</script>`;
    server = createServer(async (request, response) => {
      try {
        const route = new URL(request.url, 'http://127.0.0.1').pathname;
        if (route === '/') { response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); response.end(html); return; }
        const row = routes.get(route);
        if (!row) { response.writeHead(404); response.end(); return; }
        const bytes = await readFile(row.archive ?? row.path);
        if (hash(bytes) !== row.sha256) throw new Error('HTTP route identity changed: ' + route);
        response.writeHead(200, { 'content-type': route.endsWith('.js') ? 'text/javascript' : route.endsWith('.png') ? 'image/png' : route.endsWith('.json') ? 'application/json' : 'application/octet-stream' }); response.end(bytes);
      } catch (error) { report.errors.push(error.message); response.writeHead(500); response.end(error.message); }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port;
    const body = async () => {
      const { chromium } = await import('playwright-core');
      budget.launched = 1;
      await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
      context = await chromium.launchPersistentContext(path.resolve(c.stage + '/' + c.nativeProfile), { executablePath: c.browserExecutable, headless: true, viewport: { width: 600, height: 360 }, timeout: 30000, args: ['--cloud-temporal-quality-native=20261116-corrected', '--js-flags=--max-old-space-size=2048'] });
      if (timedOut) throw new Error('Deadline elapsed during browser launch');
      const page = context.pages()[0] ?? await context.newPage();
      await context.route('**/*', route => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
      page.on('pageerror', error => report.errors.push(error.message));
      let closed;
      page.on('worker', worker => { const row = { url: worker.url(), openedAt: Date.now() }; report.workers.push(row); closed = new Promise(resolve => worker.on('close', () => { row.closedAt = Date.now(); resolve(); })); });
      await page.exposeFunction('qualityMetadata', metadata => { report.metadata.push(metadata); });
      await page.exposeFunction('saveQualityArtifact', async (name, base64, layout, meta) => {
        // Names are emitted by the frozen finite case matrix, not arbitrary filesystem paths.
        if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid capture artifact name');
        const bytes = Buffer.from(base64, 'base64');
        if (bytes.length !== layout.byteLength) throw new Error('Binary capture extent mismatch');
        const file = directory + '/' + name + '.bin';
        await writeFile(file, bytes, { flag: 'wx' });
        const metadata = { ...meta, layout, binary: { path: file, bytes: bytes.length, sha256: hash(bytes) } };
        await writeFile(directory + '/' + name + '.json', JSON.stringify(metadata, null, 2) + '\n', { flag: 'wx' });
        report.artifacts.push({ name, bytes: bytes.length, sha256: hash(bytes), phase: meta.phase, width: layout.width, height: layout.height });
      });
      await page.goto(url); await page.evaluate(() => window.startQuality());
      const raw = await page.evaluate(() => window.qualityDone);
      await writeFile(directory + '/raw.json', JSON.stringify(raw, null, 2) + '\n', { flag: 'wx' });
      if (raw.error) throw new Error(raw.error);
      await closed;
      const actual = raw.nvidiaInitialization?.actual;
      if (actual?.vendor !== 'nvidia' || actual?.architecture !== 'lovelace') throw new Error('Actual Worker did not execute on NVIDIA Lovelace');
      if (raw.result.cases.length !== 48 || report.artifacts.length !== 48 || report.workers.length !== 1 || !report.workers[0].closedAt || raw.result.cleanup.failures.length || raw.result.errors.length || report.errors.length) throw new Error('Finite capture or lifecycle gate failed');
      report.result = raw.result; report.status = 'executed-awaiting-offline-quality-review';
    };
    const timeout = new Promise((_, reject) => { deadline = setTimeout(() => { timedOut = true; reject(new Error('Native hard deadline exceeded 300 seconds')); }, Math.max(1, c.deadlineMs - (Date.now() - started))); });
    await Promise.race([body(), timeout]);
  } catch (error) { report.status = 'failed'; report.failure = error.stack; }
  finally {
    clearTimeout(deadline);
    try { await context?.close(); } catch (error) { report.errors.push(error.message); report.status = 'failed'; }
    if (server) await new Promise(resolve => server.close(resolve));
    report.storage = await storage();
    if (report.storage.bytes > c.maximumRetainedBytes) { report.status = 'failed'; report.errors.push('Cumulative 2 GiB cap exceeded'); }
    report.elapsedMs = Date.now() - started; report.finishedAt = new Date().toISOString();
    budget.state = report.status === 'failed' ? 'failed-terminal' : 'completed'; budget.elapsedMs = report.elapsedMs; budget.finishedAt = report.finishedAt;
    await writeFile(budgetPath, JSON.stringify(budget, null, 2) + '\n');
    await writeFile(directory + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
    console.log(JSON.stringify({ directory, status: report.status, elapsedMs: report.elapsedMs, captures: report.artifacts.length, storageBytes: report.storage.bytes }));
  }
  if (report.status === 'failed') throw new Error(report.failure ?? report.errors.join('\n'));
}
