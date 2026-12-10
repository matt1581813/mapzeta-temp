import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

const c = JSON.parse(await readFile('tools/cloudViewerTemporal/config.json', 'utf8'));
if (!process.execArgv.includes('--max-old-space-size=2000')) throw new Error('Parent requires2000MiB');
const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-offline';
const store = await archiveWriter(c, directory);
const report = { directory, inputs: [], outputs: [], commands: [], reusedTests: [], nativeStarted: false };
const prior = JSON.parse(await readFile(c.priorCpu, 'utf8'));
const cpuEvidence = [{ path: c.priorCpu, record: prior }];
try {
  const pointer = JSON.parse(await readFile(c.taskDirectory + '/latestOffline.json', 'utf8'));
  const bytes = await readFile(pointer.path);
  if (sha256(bytes) !== pointer.sha256) throw new Error('Prior offline identity changed');
  const record = JSON.parse(bytes);
  if (record.status === 'passed') cpuEvidence.unshift({ path: pointer.path, record });
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const capture = { name: 'bounded-viewer-inputs', setup(plugin) {
  plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
    const bytes = await readFile(args.path), extension = path.extname(args.path);
    report.inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
    return { contents: bytes.toString(), loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
  });
} };
const aliases = { 'three/tsl': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js', 'three/webgpu': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js', three: 'D:/three-geospatial/three-geospatial/node_modules/three', '@takram/three-geospatial/webgpu': path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs') };

async function command(args, label) {
  const started = Date.now();
  const row = await new Promise(resolve => {
    const child = spawn(process.execPath, ['--max-old-space-size=1024', ...args], { windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', error;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reason => { error = reason.message; });
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal, stdout, stderr, error, elapsedMs: Date.now() - started }));
  });
  report.commands.push({ label, command: [process.execPath, '--max-old-space-size=1024', ...args], ...row });
  await writeFile(directory + '/' + label + '.log', row.stdout + row.stderr, { flag: 'wx' });
  console.log(label + ': ' + row.exitCode);
  if (row.exitCode !== 0) throw new Error('Offline command failed: ' + label);
}

let failure;
try {
  const compiled = await build({ entryPoints: c.cpuEntries, outdir: c.stage + '/cpu', outbase: 'tests', bundle: true, format: 'esm', platform: 'node', target: 'node24', loader: { '.wgsl': 'text' }, alias: aliases, plugins: [capture], metafile: true });
  report.cpuMetafile = compiled.metafile;
  for (const [file, output] of Object.entries(compiled.metafile.outputs)) {
    const bytes = await readFile(file), row = { ...await store(file, bytes), entryPoint: output.entryPoint };
    report.outputs.push(row);
    const old = cpuEvidence.find(item => item.record.outputs.some(output => output.entryPoint === row.entryPoint && output.sha256 === row.sha256));
    if (old) report.reusedTests.push({ entry: row.entryPoint, sha256: row.sha256, evidence: old.path, reason: 'Exact compiled executable byte identity' });
    else await command(['--test', '--test-concurrency=1', file], path.basename(file));
  }
  const strict = await Promise.allSettled(c.strictProjects.map(project => command(['node_modules/typescript/bin/tsc', '--noEmit', '-p', project], project)));
  if (strict.some(row => row.status === 'rejected')) throw new Error('A strict project failed');
  const ordinary = await build({ entryPoints: { mapzeta: 'src/index.ts', 'workers/sceneWorker': 'src/render/sceneWorker.ts', 'workers/resourceWorker': 'src/resource/resourceWorker.ts' }, outdir: c.stage + '/ordinary', bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, plugins: [capture], metafile: true });
  report.ordinaryMetafile = ordinary.metafile;
  report.graphs = [];
  for (const [file, output] of Object.entries(ordinary.metafile.outputs)) {
    report.outputs.push({ ...await store(file, await readFile(file)), entryPoint: output.entryPoint });
    if (!output.entryPoint) continue;
    const pending = [file], seen = new Set(), inputs = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const input of Object.keys(ordinary.metafile.outputs[current].inputs)) inputs.add(input);
      for (const imported of ordinary.metafile.outputs[current].imports) if (!imported.external) pending.push(imported.path);
    }
    for (const input of inputs) {
      if (input.startsWith('tests/') || input.includes('cloudForkReference')) throw new Error('Fixture entered ordinary graph');
      if (output.entryPoint === 'src/index.ts' && (input.startsWith('src/render/') || input.startsWith('src/resource/'))) throw new Error('Execution owner in main graph');
      if (output.entryPoint !== 'src/index.ts' && (input.startsWith('src/main/') || input.startsWith('widgets/'))) throw new Error('Main owner in Worker graph');
    }
    report.graphs.push({ entry: output.entryPoint, inputs: [...inputs].sort() });
  }
  for (const row of report.inputs) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Input drift: ' + row.path);
  const baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline.json', 'utf8'));
  for (const row of baseline.protectedAcceptedCloud) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Accepted cloud shader changed');
  const formal = JSON.parse(await readFile(baseline.formalIdentity, 'utf8'));
  for (const row of [...formal.formal, formal.formalMetadata]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Formal output changed');
  report.status = 'passed';
} catch (error) { failure = error; report.status = 'failed'; report.error = error.stack; }
await writeFile(directory + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
await writeFile(c.taskDirectory + '/latestOffline.json', JSON.stringify({ path: directory + '/results.json', sha256: sha256(await readFile(directory + '/results.json')) }, null, 2) + '\n');
console.log(JSON.stringify({ directory, status: report.status, commands: report.commands.length, reused: report.reusedTests.length }));
if (failure) throw failure;
