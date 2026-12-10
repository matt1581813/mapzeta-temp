import { build } from 'esbuild';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
const stage = '.tmp/.build/cloudViewer/cpu',
  directory =
    'artifacts/migration/cloudViewer/cpu/' +
    new Date().toISOString().replaceAll(':', '-').replaceAll('.', '-');
await mkdir(stage, { recursive: true });
await mkdir(directory, { recursive: true });
const entries = [
  'tests/shared/Clouds.test.mjs',
  'tests/render/volume/cloudPass/CloudEnvironment.test.mjs',
  'tests/render/environment/EnvironmentConfiguration.test.ts',
  'tests/shared/HomogeneousVolume.test.ts',
  'tests/shared/HdrConfiguration.test.ts',
  'tests/shared/postProcess/AntiAliasingConfiguration.test.ts',
  'tests/main/AntiAliasingBinding.test.ts',
  'tests/render/postProcess/CesiumHdrSettings.test.ts',
  'tests/render/postProcess/AtmosphereHdrComposition.test.ts',
  'tests/render/volume/clouds/CloudParameters.test.mjs',
  'tests/render/volume/clouds/CloudGlobalMap.test.mjs',
  'tests/render/volume/clouds/CloudCyclone.test.mjs',
  'tests/render/volume/clouds/CloudRegionalSea.test.mjs',
  'tests/render/volume/cloudPass/CloudShadowCoordinates.test.mjs',
  'tests/render/volume/cloudScene/CloudFrameCoordinates.test.mjs',
  'tests/render/volume/cloudRadiance/CloudRadianceParameters.test.mjs',
];
const dependencies = 'D:/three-geospatial/three-geospatial/node_modules',
  result = await build({
    entryPoints: entries,
    outdir: stage,
    outbase: 'tests',
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    loader: { '.wgsl': 'text' },
    alias: {
      'three/tsl': path.join(dependencies, 'three/build/three.tsl.js'),
      'three/webgpu': path.join(dependencies, 'three/build/three.webgpu.js'),
      three: path.join(dependencies, 'three'),
      'tiny-invariant': path.join(dependencies, 'tiny-invariant/dist/tiny-invariant.esm.js'),
      '@takram/three-geospatial': path.resolve('tests/browser/cloudWgslFoundation/referenceCore.mjs'),
      '@petamoriken/float16': path.join(dependencies, '@petamoriken/float16/src/index.mjs'),
    },
    metafile: true,
  });
await writeFile(directory + '/metafile.json', JSON.stringify(result.metafile, null, 2));
const outputs = Object.keys(result.metafile.outputs).filter((file) => file.endsWith('.js'));
const test = spawnSync(
  process.execPath,
  ['--max-old-space-size=2048', '--test', '--test-concurrency=1', ...outputs],
  { encoding: 'utf8', windowsHide: true }
);
await writeFile(directory + '/results.log', test.stdout + test.stderr);
console.log(test.stdout);
console.log(test.stderr);
console.log(directory);
if (test.status !== 0) throw new Error('D affected CPU checks failed.');
