import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/**
 * Extract real upstream CPU defaults and celestial/camera values without creating a renderer or GPU device.
 * @param {string} configPath Absolute capture JSON with runtimeConfig, output and the fixed Vanilla camera/date.
 * @returns {Promise<void>} Writes a source-derived default snapshot for the offline comparison contract.
 * @throws {Error} For source loading, configuration or output failures.
 */
export async function main(configPath) {
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  const config = JSON.parse(await readFile(configPath, 'utf8'));
  const runtimePath = path.resolve(projectRoot, config.runtimeConfig);
  const runtime = JSON.parse(await readFile(runtimePath, 'utf8'));
  const output = path.resolve(projectRoot, config.output);
  const artifactRoot = path.join(projectRoot, 'artifacts/migration/cloudForkReference');
  if (!output.startsWith(`${artifactRoot}${path.sep}`)) throw new Error('Snapshot output must stay in the assigned artifact root.');
  process.env.CLOUD_FORK_RUNTIME_CONFIG = runtimePath;
  const { default: viteConfig } = await import('./vitestConfig.mjs');
  const { createServer } = await import(pathToFileURL(path.join(runtime.dependencyRoot, 'vite/dist/node/index.js')).href);
  const server = await createServer({ ...viteConfig, configFile: false, server: { middlewareMode: true, watch: null }, appType: 'custom' });
  try {
    const reference = path.join(artifactRoot, 'reference');
    const { CloudsNode } = await server.ssrLoadModule(path.join(reference, 'packages/clouds/src/webgpu/CloudsNode.ts'));
    const { qualityPresets } = await server.ssrLoadModule(path.join(reference, 'packages/clouds/src/qualityPresets.ts'));
    const { AtmosphereContext } = await server.ssrLoadModule(path.join(reference, 'packages/atmosphere/src/webgpu/AtmosphereContext.ts'));
    const celestial = await server.ssrLoadModule(path.join(reference, 'packages/atmosphere/src/celestialDirections.ts'));
    const { Euler, Vector3, Matrix4 } = await import(pathToFileURL(path.join(runtime.dependencyRoot, 'three/build/three.module.js')).href);
    const node = new CloudsNode();
    const atmosphere = new AtmosphereContext();
    const date = Date.parse(config.scene.dateUtc);
    const rotation = new Euler(...config.scene.rotationEulerXYZ);
    const cameraUp = new Vector3(0, 1, 0).applyEuler(rotation);
    const cameraTarget = new Vector3(...config.scene.positionECEFMeters).add(new Vector3(0, 0, -1000).applyEuler(rotation));
    const matrix = celestial.getECIToECEFRotationMatrix(date, new Matrix4());
    const sun = celestial.getSunDirectionECI(date, new Vector3()).applyMatrix4(matrix);
    const moon = celestial.getMoonDirectionECI(date, new Vector3()).applyMatrix4(matrix);
    const snapshot = {
      sourceCommit: '55e36d6f5649c3d110300ec28d5824f8e72a2a78',
      extraction: 'CPU construction only; no texture loads, renderer, GPU device, shader execution or browser.',
      scene: { ...config.scene, targetECEFMeters: cameraTarget.toArray(), upWorld: cameraUp.toArray(), sunDirectionECEF: sun.toArray(), moonDirectionECEF: moon.toArray(), matrixECIToECEF: matrix.toArray() },
      layers: Array.from(node.cloudLayers),
      qualityPresets,
      parameters: _captureUniformBag(node.parameterUniforms),
      march: { bsm: node.marchNode.bsm, powder: node.marchNode.powder, groundBounce: node.marchNode.groundBounce, scatterAnisotropy1: node.marchNode.scatterAnisotropy1, scatterAnisotropy2: node.marchNode.scatterAnisotropy2, scatterAnisotropyMix: node.marchNode.scatterAnisotropyMix, shadowSampleCount: node.marchNode.shadowSampleCount, skyLightScale: node.marchNode.skyLightScale.value, groundBounceScale: node.marchNode.groundBounceScale.value, powderScale: node.marchNode.powderScale.value, powderExponent: node.marchNode.powderExponent.value, hazeDensityScale: node.marchNode.hazeDensityScale.value, hazeExponent: node.marchNode.hazeExponent.value, hazeScatteringCoefficient: node.marchNode.hazeScatteringCoefficient.value, hazeAbsorptionCoefficient: node.marchNode.hazeAbsorptionCoefficient.value, depthMode: node.marchNode.depthMode, depthEpsilon: node.marchNode.depthEpsilon },
      shadow: { temporalPass: node.shadowNode.temporalPass, temporalJitter: node.shadowNode.temporalJitter, temporalAlpha: node.shadowNode.temporalAlpha.value, varianceGamma: node.shadowNode.varianceGamma.value, opticalDepthTailScale: node.shadowNode.opticalDepthTailScale.value, maxFar: node.shadowMaps.maxFar, farScale: node.shadowMaps.farScale, splitMode: node.shadowMaps.splitMode, splitLambda: node.shadowMaps.splitLambda, margin: node.shadowMaps.margin, fade: node.shadowMaps.fade },
      resolve: { temporalUpscale: node.resolveNode.temporalUpscale, temporalAlpha: node.resolveNode.temporalAlpha.value, varianceGamma: node.resolveNode.varianceGamma.value },
      atmosphere: { correctAltitude: atmosphere.correctAltitude, ellipsoid: atmosphere.ellipsoid.radii.toArray(), parameters: atmosphere.parameters }
    };
    await writeFile(output, `${JSON.stringify(snapshot, null, 2)}\n`);
    node.dispose();
    atmosphere.dispose();
    console.log(JSON.stringify({ output, sunDirectionECEF: snapshot.scene.sunDirectionECEF }));
  } finally {
    await server.close();
  }
}

/**
 * Serialize the upstream uniform bag at this one-time file-output boundary.
 * @private
 * @param {Record<string,{value:number|{x:number,y:number,z?:number}}>} uniforms Uniform names and their actual CPU values.
 * @returns {Record<string,number|{x:number,y:number,z?:number}>} Plain snapshot preserving the source names.
 * @throws {Error} If an upstream value cannot be serialized.
 */
function _captureUniformBag(uniforms) {
  const values = {};
  for (const [name, uniform] of Object.entries(uniforms)) values[name] = uniform.value;
  return values;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (process.argv.length !== 3) throw new Error('Usage: node --max-old-space-size=2048 captureDefaults.mjs <captureConfig.json>');
  await main(path.resolve(process.argv[2]));
}
