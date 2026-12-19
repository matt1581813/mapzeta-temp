import { mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { projectRoot, runNode } from '../projectTools.mjs';

const outdir = resolve(projectRoot, '.tmp/.build/unifiedCloudLab');

async function main() {
  // Always run pinned W3C WGSL reserved-word check before bundling or starting a browser.
  await runNode(['tools/shaders/checkWgsl.mjs', 'tools/shaders/wgslConfig.json']);
  await mkdir(outdir, { recursive: true });
  await build({
    absWorkingDir: projectRoot,
    entryPoints: {
      main: 'tools/unifiedCloudLab/main.ts',
      auditMain: 'tools/unifiedCloudLab/auditMain.ts',
      sceneWorker: 'tools/unifiedCloudLab/sceneWorker.ts',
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
  console.log('Built isolated unifiedCloudLab ->', outdir);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
