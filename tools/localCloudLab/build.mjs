import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { projectRoot, runNode } from '../projectTools.mjs';

const outdir = resolve(projectRoot, '.tmp/.build/localCloudLab');

async function main() {
  await runNode(['tools/shaders/checkWgsl.mjs', 'tools/shaders/wgslConfig.json']);
  await mkdir(outdir, { recursive: true });
  await build({
    absWorkingDir: projectRoot,
    entryPoints: {
      main: 'tools/localCloudLab/main.ts',
      sceneWorker: 'tools/localCloudLab/sceneWorker.ts',
    },
    outdir,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    loader: { '.wgsl': 'text' },
    sourcemap: true,
    logLevel: 'warning',
  });
  console.log('Built clean-slate localCloudLab ->', outdir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
