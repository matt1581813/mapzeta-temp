import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Freeze a matched before/current pair without copying a source tree or writing native staging bundles. */
async function main() {
  const config = JSON.parse(await readFile('tools/cloudShadowStability/config.json', 'utf8'));
  const baseline = JSON.parse(await readFile(config.taskDirectory + '/baseline.json', 'utf8'));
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
  const originalHtml = prior.sources.find((row) => row.path.endsWith('/viewerTemporal/index.html'));
  if (sha256(await readFile(originalHtml.archive)) !== originalHtml.sha256)
    throw new Error('Retained successful HTML changed');
  for (const variant of ['baseline', 'candidate']) {
    const capture = {
      name: 'matched-shadow-inputs-' + variant,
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
              ? `import ${JSON.stringify(path.resolve('tests/browser/cloudTemporal/shadowStability/sceneProbe.mjs'))};\n` +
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
return probe('state');`;
    const html = (await readFile(originalHtml.archive, 'utf8'))
      .replace("'/dist/mapzeta.js'", "'/" + variant + "/dist/mapzeta.js'")
      .replace("return probe('state');", connect);
    sources.push({
      ...(await store(variant + '/index.html', Buffer.from(html))),
      variant,
      route: '/' + variant + '/',
    });
  }
  for (const file of [
    'tools/cloudShadowStability/config.json',
    'tools/cloudShadowStability/prepare.mjs',
    'tools/cloudShadowStability/native.mjs',
    'tools/cloudShadowStability/analyse.py',
    'tools/cloudShadowStability/createSnapshotServer.mjs',
    'tools/cloudShadowStability/httpSmoke.mjs',
    'tools/cloudAlphaHistory/archives.mjs',
    'tools/cloudShadowStability/qualityGates.json',
    'tools/cloudViewerTemporal/hostPreflight.ps1',
    'tools/cloudSpatialCurrent/hostPreflight.ps1',
    'tools/cloudTemporalQuality/hostPreflight.ps1',
    'tools/cloudNvidiaTemporal/hostPreflight.ps1',
    config.taskDirectory + '/task.md',
    config.taskDirectory + '/design.md',
    config.taskDirectory + '/officialTypecheck.json',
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
  const differences = [...variants[0]]
    .filter(([file, hash]) => variants[1].get(file) !== hash)
    .map(([file]) => file);
  if (differences.length !== 3 || differences.some((file) => !before.has(file)))
    throw new Error('Matched pair differs beyond the three approved product files');
  const reuseMetafiles = previousRecord && isDeepStrictEqual(previousRecord.metafiles, metafiles);
  if (reuseMetafiles) gates.push(previousPreparation);
  const record = {
    directory,
    createdAt: new Date().toISOString(),
    status: 'prepared-no-browser-launch',
    inputs,
    sources,
    assets: prior.assets,
    gates,
    metafiles: reuseMetafiles ? undefined : metafiles,
    metafileReference: reuseMetafiles ? { ...previousPreparation, member: 'metafiles' } : undefined,
    differences,
    qualityGates: JSON.parse(await readFile('tools/cloudShadowStability/qualityGates.json', 'utf8')),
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
