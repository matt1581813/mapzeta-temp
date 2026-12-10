import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Freeze a matched before/current pair without copying a source tree or writing native staging bundles. */
async function main() {
  const configFile = process.argv[2] ?? 'tools/cloudTemporalDenoising/config.json';
  const config = JSON.parse(await readFile(configFile, 'utf8'));
  const qualityGatesFile = config.qualityGatesFile ?? 'tools/cloudTemporalDenoising/qualityGates.json';
  const baseline = JSON.parse(
    await readFile(config.taskDirectory + '/' + (config.baselineFile ?? 'baseline.json'), 'utf8')
  );
  const prior = JSON.parse(await readFile(config.priorExecution, 'utf8'));
  const directory =
    config.taskDirectory +
    '/runs/' +
    new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') +
    '-preparation';
  let archiveConfig = config;
  let previousPreparation;
  let previousRecord;
  try {
    const previous = JSON.parse(await readFile(config.taskDirectory + '/latestPreparation.json', 'utf8'));
    if (sha256(await readFile(previous.path)) !== previous.sha256)
      throw new Error('Prior preparation changed');
    archiveConfig = { ...config, priorBuild: previous.path };
    previousPreparation = previous;
    previousRecord = JSON.parse(await readFile(previous.path, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const store = await archiveWriter(archiveConfig, directory);
  const before = new Map(
    baseline.files.filter((row) => row.path.startsWith('src/')).map((row) => [row.path, row])
  );
  const inputs = [];
  const sources = [];
  const metafiles = {};
  const htmlPath = 'tests/browser/cloudTemporal/viewerTemporal/index.html';
  const htmlBytes = await readFile(htmlPath);
  sources.push({ ...(await store(htmlPath, htmlBytes)), current: true });
  for (const variant of ['baseline', 'candidate']) {
    const capture = {
      name: 'matched-denoising-inputs-' + variant,
      setup(plugin) {
        plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async (args) => {
          const originalPath = path.relative(process.cwd(), args.path).replaceAll('\\', '/');
          const old = variant === 'baseline' ? before.get(originalPath) : undefined;
          const actualPath = old?.before ?? originalPath;
          const bytes = await readFile(actualPath);
          if (old && sha256(bytes) !== old.sha256) throw new Error('Before source changed');
          inputs.push({ ...(await store(actualPath, bytes)), originalPath, variant });
          const extension = path.extname(args.path);
          const contents =
            originalPath === 'src/render/sceneWorker.ts'
              ? `import ${JSON.stringify(path.resolve('tests/browser/cloudTemporal/denoising/sceneProbe.mjs'))};\n` +
                bytes.toString()
              : bytes.toString();
          return {
            contents,
            loader:
              extension === '.ts'
                ? 'ts'
                : extension === '.wgsl'
                  ? 'text'
                  : extension === '.json'
                    ? 'json'
                    : 'js',
          };
        });
      },
    };
    const outdir = config.stage + '/native/' + variant;
    const compiled = await build({
      entryPoints: {
        mapzeta: 'src/index.ts',
        'workers/sceneWorker': 'src/render/sceneWorker.ts',
        'workers/resourceWorker': 'src/resource/resourceWorker.ts',
      },
      outdir,
      write: false,
      bundle: true,
      splitting: true,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      define: {
        __CLOUD_DENOISING_CANDIDATE__: String(variant === 'candidate'),
        __CLOUD_SAMPLING_DECORRELATION__: String(config.samplingDecorrelation === true),
      },
      loader: { '.wgsl': 'text' },
      plugins: [capture],
      metafile: true,
    });
    metafiles[variant] = compiled.metafile;
    for (const output of compiled.outputFiles) {
      sources.push({
        ...(await store(path.relative(process.cwd(), output.path), output.contents)),
        variant,
        route: '/' + variant + '/dist/' + path.relative(outdir, output.path).replaceAll('\\', '/'),
      });
    }
    const connect = `const shadowChannel=new MessageChannel(),shadowPending=new Map();let shadowId=0;
shadowChannel.port1.onmessage=event=>{const item=shadowPending.get(event.data.id);shadowPending.delete(event.data.id);event.data.error?item.reject(new Error(event.data.error)):item.resolve(event.data.result);};
shadowChannel.port1.start();viewer._bridge._worker.postMessage({type:'connectCloudShadowStability',port:shadowChannel.port2},[shadowChannel.port2]);
window.shadowProbe=(action,options={})=>new Promise((resolve,reject)=>{const id=++shadowId;shadowPending.set(id,{resolve,reject});shadowChannel.port1.postMessage({id,action,...options});});
const denoisingChannel=new MessageChannel(),denoisingPending=new Map();let denoisingId=0;
denoisingChannel.port1.onmessage=event=>{const item=denoisingPending.get(event.data.id);denoisingPending.delete(event.data.id);event.data.error?item.reject(new Error(event.data.error)):item.resolve(event.data.result);};
denoisingChannel.port1.start();viewer._bridge._worker.postMessage({type:'connectCloudTemporalDenoising',port:denoisingChannel.port2},[denoisingChannel.port2]);
window.denoisingProbe=(action,options={})=>new Promise((resolve,reject)=>{const id=++denoisingId;denoisingPending.set(id,{resolve,reject});denoisingChannel.port1.postMessage({id,action,...options});});
window.binaryDenoising=async options=>{const result=await window.denoisingProbe('sequence',options);const base64=await new Promise((resolve,reject)=>{const reader=new FileReader();reader.onload=()=>resolve(reader.result.split(',')[1]);reader.onerror=()=>reject(reader.error);reader.readAsDataURL(new Blob([result.data]));});return {metadata:result.metadata,base64};};
return probe('state');`;
    const html = htmlBytes
      .toString()
      .replace("'/dist/mapzeta.js'", "'/" + variant + "/dist/mapzeta.js'")
      .replace("return probe('state');", connect);
    sources.push({
      ...(await store(variant + '/index.html', Buffer.from(html))),
      variant,
      route: '/' + variant + '/',
    });
  }
  for (const file of [
    configFile,
    'tools/cloudTemporalDenoising/prepare.mjs',
    'tools/cloudTemporalDenoising/native.mjs',
    'tools/cloudTemporalDenoising/analyse.py',
    'tools/cloudShadowStability/createSnapshotServer.mjs',
    'tools/cloudTemporalDenoising/httpSmoke.mjs',
    'tools/cloudAlphaHistory/archives.mjs',
    qualityGatesFile,
    'tools/cloudViewerTemporal/hostPreflight.ps1',
    'tools/cloudSpatialCurrent/hostPreflight.ps1',
    'tools/cloudTemporalQuality/hostPreflight.ps1',
    'tools/cloudNvidiaTemporal/hostPreflight.ps1',
    config.taskDirectory + '/task.md',
    config.taskDirectory + '/design.md',
    config.taskDirectory + '/' + (config.baselineFile ?? 'baseline.json'),
    config.taskDirectory + '/officialTypecheck.json',
    ...(config.extraSourceFiles ?? []),
  ]) {
    sources.push({ ...(await store(file, await readFile(file))), current: true });
  }
  const gates = [];
  for (const pointerName of ['latestOffline.json', 'latestBuild.json']) {
    const pointer = JSON.parse(await readFile(config.taskDirectory + '/' + pointerName, 'utf8'));
    if (sha256(await readFile(pointer.path)) !== pointer.sha256) throw new Error('Gate report changed');
    if (JSON.parse(await readFile(pointer.path, 'utf8')).status !== 'passed')
      throw new Error('Offline gate failed');
    gates.push(pointer);
  }
  for (const row of inputs)
    if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Prepared input drift: ' + row.path);
  const variants = ['baseline', 'candidate'].map(
    (variant) =>
      new Map(inputs.filter((row) => row.variant === variant).map((row) => [row.originalPath, row.sha256]))
  );
  const names = new Set([...variants[0].keys(), ...variants[1].keys()]);
  const differences = [...names].filter((file) => variants[0].get(file) !== variants[1].get(file));
  const added = 'src/render/features/denoising/shaders/temporalStatistics.wgsl';
  const candidateControls = new Set([
    'tests/browser/cloudTemporal/denoising/DenoisingControls.mjs',
    'tests/browser/cloudTemporal/noise/NoiseSamplingControls.mjs',
    'tests/browser/cloudTemporal/temporal/TemporalSurface.mjs',
    'tests/browser/cloudTemporal/FixtureSurface.mjs',
  ]);
  const unexpected = differences.filter(
    (file) => !before.has(file) && file !== added && !(candidateControls.has(file) && !variants[0].has(file))
  );
  if (unexpected.length) {
    await writeFile(
      directory + '/failed.json',
      JSON.stringify({ status: 'failed', unexpected, differences, inputs }, null, 2) + '\n',
      { flag: 'wx' }
    );
    throw new Error('Matched pair differs outside the approved denoising inputs: ' + unexpected.join(', '));
  }
  // Test code can import the new helper in both variants, so it may be common input even when only candidate product uses it.
  const changedProducts = differences.filter((file) => file.startsWith('src/'));
  if (changedProducts.length < (config.minimumChangedProducts ?? 8))
    throw new Error('Expected frozen denoising changes are absent');
  const reuseMetafiles = previousRecord && isDeepStrictEqual(previousRecord.metafiles, metafiles);
  if (reuseMetafiles) gates.push(previousPreparation);
  const record = {
    directory,
    createdAt: new Date().toISOString(),
    status: 'prepared-no-browser-launch',
    inputs,
    sources,
    assets: [
      ...prior.assets.filter((row) => row.route !== '/denoising-occluder.gltf'),
      {
        path: 'tests/browser/gltfAsset/fixtures/Box.gltf',
        route: '/denoising-occluder.gltf',
        sha256: sha256(await readFile('tests/browser/gltfAsset/fixtures/Box.gltf')),
      },
    ],
    gates,
    metafiles: reuseMetafiles ? undefined : metafiles,
    metafileReference: reuseMetafiles ? { ...previousPreparation, member: 'metafiles' } : undefined,
    differences,
    baselineDescription: config.baselineDescription,
    qualityGates: JSON.parse(await readFile(qualityGatesFile, 'utf8')),
    deadlineMs: config.deadlineMs,
    maximumLaunches: 1,
    reserveBytes: config.launchReserveBytes,
    profile: config.profile,
    formalPublished: false,
  };
  const file = directory + '/manifest.json';
  const bytes = JSON.stringify(record, null, 2) + '\n';
  await writeFile(file, bytes, { flag: 'wx' });
  await writeFile(
    config.taskDirectory + '/latestPreparation.json',
    JSON.stringify({ path: file, sha256: sha256(bytes) }, null, 2) + '\n'
  );
  console.log(
    JSON.stringify({
      file,
      sha256: sha256(bytes),
      inputs: inputs.length,
      differences,
      archivedNativeOutputBytes: sources
        .filter((row) => row.route && !row.reused)
        .reduce((sum, row) => sum + row.bytes, 0),
    })
  );
}

await main();
