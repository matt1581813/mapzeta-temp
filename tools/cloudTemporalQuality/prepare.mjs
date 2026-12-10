import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { installNvidiaInitialization } from '../../tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs';

const configPath = 'tools/cloudTemporalQuality/config.json';
const c = JSON.parse(await readFile(configPath, 'utf8'));
const baseline = JSON.parse(await readFile(c.taskDirectory + '/baseline/manifest.json', 'utf8'));
const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-preparation';
await mkdir(directory + '/sourceStore', { recursive: true });
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
const inputs = [], sources = [], assets = [], gates = [];
const aliases = {
  'three/tsl': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js',
  'three/webgpu': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js',
  three: 'D:/three-geospatial/three-geospatial/node_modules/three',
  '@takram/three-geospatial/webgpu': path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs'),
};
async function store(file, bytes, namespace = 'file') {
  const sha256 = hash(bytes), archive = directory + '/sourceStore/' + sha256;
  try { await writeFile(archive, bytes, { flag: 'wx' }); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  return { path: file.replaceAll('\\', '/'), namespace, sha256, bytes: bytes.length, archive };
}
const capture = {
  name: 'quality-frozen-and-current-compiler-inputs',
  setup(plugin) {
    plugin.onResolve({ filter: /^cloud-quality-(baseline-resolve|frozen-view)$/ }, args => ({ path: args.path.endsWith('baseline-resolve') ? 'src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts' : 'src/render/features/volume/clouds/CloudViewPass.ts', namespace: 'qualityFrozen' }));
    plugin.onResolve({ filter: /^cloud-frozen-geometry-wgsl$/ }, () => ({ path: 'src/render/features/volume/clouds/shaders/cloudGeometryMath.wgsl', namespace: 'qualityFrozen' }));
    plugin.onResolve({ filter: /^\./, namespace: 'qualityFrozen' }, args => {
      const file = path.posix.normalize(path.posix.join(path.posix.dirname(args.importer), args.path)).replace(/\.js$/, '.ts');
      return file.startsWith('src/render/features/volume/clouds/') || file.startsWith('src/render/features/temporalReconstruction/clouds/') ? { path: file, namespace: 'qualityFrozen' } : { path: path.resolve(file), namespace: 'file' };
    });
    plugin.onLoad({ filter: /.*/, namespace: 'qualityFrozen' }, async args => {
      const row = baseline.sourceRows.find(row => row.path === args.path);
      if (!row) throw new Error('Frozen subtree source was not saved: ' + args.path);
      const bytes = await readFile(c.taskDirectory + '/baseline/sourceStore/' + row.sha256);
      if (hash(bytes) !== row.sha256) throw new Error('Frozen source identity mismatch');
      let extractedPredicate;
      if (args.path.endsWith('/cloudGeometryMath.wgsl')) {
        // The first native group failed because the split scene file had no predicate.
        // Validate the actual frozen math input and the probe's extraction before a browser can start.
        const matches = [...bytes.toString('utf8').matchAll(/fn cloudScenePairLess\([^\n]+/g)];
        if (matches.length !== 1) throw new Error('Frozen GeometryProbe needs exactly one real cloudScenePairLess definition');
        extractedPredicate = matches[0][0].replace('fn cloudScenePairLess', 'fn frozenPairLess');
        if (!extractedPredicate.startsWith('fn frozenPairLess(')) throw new Error('Frozen predicate extraction failed');
      }
      inputs.push({ ...await store(args.path, bytes, 'qualityFrozen'), extractedPredicate });
      return { contents: bytes.toString('utf8'), loader: args.path.endsWith('.wgsl') ? 'text' : 'ts', resolveDir: path.resolve(path.dirname(args.path)) };
    });
    plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
      const bytes = await readFile(args.path), extension = path.extname(args.path);
      inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
      return { contents: bytes.toString('utf8'), loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
    });
  },
};
const result = await build({ entryPoints: { qualityWorker: 'tests/browser/cloudTemporal/quality/sceneWorker.mjs' }, outdir: c.stage + '/native', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, alias: aliases, metafile: true, legalComments: 'eof', plugins: [capture], banner: { js: '(' + installNvidiaInitialization.toString() + ')(globalThis);' } });
for (const file of [configPath, 'tools/cloudTemporalQuality/offline.mjs', 'tools/cloudTemporalQuality/prepare.mjs', 'tools/cloudTemporalQuality/native.mjs', 'tools/cloudTemporalQuality/hostPreflight.ps1', 'tools/cloudTemporalQuality/analyse.py', 'tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs', c.taskDirectory + '/task.md', c.taskDirectory + '/proposal.md']) sources.push(await store(file, await readFile(file)));
for (const file of Object.keys(result.metafile.outputs)) sources.push(await store(file, await readFile(file)));
for (const name of ['local_weather.png', 'turbulence.png', 'shape.bin', 'shape_detail.bin', 'stbn.bin', 'physicalLuts.json']) {
  const file = '.tmp/.build/cloudTemporal/assets/' + name, bytes = await readFile(file);
  assets.push({ path: file, sha256: hash(bytes), bytes: bytes.length, route: '/dist/assets/' + name });
}
const runs = (await readdir(c.taskDirectory + '/runs')).sort().reverse();
for (const mode of ['cpu', 'strict', 'build']) {
  const candidate = runs.find(name => name.endsWith('-' + mode));
  const file = c.taskDirectory + '/runs/' + candidate + '/results.json', bytes = await readFile(file), report = JSON.parse(bytes);
  if (report.status !== 'passed') throw new Error('Latest offline gate failed: ' + mode);
  for (const row of report.inputs) if (hash(await readFile(row.path)) !== row.sha256) throw new Error('Offline-tested source changed: ' + row.path);
  gates.push({ mode, path: file, sha256: hash(bytes), commands: report.commands.map(row => ({ label: row.label, exitCode: row.exitCode })) });
}
for (const row of inputs.filter(row => row.namespace === 'file')) if (hash(await readFile(row.path)) !== row.sha256) throw new Error('Native compiler input changed: ' + row.path);
for (const row of [...baseline.formal, baseline.formalMetadata]) if (hash(await readFile(row.path)) !== row.sha256) throw new Error('Protected formal output changed: ' + row.path);
const manifest = { createdAt: new Date().toISOString(), status: 'prepared-no-native-launch', directory, configPath, inputs, sources, assets, gates, metafile: result.metafile, frozenBaselineManifestSHA: hash(await readFile(c.taskDirectory + '/baseline/manifest.json')), numericCases: 44, visualCases: 4, visualExtent: [512, 288], sameSlice: 'Test-owned full oracle slice0 receives candidate accepted phase payload; original kernel unchanged', limits: { launches: 1, deadlineMs: 300000, retainedBytes: 2147483648, parentOldSpaceMiB: 2000, cpuChildren: 4, cpuChildOldSpaceMiB: 1024, cpuChildTimeoutMs: 60000 }, approval: 'Main reviewer must approve this manifest SHA before native.mjs run' };
const bytes = JSON.stringify(manifest, null, 2) + '\n';
await writeFile(directory + '/manifest.json', bytes, { flag: 'wx' });
await writeFile(c.taskDirectory + '/latestPreparation.json', JSON.stringify({ path: directory + '/manifest.json', sha256: hash(bytes) }, null, 2) + '\n');
console.log(JSON.stringify({ manifest: directory + '/manifest.json', sha256: hash(bytes), inputs: inputs.length, numericCases: 44, visualCases: 4 }));
