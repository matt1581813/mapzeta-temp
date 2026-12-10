import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';
import { installNvidiaInitialization } from '../../tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs';

const c = JSON.parse(await readFile('tools/cloudSpatialCurrent/config.json', 'utf8'));
const old = JSON.parse(await readFile(c.priorExecution, 'utf8'));
const originalRoot = c.priorTaskDirectory + '/baseline';
const original = JSON.parse(await readFile(originalRoot + '/manifest.json', 'utf8'));
const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-preparation';
const store = await archiveWriter(c, directory), inputs = [], sources = [], assets = [];
await mkdir(c.stage, { recursive: true });

// Reuse the accepted native driver. Only task paths, storage roots, host wrapper and run marker change.
const driverOrigin = old.sources.find(row => row.path === 'tools/cloudTemporalQuality/native.mjs');
const originBytes = await readFile(driverOrigin.archive);
if (sha256(originBytes) !== driverOrigin.sha256) throw new Error('Retained native driver changed');
let driver = originBytes.toString('utf8');
const patches = [
  ["'tools/cloudTemporalQuality/config.json'", "'tools/cloudSpatialCurrent/config.json'"],
  ["c.taskDirectory + '/baseline/manifest.json'", "c.priorTaskDirectory + '/baseline/manifest.json'"],
  ["const roots = baseline.storage.roots.map(row => row.root), rows = [];", "const roots = c.storageRoots, rows = [];"],
  ["'tools/cloudTemporalQuality/hostPreflight.ps1'", "'tools/cloudSpatialCurrent/hostPreflight.ps1'"],
  ["--cloud-temporal-quality-native=20261116-corrected", "--cloud-temporal-quality-native=20261116-spatial-current"],
];
for (const [before, after] of patches) {
  if (driver.split(before).length !== 2) throw new Error('Native task adapter hunk does not match exactly once: ' + before);
  driver = driver.replace(before, after);
}
const driverPath = c.stage + '/nativeDriver.mjs';
await writeFile(driverPath, driver);
const driverRow = await store(driverPath, Buffer.from(driver));
sources.push(driverRow, { ...driverOrigin, namespace: 'retainedNativeDriver' });

const frozen = { name: 'spatial-passed-alpha-baseline', setup(plugin) {
  plugin.onResolve({ filter: /^cloud-spatial-baseline-resolve$/ }, () => ({ path: 'src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts', namespace: 'spatialBaseline' }));
  plugin.onResolve({ filter: /^cloud-quality-frozen-view$/ }, () => ({ path: 'src/render/features/volume/clouds/CloudViewPass.ts', namespace: 'frozenFull' }));
  plugin.onResolve({ filter: /^cloud-frozen-geometry-wgsl$/ }, () => ({ path: 'src/render/features/volume/clouds/shaders/cloudGeometryMath.wgsl', namespace: 'frozenFull' }));
  for (const namespace of ['spatialBaseline', 'frozenFull']) {
    plugin.onResolve({ filter: /^\./, namespace }, args => {
      const file = path.posix.normalize(path.posix.join(path.posix.dirname(args.importer), args.path)).replace(/\.js$/, '.ts');
      return file.startsWith('src/render/features/volume/clouds/') || file.startsWith('src/render/features/temporalReconstruction/clouds/') ? { path: file, namespace } : { path: path.resolve(file), namespace: 'file' };
    });
    plugin.onLoad({ filter: /.*/, namespace }, async args => {
      const row = namespace === 'frozenFull' ? original.sourceRows.find(row => row.path === args.path) : old.inputs.find(row => row.namespace === 'file' && row.path === args.path);
      if (!row) throw new Error('Frozen input missing: ' + namespace + ':' + args.path);
      const archive = namespace === 'frozenFull' ? originalRoot + '/sourceStore/' + row.sha256 : row.archive;
      let bytes = await readFile(archive);
      if (sha256(bytes) !== row.sha256) throw new Error('Frozen input identity mismatch');
      if (args.path.endsWith('/cloudGeometryMath.wgsl') && [...bytes.toString().matchAll(/fn cloudScenePairLess\([^\n]+/g)].length !== 1) throw new Error('Frozen probe predicate extraction would fail');
      inputs.push(await store(args.path, bytes, namespace));
      return { contents: bytes.toString('utf8'), loader: args.path.endsWith('.wgsl') ? 'text' : 'ts', resolveDir: path.resolve(path.dirname(args.path)) };
    });
  }
  plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
    const bytes = await readFile(args.path), extension = path.extname(args.path);
    inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
    return { contents: bytes.toString('utf8'), loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
  });
} };
const aliases = { 'three/tsl': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.TSL.js', 'three/webgpu': 'D:/three-geospatial/three-geospatial/node_modules/three/src/Three.WebGPU.js', three: 'D:/three-geospatial/three-geospatial/node_modules/three', '@takram/three-geospatial/webgpu': path.resolve('tests/browser/cloudTemporal/temporal/referenceFunctions.mjs') };
const result = await build({ entryPoints: { qualityWorker: 'tests/browser/cloudTemporal/spatialCurrent/sceneWorker.mjs' }, outdir: c.stage + '/native', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, alias: aliases, metafile: true, plugins: [frozen], banner: { js: '(' + installNvidiaInitialization.toString() + ')(globalThis);' } });
for (const file of ['tools/cloudSpatialCurrent/config.json', 'tools/cloudSpatialCurrent/offline.mjs', 'tools/cloudSpatialCurrent/prepare.mjs', 'tools/cloudSpatialCurrent/native.mjs', 'tools/cloudSpatialCurrent/hostPreflight.ps1', 'tools/cloudSpatialCurrent/analyse.py', 'tools/cloudSpatialCurrent/qualityGates.json', 'tools/cloudAlphaHistory/archives.mjs', 'tools/cloudAlphaHistory/offline.mjs', 'tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs', 'tools/cloudTemporalQuality/hostPreflight.ps1', 'tools/cloudNvidiaTemporal/hostPreflight.ps1', c.stage + '/offlineDriver.mjs', c.taskDirectory + '/task.md', c.taskDirectory + '/proposal.md']) sources.push(await store(file, await readFile(file)));
for (const file of Object.keys(result.metafile.outputs)) sources.push(await store(file, await readFile(file)));
for (const row of old.assets) {
  if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Original local asset changed');
  assets.push(row);
}
const offlinePointer = JSON.parse(await readFile(c.taskDirectory + '/latestOffline.json', 'utf8'));
const offlineBytes = await readFile(offlinePointer.path);
if (sha256(offlineBytes) !== offlinePointer.sha256) throw new Error('Offline report changed');
const offline = JSON.parse(offlineBytes);
if (offline.status !== 'passed') throw new Error('Offline gates did not pass');
for (const row of [...offline.inputs, ...inputs.filter(row => row.namespace === 'file')]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Offline/native source drift: ' + row.path);
const manifest = { createdAt: new Date().toISOString(), directory, status: 'prepared-no-native-launch', inputs, sources, assets, gates: [offlinePointer], metafile: result.metafile, driver: driverRow, driverOrigin, driverPatches: patches, passedAlphaBaseline: { path: c.priorExecution, sha256: sha256(await readFile(c.priorExecution)) }, numericCases: 44, visualCases: 4, visualExtent: [512, 288], visualAcceptedPhases: [20, 29, 30, 31], diagnosticSkipped: true, alphaFragmentControls: 10, spatialFragmentControls: 16, mathematicalControls: 10, variants: ['Passed Alpha+repair 3f8a99d2', 'Spatial current + same Alpha/repair', 'Frozen same-slice full'], qualityGates: JSON.parse(await readFile('tools/cloudSpatialCurrent/qualityGates.json', 'utf8')), reserve: 'Four approximately23MiB binary visual frames + small matrices/profile/bookkeeping within160MiB' };
const text = JSON.stringify(manifest, null, 2) + '\n';
await writeFile(directory + '/manifest.json', text, { flag: 'wx' });
await writeFile(c.taskDirectory + '/latestPreparation.json', JSON.stringify({ path: directory + '/manifest.json', sha256: sha256(text) }, null, 2) + '\n');
console.log(JSON.stringify({ manifest: directory + '/manifest.json', sha256: sha256(text), compilerInputs: inputs.length, newlyArchivedInputs: inputs.filter(row => !row.reused).length, driverSHA: driverRow.sha256 }));
