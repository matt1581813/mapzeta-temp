import { build } from 'esbuild';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from './archives.mjs';
import { installNvidiaInitialization } from '../../tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs';

const c = JSON.parse(await readFile('tools/cloudAlphaHistory/config.json', 'utf8'));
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
  ["'tools/cloudTemporalQuality/config.json'", "'tools/cloudAlphaHistory/config.json'"],
  ["c.taskDirectory + '/baseline/manifest.json'", "c.priorTaskDirectory + '/baseline/manifest.json'"],
  ["const roots = baseline.storage.roots.map(row => row.root), rows = [];", "const roots = [...baseline.storage.roots.map(row => row.root), c.taskDirectory, 'tools/cloudAlphaHistory', c.stage], rows = [];"],
  ["'tools/cloudTemporalQuality/hostPreflight.ps1'", "'tools/cloudAlphaHistory/hostPreflight.ps1'"],
  ["--cloud-temporal-quality-native=20261116-corrected", "--cloud-temporal-quality-native=20261116-alpha-history"],
];
for (const [before, after] of patches) {
  if (driver.split(before).length !== 2) throw new Error('Native task adapter hunk does not match exactly once: ' + before);
  driver = driver.replace(before, after);
}
const driverPath = c.stage + '/nativeDriver.mjs';
await writeFile(driverPath, driver);
const driverRow = await store(driverPath, Buffer.from(driver));
sources.push(driverRow, { ...driverOrigin, namespace: 'retainedNativeDriver' });

const frozen = { name: 'alpha-three-strategy-frozen-inputs', setup(plugin) {
  plugin.onResolve({ filter: /^cloud-alpha-(baseline|hard)-resolve$/ }, args => ({ path: 'src/render/features/temporalReconstruction/clouds/CloudTemporalResolve.ts', namespace: args.path.includes('baseline') ? 'alphaBaseline' : 'alphaHard' }));
  plugin.onResolve({ filter: /^cloud-quality-frozen-view$/ }, () => ({ path: 'src/render/features/volume/clouds/CloudViewPass.ts', namespace: 'frozenFull' }));
  plugin.onResolve({ filter: /^cloud-frozen-geometry-wgsl$/ }, () => ({ path: 'src/render/features/volume/clouds/shaders/cloudGeometryMath.wgsl', namespace: 'frozenFull' }));
  for (const namespace of ['alphaBaseline', 'alphaHard', 'frozenFull']) {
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
      if (namespace === 'alphaBaseline' && args.path.endsWith('/cloudVarianceClip.wgsl')) {
        const mathematical = original.sourceRows.find(row => row.path === args.path);
        const originalBytes = await readFile(originalRoot + '/sourceStore/' + mathematical.sha256);
        if (sha256(originalBytes) !== mathematical.sha256 || originalBytes.toString().includes('fn cloudAdmitHistory')) throw new Error('Original unrestrained helper provider mismatch');
        inputs.push({ ...await store(args.path, originalBytes, 'originalVarianceMath'), providerOnly: true });
        bytes = Buffer.from(originalBytes.toString('utf8') + '\nfn cloudAdmitHistory(current:vec4f,history:vec4f,n0:vec4f,n1:vec4f,n2:vec4f,n3:vec4f,gamma:f32)->vec4f {return cloudClipByMoments(current,history,n0,n1,n2,n3,gamma);}\n');
      }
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
const result = await build({ entryPoints: { qualityWorker: 'tests/browser/cloudTemporal/alphaHistory/sceneWorker.mjs' }, outdir: c.stage + '/native', bundle: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, alias: aliases, metafile: true, plugins: [frozen], banner: { js: '(' + installNvidiaInitialization.toString() + ')(globalThis);' } });
for (const file of ['tools/cloudAlphaHistory/config.json', 'tools/cloudAlphaHistory/archives.mjs', 'tools/cloudAlphaHistory/offline.mjs', 'tools/cloudAlphaHistory/prepare.mjs', 'tools/cloudAlphaHistory/native.mjs', 'tools/cloudAlphaHistory/hostPreflight.ps1', 'tools/cloudAlphaHistory/analyse.py', 'tools/cloudAlphaHistory/attribute.py', 'tools/cloudAlphaHistory/diagnoseRgb.py', 'tests/browser/cloudNvidiaTemporal/installNvidiaInitialization.mjs', 'tools/cloudTemporalQuality/hostPreflight.ps1', 'tools/cloudNvidiaTemporal/hostPreflight.ps1', c.taskDirectory + '/task.md', c.taskDirectory + '/proposal.md']) sources.push(await store(file, await readFile(file)));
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
const manifest = { createdAt: new Date().toISOString(), directory, status: 'prepared-no-native-launch', inputs, sources, assets, gates: [offlinePointer], metafile: result.metafile, driver: driverRow, driverOrigin, driverPatches: patches, numericCases: 44, visualCases: 4, visualExtent: [512, 288], visualAcceptedPhases: [20, 29, 30, 31], diagnosticSkipped: true, alphaFragmentControls: 10, mathematicalControls: 10, variants: ['Unrestrained frozen math + exact repair', 'Frozen hard rejection + exact repair', 'Candidate independent Alpha moments + exact repair', 'Frozen same-slice full'], reserve: 'Four approximately28MiB binary visual frames + small matrices/profile/bookkeeping within160MiB' };
const text = JSON.stringify(manifest, null, 2) + '\n';
await writeFile(directory + '/manifest.json', text, { flag: 'wx' });
await writeFile(c.taskDirectory + '/latestPreparation.json', JSON.stringify({ path: directory + '/manifest.json', sha256: sha256(text) }, null, 2) + '\n');
console.log(JSON.stringify({ manifest: directory + '/manifest.json', sha256: sha256(text), compilerInputs: inputs.length, newlyArchivedInputs: inputs.filter(row => !row.reused).length, driverSHA: driverRow.sha256 }));
