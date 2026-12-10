import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Rebuild ordinary entries from frozen inputs and an explicit candidate source set. */
async function main() {
  const config = JSON.parse(await readFile(process.argv[2] ?? 'tools/cloudReview/uvReviewConfig.json', 'utf8'));
  const baseline = JSON.parse(await readFile(config.baselineReport, 'utf8'));
  const sources = new Map(baseline.inputs.map(row => [row.path, row]));
  const changedSources = config.changedSources ?? [config.changedSource];
  const replacements = new Map();
  await mkdir(config.evidence, { recursive: true });
  for (const file of changedSources) {
    const current = await readFile(config.sourceFiles?.[file] ?? file);
    replacements.set(file, current);
    const stem = file.replaceAll('/', '__');
    await writeFile(config.evidence + '/' + stem + '.before', await readFile(sources.get(file).archive), { flag: 'wx' });
    await writeFile(config.evidence + '/' + stem + '.candidate', current, { flag: 'wx' });
  }
  const inputs = [];
  const result = await build({
    entryPoints: { mapzeta: 'src/index.ts', 'workers/sceneWorker': 'src/render/sceneWorker.ts', 'workers/resourceWorker': 'src/resource/resourceWorker.ts' },
    outdir: config.output, bundle: true, splitting: true, format: 'esm', platform: 'browser', target: 'es2022',
    loader: { '.wgsl': 'text' }, metafile: true,
    plugins: [{ name: 'frozen-cloud-candidate', setup(plugin) {
      plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async args => {
        const file = path.relative(process.cwd(), args.path).replaceAll('\\', '/');
        const row = sources.get(file);
        if (!row) throw new Error('Input outside frozen baseline: ' + file);
        const bytes = replacements.get(file) ?? await readFile(row.archive);
        if (!replacements.has(file) && sha256(bytes) !== row.sha256) throw new Error('Changed archive: ' + file);
        inputs.push({ path: file, sha256: sha256(bytes), baselineSHA: row.sha256 });
        const extension = path.extname(file);
        return { contents: bytes.toString(), loader: extension === '.wgsl' ? 'text' : extension === '.ts' ? 'ts' : extension === '.json' ? 'json' : 'js' };
      });
    } }],
  });
  const outputs = [];
  for (const file of Object.keys(result.metafile.outputs)) outputs.push({ path: file, sha256: sha256(await readFile(file)) });
  const changed = inputs.filter(row => row.sha256 !== row.baselineSHA);
  if (changed.length !== changedSources.length || changed.some(row => !replacements.has(row.path))) throw new Error('Unexpected candidate scope');
  await writeFile(config.evidence + '/candidateBuild.json', JSON.stringify({ config, inputs, outputs, changed, formalPublished: false }, null, 2));
  console.log(JSON.stringify({ inputs: inputs.length, outputs: outputs.length, changed }));
}

await main();
