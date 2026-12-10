import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from './archives.mjs';

const config = JSON.parse(await readFile('tools/cloudAlphaHistory/config.json', 'utf8'));
if (!process.execArgv.includes('--max-old-space-size=2000')) throw new Error('Offline parent requires 2000 MiB old-space');
const directory = config.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-offline';
const store = await archiveWriter(config, directory);
const report = { directory, createdAt: new Date().toISOString(), inputs: [], outputs: [], commands: [], reusedTests: [], nativeStarted: false };
const priorCpu = JSON.parse(await readFile(config.priorCpu, 'utf8'));
const cpuEvidence = [{ path: config.priorCpu, record: priorCpu }];
try {
  const pointer = JSON.parse(await readFile(config.taskDirectory + '/latestOffline.json', 'utf8'));
  const bytes = await readFile(pointer.path);
  if (sha256(bytes) !== pointer.sha256) throw new Error('Prior bounded offline report changed');
  const record = JSON.parse(bytes);
  if (record.status === 'passed') cpuEvidence.unshift({ path: pointer.path, record });
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const capture = { name: 'alpha-exact-inputs', setup(plugin) {
  plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
    const bytes = await readFile(args.path), extension = path.extname(args.path);
    report.inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
    return { contents: bytes.toString('utf8'), loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
  });
} };
const aliases = { 'three/tsl': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js', 'three/webgpu': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js', three: 'D:/three-geospatial/three-geospatial/node_modules/three', '@takram/three-geospatial/webgpu': path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs') };

async function command(args, label) {
  const actual = ['--max-old-space-size=1024', ...args], started = Date.now();
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, actual, { windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', error;
    child.stdout.on('data', chunk => { stdout += chunk; }); child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reason => { error = reason.message; });
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal, error, stdout, stderr, elapsedMs: Date.now() - started }));
  });
  report.commands.push({ label, command: [process.execPath, ...actual], ...result });
  await writeFile(directory + '/' + label + '.log', result.stdout + result.stderr, { flag: 'wx' });
  console.log(label + ': ' + result.exitCode);
  return result.exitCode === 0;
}

let failure;
try {
  const cpu = await build({ entryPoints: config.cpuEntries, outdir: config.stage + '/cpu', outbase: 'tests/render/volume', bundle: true, format: 'esm', platform: 'node', target: 'node24', loader: { '.wgsl': 'text' }, alias: aliases, metafile: true, plugins: [capture] });
  report.cpuMetafile = cpu.metafile;
  for (const [file, description] of Object.entries(cpu.metafile.outputs)) {
    const bytes = await readFile(file), row = { ...await store(file, bytes), entryPoint: description.entryPoint, graph: 'cpu' }; report.outputs.push(row);
    const evidence = cpuEvidence.find(evidence => evidence.record.status === 'passed' && evidence.record.outputs.some(output => output.sha256 === row.sha256 && output.entryPoint === row.entryPoint));
    const prior = evidence?.record.outputs.find(output => output.sha256 === row.sha256 && output.entryPoint === row.entryPoint);
    if (prior) report.reusedTests.push({ entry: row.entryPoint, sha256: row.sha256, evidence: evidence.path, archive: prior.archive, reason: 'Exact compiled executable byte identity' });
    else if (!await command(['--test', '--test-concurrency=1', file], path.basename(file))) throw new Error('Affected CPU test failed: ' + file);
  }
  const strict = await Promise.all(config.strictProjects.map(project => command(['node_modules/typescript/bin/tsc', '--noEmit', '-p', project], project)));
  if (strict.some(passed => !passed)) throw new Error('Strict project failed');
  const ordinary = await build({ entryPoints: { mapzeta: 'src/index.ts', 'workers/sceneWorker': 'src/render/sceneWorker.ts', 'workers/resourceWorker': 'src/resource/resourceWorker.ts' }, outdir: config.stage + '/ordinary', bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, metafile: true, plugins: [capture] });
  report.ordinaryMetafile = ordinary.metafile;
  report.graphs = [];
  for (const [file, description] of Object.entries(ordinary.metafile.outputs)) {
    report.outputs.push({ ...await store(file, await readFile(file)), entryPoint: description.entryPoint, graph: 'ordinary' });
    if (!description.entryPoint) continue;
    const pending = [file], seen = new Set(), inputs = new Set();
    while (pending.length) {
      const current = pending.pop(); if (seen.has(current)) continue; seen.add(current);
      const item = ordinary.metafile.outputs[current]; for (const input of Object.keys(item.inputs)) inputs.add(input);
      for (const imported of item.imports) if (!imported.external) pending.push(imported.path);
    }
    for (const input of inputs) {
      if (input.startsWith('tests/') || input.includes('cloudForkReference')) throw new Error('Fixture in ordinary graph: ' + input);
      if (description.entryPoint === 'src/index.ts' && (input.startsWith('src/render/') || input.startsWith('src/resource/'))) throw new Error('Execution owner in main graph');
      if (description.entryPoint !== 'src/index.ts' && (input.startsWith('src/main/') || input.startsWith('widgets/'))) throw new Error('Main owner in Worker graph');
    }
    report.graphs.push({ entry: description.entryPoint, inputs: [...inputs].sort() });
  }
  for (const row of report.inputs) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Compiled source changed: ' + row.path);
  const baseline = JSON.parse(await readFile(config.taskDirectory + '/baseline.json', 'utf8'));
  for (const row of baseline.products.filter(row => !row.path.endsWith('/cloudVarianceClip.wgsl') && !row.path.endsWith('/cloudTemporalResolve.wgsl'))) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Protected repair product changed');
  const formal = JSON.parse(await readFile(baseline.formalIdentity.path, 'utf8'));
  for (const row of [...formal.formal, formal.formalMetadata]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Formal output changed');
  report.status = 'passed';
} catch (error) { failure = error; report.status = 'failed'; report.error = error.stack; }
await writeFile(directory + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
await writeFile(config.taskDirectory + '/latestOffline.json', JSON.stringify({ path: directory + '/results.json', sha256: sha256(await readFile(directory + '/results.json')) }, null, 2) + '\n');
console.log(JSON.stringify({ directory, status: report.status, commands: report.commands.length, reusedTests: report.reusedTests.length, newlyArchivedInputs: report.inputs.filter(row => !row.reused).length }));
if (failure) throw failure;
