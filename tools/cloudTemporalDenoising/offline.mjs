import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { archiveWriter, sha256 } from '../cloudAlphaHistory/archives.mjs';

/** Compile and execute only this task's actual CPU entries, retaining red and green logs by content. */
async function main() {
  const config = JSON.parse(
    await readFile(process.argv[2] ?? 'tools/cloudTemporalDenoising/config.json', 'utf8')
  );
  const directory =
    config.taskDirectory +
    '/runs/' +
    new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-') +
    '-offline';
  const store = await archiveWriter(config, directory);
  const report = { directory, inputs: [], outputs: [], commands: [], nativeStarted: false };
  const capture = {
    name: 'cloud-shadow-source-identity',
    setup(plugin) {
      plugin.onLoad({ filter: /\.(ts|js|mjs|wgsl|json)$/, namespace: 'file' }, async (args) => {
        const bytes = await readFile(args.path);
        report.inputs.push(await store(path.relative(process.cwd(), args.path), bytes));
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
  let failure;
  try {
    const compiled = await build({
      entryPoints: config.cpuEntries,
      outdir: config.stage + '/cpu',
      outbase: 'tests',
      bundle: true,
      format: 'esm',
      platform: 'node',
      target: 'node24',
      loader: { '.wgsl': 'text' },
      alias: config.aliases,
      plugins: [capture],
      metafile: true,
    });
    report.metafile = compiled.metafile;
    for (const [file, output] of Object.entries(compiled.metafile.outputs)) {
      report.outputs.push({ ...(await store(file, await readFile(file))), entryPoint: output.entryPoint });
      const started = Date.now();
      const row = await new Promise((resolve) => {
        const child = spawn(
          process.execPath,
          ['--max-old-space-size=1024', '--test', '--test-concurrency=1', file],
          { windowsHide: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] }
        );
        let stdout = '';
        let stderr = '';
        let error;
        child.stdout.on('data', (chunk) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk) => {
          stderr += chunk;
        });
        child.on('error', (reason) => {
          error = reason.message;
        });
        child.on('close', (exitCode, signal) =>
          resolve({ file, exitCode, signal, stdout, stderr, error, elapsedMs: Date.now() - started })
        );
      });
      report.commands.push(row);
      await writeFile(directory + '/' + path.basename(file) + '.log', row.stdout + row.stderr, {
        flag: 'wx',
      });
      console.log(path.basename(file) + ': ' + row.exitCode);
      if (row.exitCode !== 0) throw new Error('CPU assertions failed: ' + file);
    }
    report.status = 'passed';
  } catch (error) {
    failure = error;
    report.status = 'failed';
    report.error = error.stack;
  }
  const record = directory + '/results.json';
  await writeFile(record, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  await writeFile(
    config.taskDirectory + '/latestOffline.json',
    JSON.stringify({ path: record, sha256: sha256(await readFile(record)) }, null, 2) + '\n'
  );
  console.log(JSON.stringify({ directory, status: report.status }));
  if (failure) process.exitCode = 1;
}

await main();
