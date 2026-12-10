import { build } from 'esbuild';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Build isolated ordinary entries without writing formal dist, reusing the retained source archive. */
async function main() {
  const config = JSON.parse(
    await readFile(process.argv[2] ?? 'tools/cloudTemporalDenoising/config.json', 'utf8')
  );
  const directory =
    config.taskDirectory +
    '/runs/' +
    new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') +
    '-build';
  const store = await archiveWriter(config, directory);
  const inputs = [];
  const capture = {
    name: 'denoising-ordinary-inputs',
    setup(plugin) {
      plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async (args) => {
        const bytes = await readFile(args.path);
        inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
        const extension = path.extname(args.path);
        return {
          contents: bytes.toString(),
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
  const compiled = await build({
    entryPoints: {
      mapzeta: 'src/index.ts',
      'workers/sceneWorker': 'src/render/sceneWorker.ts',
      'workers/resourceWorker': 'src/resource/resourceWorker.ts',
    },
    outdir: config.stage + '/ordinary',
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    loader: { '.wgsl': 'text' },
    plugins: [capture],
    metafile: true,
  });
  const outputs = [];
  const graphs = [];
  for (const [file, output] of Object.entries(compiled.metafile.outputs)) {
    outputs.push({ ...(await store(file, await readFile(file))), entryPoint: output.entryPoint });
    if (!output.entryPoint) continue;
    const pending = [file];
    const seen = new Set();
    const sourceInputs = new Set();
    while (pending.length) {
      const current = pending.pop();
      if (seen.has(current)) continue;
      seen.add(current);
      for (const input of Object.keys(compiled.metafile.outputs[current].inputs)) sourceInputs.add(input);
      for (const imported of compiled.metafile.outputs[current].imports)
        if (!imported.external) pending.push(imported.path);
    }
    for (const input of sourceInputs) {
      if (input.startsWith('tests/') || input.startsWith('artifacts/'))
        throw new Error('Fixture entered ordinary graph: ' + input);
      if (
        output.entryPoint === 'src/index.ts' &&
        (input.startsWith('src/render/') || input.startsWith('src/resource/'))
      )
        throw new Error('Execution owner entered main graph');
      if (
        output.entryPoint !== 'src/index.ts' &&
        (input.startsWith('src/main/') || input.startsWith('widgets/'))
      )
        throw new Error('Main owner entered Worker graph');
    }
    graphs.push({ entry: output.entryPoint, inputs: [...sourceInputs].sort() });
  }
  for (const row of inputs)
    if (sha256(await readFile(row.path)) !== row.sha256) throw new Error('Input drift: ' + row.path);
  const baseline = JSON.parse(await readFile(config.taskDirectory + '/baseline.json', 'utf8'));
  const formal = JSON.parse(await readFile(baseline.formalIdentity, 'utf8'));
  for (const row of [...formal.formal, formal.formalMetadata, ...baseline.protectedShadowAndClip]) {
    if (sha256(await readFile(row.path)) !== row.sha256)
      throw new Error('Protected output/shader changed: ' + row.path);
  }
  const report = {
    createdAt: new Date().toISOString(),
    status: 'passed',
    inputs,
    outputs,
    graphs,
    metafile: compiled.metafile,
    formalPublished: false,
    nativeStarted: false,
  };
  const file = directory + '/results.json';
  await writeFile(file, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  await writeFile(
    config.taskDirectory + '/latestBuild.json',
    JSON.stringify({ path: file, sha256: sha256(await readFile(file)) }, null, 2) + '\n'
  );
  console.log(
    JSON.stringify({
      directory,
      status: report.status,
      inputs: inputs.length,
      graphs: graphs.map((row) => ({ entry: row.entry, inputs: row.inputs.length })),
      formalProtected: formal.formal.length,
    })
  );
}

await main();
