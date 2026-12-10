import { enableCloudCycloneSampling } from './CloudCycloneVolume.js';
import kernel from './shaders/cloudShadowKernel.wgsl';
import surface from './shaders/cloudSurfaceShadow.wgsl';
import parcelColumn from './shaders/planetCloudColumn.wgsl';
import cycloneSampling from './shaders/cloudCycloneSampling.wgsl';
import globalMapInputs from './shaders/cloudGlobalMapSampling.wgsl';
import layerWeights from './shaders/cloudGlobalLayerWeights.wgsl';
const globalMap = globalMapInputs + '\n' + layerWeights;
/** Minimal production surface library; binding remapping occurs once at module preparation. */
export const cloudSurfaceShader =
  'const ATM_PI:f32=3.141592653589793;\n' +
  kernel
    .replace('@group(3) @binding(1)', '@group(1) @binding(4)')
    .replace('@group(2) @binding(10)', '@group(1) @binding(5)') +
  '\n' +
  globalMap
    .replace('@group(1) @binding(3)', '@group(1) @binding(6)')
    .replace('@group(2) @binding(14)', '@group(1) @binding(7)')
    .replace('@group(2) @binding(15)', '@group(1) @binding(8)') +
  '\n' +
  cycloneSampling
    .replace('@group(1) @binding(4)', '@group(1) @binding(9)')
    .replace('@group(2) @binding(17)', '@group(1) @binding(10)')
    .replaceAll('cloudLinear', 'cloudGlobalSampler') +
  '\n' +
  parcelColumn + '\n' + surface;
export const cloudCycloneSurfaceShader = enableCloudCycloneSampling(cloudSurfaceShader);
