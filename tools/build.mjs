import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { projectRoot, readProjectConfig, runNode } from './projectTools.mjs';
import { ensureRigidBodyWasm } from './buildWasm.mjs';

/**
 * Build the public module and both real Worker entry graphs, then verify their boundaries.
 * 修改信息：Codex，2026-10-28 — 随已迁入 XML 请求解析依赖保留 xmldom 原始许可证。
 * @param {string} configPath Path to build inputs and output locations.
 * @returns {Promise<void>} Completion with declarations and a source/output manifest.
 * @throws {Error} Build, declaration or dependency-boundary failure.
 */
export async function main(configPath) {
  const config = await readProjectConfig(configPath);
  await runNode(['tools/shaders/checkWgsl.mjs', 'tools/shaders/wgslConfig.json']);
  await runNode(['packages/cesiumCore/tools/build.mjs', 'buildConfig.json']);
  const result = await build({
    absWorkingDir: projectRoot,
    entryPoints: config.build.entryPoints,
    outdir: config.build.outputDirectory,
    bundle: true,
    splitting: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    loader: { '.wgsl': 'text' },
    chunkNames: 'chunks/[name]-[hash]',
    sourcemap: true,
    metafile: true,
    legalComments: 'eof',
    logLevel: 'warning',
  });
  const graphs = [];
  for (const [output, description] of Object.entries(result.metafile.outputs)) {
    if (description.entryPoint === undefined) {
      continue;
    }
    const inputs = _collectInputs(result.metafile, output);
    for (const input of inputs) {
      if (input.includes('node_modules/@cesium/engine/') || input.includes('node_modules/@cesium/widgets/')) {
        throw new Error(`Unexpected runtime dependency: ${input}`);
      }
      if (
        description.entryPoint === 'src/index.ts' &&
        (input.startsWith('src/render/') || input.startsWith('src/resource/'))
      ) {
        throw new Error(`Main bundle imports a Worker implementation: ${input}`);
      }
      if (
        description.entryPoint !== 'src/index.ts' &&
        (input.startsWith('src/main/') || input.startsWith('widgets/'))
      ) {
        throw new Error(`Worker imports the main-thread implementation: ${input}`);
      }
    }
    graphs.push({ entry: description.entryPoint, output, inputs });
  }
  // Type-check projects default to noEmit;the actual distribution step owns its explicit declarations directory.
  await runNode([
    'node_modules/typescript/bin/tsc',
    '--project',
    'tsconfig.main.json',
    '--noEmit',
    'false',
    '--declaration',
    '--emitDeclarationOnly',
    '--outDir',
    `${config.build.outputDirectory}/types`,
  ]);
  // The user's widgets/ tree and src/ share one compilation root;generate the public declaration entry instead of hand-editing compiler output.
  await writeFile(
    resolve(projectRoot, config.build.outputDirectory, 'types/index.d.ts'),
    '// Generated public declaration entry.\nexport * from "./src/index.js";\n'
  );
  const licenseDirectory = resolve(projectRoot, config.build.outputDirectory, 'licenses');
  await mkdir(licenseDirectory, { recursive: true });
  await copyFile(resolve(projectRoot, 'docs/licenses/maplibre.txt'), resolve(licenseDirectory, 'maplibre.txt'));
  await copyFile(
    resolve(projectRoot, 'node_modules/@cesium/core/LICENSE.md'),
    resolve(licenseDirectory, 'cesium-core.txt')
  );
  await copyFile(
    resolve(projectRoot, 'node_modules/urijs/LICENSE.txt'),
    resolve(licenseDirectory, 'urijs.txt')
  );
  await copyFile(
    resolve(projectRoot, 'node_modules/earcut/LICENSE'),
    resolve(licenseDirectory, 'earcut.txt')
  );
  await copyFile(
    resolve(projectRoot, 'docs/licenses/legacyCesiumFork.txt'),
    resolve(licenseDirectory, 'legacy-cesium-fork.txt')
  );
  await copyFile(
    resolve(projectRoot, 'node_modules/@xmldom/xmldom/LICENSE'),
    resolve(licenseDirectory, 'xmldom.txt')
  );
  await copyFile(
    resolve(projectRoot, 'src/resource/codecs/meshopt/LICENSE.md'),
    resolve(licenseDirectory, 'meshoptimizer.txt')
  );
  const twister = await readFile(
    resolve(projectRoot, 'node_modules/mersenne-twister/src/mersenne-twister.js'),
    'utf8'
  );
  const implementationStart = twister.indexOf('var MersenneTwister =');
  if (implementationStart < 0) {
    throw new Error('Cannot locate the pinned mersenne-twister source notice');
  }
  await writeFile(
    resolve(licenseDirectory, 'mersenne-twister.txt'),
    `mersenne-twister 1.1.0 (npm package declares MIT). Original source notices:\n\n${twister.slice(0, implementationStart)}`
  );
  await copyFile(
    resolve(projectRoot, 'THIRD_PARTY_NOTICES.md'),
    resolve(projectRoot, config.build.outputDirectory, 'THIRD_PARTY_NOTICES.md')
  );
  const sources = [];
  for (const path of Object.keys(result.metafile.inputs)) {
    if (
      !path.startsWith('src/') &&
      !path.startsWith('widgets/') &&
      !path.startsWith('packages/cesiumCore/')
    ) {
      continue;
    }
    sources.push({ path });
  }
  const outputs = [];
  for (const path of Object.keys(result.metafile.outputs)) {
    const bytes = await readFile(resolve(projectRoot, path));
    outputs.push({ path, bytes: bytes.length });
  }
  // XYS is independent mathematical data; deploy the frozen package assets with the three real application entries.
  const xysDirectory = `${config.build.outputDirectory}/assets/IAU2006_XYS`;
  await mkdir(resolve(projectRoot, xysDirectory), { recursive: true });
  for (let chunk = 0; chunk < 28; chunk++) {
    const file = `IAU2006_XYS_${chunk}.json`;
    const path = `${xysDirectory}/${file}`;
    await copyFile(
      resolve(projectRoot, 'packages/cesiumCore/Assets/IAU2006_XYS', file),
      resolve(projectRoot, path)
    );
    const bytes = await readFile(resolve(projectRoot, path));
    outputs.push({ path, bytes: bytes.length });
  }
  const metadataPath = resolve(projectRoot, config.build.metadataPath);
  outputs.push(...(await copyCloudAssets(config.build.outputDirectory)));
  outputs.push(await ensureRigidBodyWasm(config.build.outputDirectory));
  await mkdir(dirname(metadataPath), { recursive: true });
  await writeFile(
    metadataPath,
    `${JSON.stringify({ builtAt: new Date().toISOString(), graphs, sources, outputs, metafile: result.metafile }, null, 2)}\n`
  );
  process.stdout.write(
    `Built ${graphs.length} isolated entry graphs; verified ${sources.length} source inputs.\n`
  );
}

/** @private Traverse esbuild's output graph, including shared chunks, to audit actual retained inputs. */
function _collectInputs(metadata, rootOutput) {
  const visited = new Set();
  const inputs = new Set();
  const pending = [rootOutput];
  while (pending.length > 0) {
    const path = pending.pop();
    if (visited.has(path)) {
      continue;
    }
    visited.add(path);
    const output = metadata.outputs[path];
    for (const input of Object.keys(output.inputs)) {
      inputs.add(input);
    }
    for (const dependency of output.imports) {
      if (!dependency.external) {
        pending.push(dependency.path);
      }
    }
  }
  return [...inputs].sort();
}

/** Copy the frozen production numerical assets for the actual three-entry build.
 * @param {string} outputDirectory Explicit build output, including isolated review builds.
 * @returns {Promise<Array<{path:string,bytes:number}>>} Actual copied bytes for the build manifest.
 * @throws {Error} Source identity or filesystem errors; no fallback test asset is loaded.
 */
export async function copyCloudAssets(outputDirectory) {
  const source = resolve(projectRoot, 'src/render/features/volume/clouds/assets');
  const destination = resolve(projectRoot, outputDirectory, 'assets/clouds');
  const manifest = JSON.parse(await readFile(resolve(source, 'sources.json'), 'utf8'));
  const files = manifest.assets.map(({ path, bytes }) => ({
    file: path.startsWith('weather/') ? path : path.split('/').at(-1),
    bytes,
  }));
  for (const file of ['sources.json', 'LICENSE.clouds.txt', 'LICENSE.repository.txt']) {
    files.push({ file });
  }
  const outputs = [];
  await mkdir(resolve(destination, 'weather'), { recursive: true });
  for (const { file, bytes } of files) {
    const path = resolve(source, file);
    const size = (await stat(path)).size;
    if (bytes !== undefined && bytes !== size) {
      throw new Error('Cloud production asset size changed: ' + file);
    }
    await copyFile(path, resolve(destination, file));
    outputs.push({ path: `${outputDirectory}/assets/clouds/${file}`, bytes: size });
  }
  return outputs;
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    await main(process.argv[2] ?? 'tools/projectConfig.json');
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
