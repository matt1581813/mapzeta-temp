import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const runtimePath = process.env.CLOUD_FORK_RUNTIME_CONFIG;
if (!runtimePath) throw new Error('CLOUD_FORK_RUNTIME_CONFIG must identify the executed configuration.');
const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'));
const stageRoot = path.join(projectRoot, '.tmp/.build/cloudForkReference');

export default {
  root: path.join(projectRoot, 'artifacts/migration/cloudForkReference/reference'),
  cacheDir: path.join(stageRoot, 'viteCache'),
  resolve: {
    alias: [
      { find: '@takram/three-geospatial/webgpu', replacement: path.join(stageRoot, 'coreWebgpu.mjs') },
      { find: '@takram/three-geospatial', replacement: path.join(stageRoot, 'core.mjs') },
      { find: '@takram/three-atmosphere/webgpu', replacement: path.join(stageRoot, 'atmosphereWebgpu.mjs') },
      { find: '@takram/three-atmosphere', replacement: path.join(stageRoot, 'atmosphere.mjs') },
      { find: /^three$/, replacement: path.join(runtime.dependencyRoot, 'three/build/three.module.js') },
      { find: 'three/tsl', replacement: path.join(runtime.dependencyRoot, 'three/build/three.tsl.js') },
      { find: 'three/webgpu', replacement: path.join(runtime.dependencyRoot, 'three/build/three.webgpu.js') },
      { find: /^three\//, replacement: `${runtime.dependencyRoot.replaceAll('\\', '/')}/three/` },
      { find: 'tiny-invariant', replacement: path.join(runtime.dependencyRoot, 'tiny-invariant/dist/tiny-invariant.esm.js') },
      { find: '@petamoriken/float16', replacement: path.join(runtime.dependencyRoot, '@petamoriken/float16/src/index.mjs') },
      { find: 'astronomy-engine', replacement: path.join(runtime.dependencyRoot, 'astronomy-engine/esm/astronomy.js') }
    ]
  },
  test: {
    name: 'cloudForkReference',
    watch: false,
    globals: true,
    environment: 'jsdom',
    include: runtime.tests,
    pool: 'forks',
    maxWorkers: 1,
    execArgv: ['--max-old-space-size=2048'],
    fileParallelism: false
  }
};
