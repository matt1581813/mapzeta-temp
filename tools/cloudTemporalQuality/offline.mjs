import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const configPath = 'tools/cloudTemporalQuality/config.json';
const config = JSON.parse(await readFile(configPath, 'utf8'));
const mode = process.argv[2];
if (!['cpu', 'strict', 'build'].includes(mode)) throw new Error('Expected cpu, strict or build');
if (!process.execArgv.includes('--max-old-space-size=2000')) throw new Error('Offline parent requires 2000 MiB old-space');
const run = config.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-' + mode;
await mkdir(run + '/sourceStore', { recursive: true });
const report = { mode, run, createdAt: new Date().toISOString(), inputs: [], outputs: [], commands: [], nativeStarted: false };
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const slash = value => value.replaceAll('\\', '/');
const aliases = {
  'three/tsl': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js',
  'three/webgpu': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js',
  three: 'D:/three-geospatial/three-geospatial/node_modules/three',
  '@takram/three-geospatial/webgpu': path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs'),
};
const capture = {
  name: 'cloud-quality-exact-offline-inputs',
  setup(builder) {
    builder.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
      const bytes = await readFile(args.path), sha256 = hash(bytes);
      const archive = run + '/sourceStore/' + sha256;
      try { await writeFile(archive, bytes, { flag: 'wx' }); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      report.inputs.push({ path: slash(path.relative(process.cwd(), args.path)), sha256, bytes: bytes.length, archive });
      const extension = path.extname(args.path);
      return { contents: bytes.toString('utf8'), loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
    });
  },
};

// Keep child heaps, duration and parallelism bounded independently of the orchestration process.
async function command(args, label) {
  const actual = ['--max-old-space-size=1024', ...args];
  const started = Date.now();
  const result = await new Promise(resolve => {
    const child = spawn(process.execPath, actual, { windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '', error;
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', reason => { error = reason.message; });
    child.on('close', (exitCode, signal) => resolve({ exitCode, signal, error, stdout, stderr, elapsedMs: Date.now() - started }));
  });
  await writeFile(run + '/' + label + '.log', result.stdout + result.stderr, { flag: 'wx' });
  report.commands.push({ command: [process.execPath, ...actual], label, ...result });
  console.log(label + ': ' + result.exitCode);
  return result.exitCode === 0;
}

let failure;
try {
  if (mode === 'strict') {
    const results = await Promise.all(config.strictProjects.map(project => command(['node_modules/typescript/bin/tsc', '--noEmit', '-p', project], project)));
    if (results.some(passed => !passed)) throw new Error('Strict project failed');
  } else {
    const ordinary = { mapzeta: 'src/index.ts', 'workers/sceneWorker': 'src/render/sceneWorker.ts', 'workers/resourceWorker': 'src/resource/resourceWorker.ts' };
    const result = await build({
      entryPoints: mode === 'cpu' ? config.cpuEntries : ordinary,
      outdir: config.stage + '/' + mode, outbase: mode === 'cpu' ? 'tests/render/volume' : undefined,
      bundle: true, splitting: mode === 'build', format: 'esm', platform: mode === 'cpu' ? 'node' : 'browser',
      target: mode === 'cpu' ? 'node24' : 'es2022', loader: { '.wgsl': 'text' },
      alias: mode === 'cpu' ? aliases : undefined, metafile: true, legalComments: 'eof', plugins: [capture],
    });
    report.metafile = result.metafile;
    for (const [file, info] of Object.entries(result.metafile.outputs)) {
      const bytes = await readFile(file), archive = run + '/sourceStore/' + hash(bytes);
      await writeFile(archive, bytes, { flag: 'wx' });
      report.outputs.push({ path: file, sha256: hash(bytes), bytes: bytes.length, archive, entryPoint: info.entryPoint });
    }
    if (mode === 'cpu') {
      const entries = report.outputs.filter(output => output.entryPoint);
      let cursor = 0;
      const results = await Promise.all(Array.from({ length: Math.min(4, entries.length) }, async () => {
        let passed = true;
        while (cursor < entries.length) {
          const entry = entries[cursor++];
          passed = await command(['--test', '--test-concurrency=1', entry.path], slash(path.relative(config.stage + '/cpu', entry.path)).replaceAll('/', '_')) && passed;
        }
        return passed;
      }));
      if (results.some(passed => !passed)) throw new Error('Affected production-owner CPU test failed');
    } else {
      report.graphs = [];
      for (const [output, info] of Object.entries(result.metafile.outputs)) {
        if (!info.entryPoint) continue;
        const seen = new Set(), inputs = new Set(), pending = [output];
        while (pending.length) {
          const current = pending.pop();
          if (seen.has(current)) continue;
          seen.add(current);
          const item = result.metafile.outputs[current];
          for (const source of Object.keys(item.inputs)) inputs.add(source);
          for (const imported of item.imports) if (!imported.external) pending.push(imported.path);
        }
        for (const source of inputs) {
          if (source.startsWith('tests/') || source.includes('cloudForkReference')) throw new Error('Fixture/reference entered ordinary graph: ' + source);
          if (info.entryPoint === 'src/index.ts' && (source.startsWith('src/render/') || source.startsWith('src/resource/'))) throw new Error('Execution owner entered main graph: ' + source);
          if (info.entryPoint !== 'src/index.ts' && (source.startsWith('src/main/') || source.startsWith('widgets/'))) throw new Error('Main owner entered Worker graph: ' + source);
        }
        report.graphs.push({ entry: info.entryPoint, output, inputs: [...inputs].sort() });
      }
    }
  }
  for (const input of report.inputs) if (hash(await readFile(input.path)) !== input.sha256) throw new Error('Input changed during offline run: ' + input.path);
  for (const output of report.outputs) if (hash(await readFile(output.path)) !== output.sha256) throw new Error('Output changed during offline run: ' + output.path);
  const baseline = JSON.parse(await readFile(config.taskDirectory + '/baseline/manifest.json', 'utf8'));
  for (const file of [...baseline.formal, baseline.formalMetadata]) if (hash(await readFile(file.path)) !== file.sha256) throw new Error('Protected formal output changed: ' + file.path);
  report.status = 'passed';
} catch (error) {
  failure = error;
  report.status = 'failed';
  report.error = error.stack;
}
await writeFile(run + '/results.json', JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
console.log(JSON.stringify({ run, status: report.status, inputs: report.inputs.length, outputs: report.outputs.length }));
if (failure) throw failure;
