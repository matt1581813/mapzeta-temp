import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

const c = JSON.parse(await readFile('tools/cloudViewerTemporal/config.json', 'utf8'));
let correctedFrom;
if (c.correctedFromManifest) {
  const bytes = await readFile(c.correctedFromManifest);
  if (sha256(bytes) !== c.correctedFromSHA) throw new Error('Original failed-group manifest changed');
  const original = JSON.parse(bytes);
  const allowed = new Set(c.correctedFixturePaths ?? []), fixtureCorrections = [];
  for (const row of original.inputs) {
    const current = sha256(await readFile(row.path));
    if (current !== row.sha256) {
      if (!allowed.has(row.path)) throw new Error('Correction changed a protected product/fixture input: ' + row.path);
      fixtureCorrections.push({ path: row.path, beforeSHA: row.sha256, afterSHA: current });
    }
  }
  correctedFrom = { path: c.correctedFromManifest, sha256: c.correctedFromSHA, unchangedCompilerInputs: original.inputs.length - fixtureCorrections.length, unchangedProductInputs: original.inputs.filter(row => row.path.startsWith('src/') || row.path.startsWith('packages/')).length, fixtureCorrections };
}
const directory = c.taskDirectory + '/runs/' + new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') + '-preparation';
let archiveConfig = c;
try {
  const previous = JSON.parse(await readFile(c.taskDirectory + '/latestPreparation.json', 'utf8'));
  if (sha256(await readFile(previous.path)) !== previous.sha256) throw new Error('Prior preparation index changed');
  archiveConfig = { ...c, priorBuild: previous.path };
} catch (error) { if (error.code !== 'ENOENT') throw error; }
const store = await archiveWriter(archiveConfig, directory), inputs = [], sources = [];
const capture = { name: 'ordinary-viewer-finite-observer', setup(plugin) {
  plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
    const bytes = await readFile(args.path), extension = path.extname(args.path);
    inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
    const text = bytes.toString();
    return { contents: args.path.replaceAll('\\', '/').endsWith('/src/render/sceneWorker.ts') ? `import ${JSON.stringify(path.resolve('tests/browser/cloudTemporal/viewerTemporal/sceneProbe.mjs'))};\n` + text : text, loader: extension === '.ts' ? 'ts' : extension === '.wgsl' ? 'text' : extension === '.json' ? 'json' : 'js' };
  });
} };
const buildResult = await build({ entryPoints: { mapzeta: 'src/index.ts', 'workers/sceneWorker': 'src/render/sceneWorker.ts', 'workers/resourceWorker': 'src/resource/resourceWorker.ts' }, outdir: c.stage + '/native', bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022', loader: { '.wgsl': 'text' }, plugins: [capture], metafile: true });
for (const file of Object.keys(buildResult.metafile.outputs)) sources.push({ ...await store(file, await readFile(file)), route: '/dist/' + path.relative(c.stage + '/native', file).replaceAll('\\', '/') });
for (const file of ['tools/cloudViewerTemporal/config.json', 'tools/cloudViewerTemporal/offline.mjs', 'tools/cloudViewerTemporal/prepare.mjs', 'tools/cloudViewerTemporal/native.mjs', 'tools/cloudViewerTemporal/hostPreflight.ps1', 'tools/cloudViewerTemporal/qualityGates.json', 'tools/cloudViewerTemporal/analyse.py', 'tools/cloudAlphaHistory/archives.mjs', 'tools/cloudSpatialCurrent/hostPreflight.ps1', 'tools/cloudTemporalQuality/hostPreflight.ps1', 'tools/cloudNvidiaTemporal/hostPreflight.ps1', c.taskDirectory + '/task.md', c.taskDirectory + '/design.md', c.taskDirectory + '/reviewOfficialTypecheck.json', c.taskDirectory + '/formatEquivalence.json', 'tests/browser/cloudTemporal/viewerTemporal/index.html']) sources.push(await store(file, await readFile(file)));
const html = sources.find(row => row.path.endsWith('/index.html'));
html.route = '/';
const old = JSON.parse(await readFile(c.priorExecution, 'utf8'));
const assets = [];
for (const row of old.assets) {
  if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Retained cloud asset changed');
  assets.push(row);
}
const offlinePointer = JSON.parse(await readFile(c.taskDirectory + '/latestOffline.json', 'utf8'));
const offlineBytes = await readFile(offlinePointer.path);
if (sha256(offlineBytes) !== offlinePointer.sha256) throw new Error('Offline report changed');
const offline = JSON.parse(offlineBytes);
if (offline.status !== 'passed') throw new Error('Offline gates did not pass');
for (const row of [...offline.inputs, ...inputs]) if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Prepared source drift: ' + row.path);
const manifest = { directory, createdAt: new Date().toISOString(), status: 'prepared-no-browser-launch', inputs, sources, assets, gates: [offlinePointer], metafile: buildResult.metafile, qualityGates: JSON.parse(await readFile('tools/cloudViewerTemporal/qualityGates.json', 'utf8')), stage: c.stage, baseline: c.baselineRole, deadlineMs: 300000, maximumLaunches: 1, reserveBytes: c.launchReserveBytes, correctedFrom, resources: 'Same ordinary Scene/Resource workers and original Backend submit. Test-only controls/reference/copy outside measurement windows. No formal output replacement.' };
const text = JSON.stringify(manifest, null, 2) + '\n';
await writeFile(directory + '/manifest.json', text, { flag: 'wx' });
await writeFile(c.taskDirectory + '/latestPreparation.json', JSON.stringify({ path: directory + '/manifest.json', sha256: sha256(text) }, null, 2) + '\n');
console.log(JSON.stringify({ manifest: directory + '/manifest.json', sha256: sha256(text), inputs: inputs.length, newlyArchivedInputs: inputs.filter(row => !row.reused).length, sources: sources.length }));
