import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import { cloudAtmosphereSamplingCode } from './CloudAtmosphereInputs.js';
import samplingBase from './shaders/cloudSampling.wgsl';
import jitter from './shaders/cloudJitter.wgsl';
import world from './shaders/cloudWorldSampling.wgsl';
import field from './shaders/cloudFieldSampling.wgsl';
import phase from './shaders/cloudPhase.wgsl';
import beer from './shaders/cloudBeerShadow.wgsl';
import shadow from './shaders/cloudShadowSampling.wgsl';
import shadowKernel from './shaders/cloudShadowKernel.wgsl';
import radiance from './shaders/cloudRadiance.wgsl';
import geometryMath from './shaders/cloudGeometryMath.wgsl';
import globalMapInputs from './shaders/cloudGlobalMapSampling.wgsl';
import layerWeights from './shaders/cloudGlobalLayerWeights.wgsl';
import cycloneSampling from './shaders/cloudCycloneSampling.wgsl';
import { enableCloudCycloneSampling } from './CloudCycloneVolume.js';
import globalFieldSampling from './shaders/cloudGlobalField.wgsl';
import satelliteDeck from './shaders/cloudSatelliteDeck.wgsl';
import legacyField from './shaders/cloudLegacyField.wgsl';
import regionalSeaSampling from './shaders/cloudRegionalSeaSampling.wgsl';
import {
  enableCloudRegionalSeaShadowSampling,
  enableCloudRegionalSeaViewSampling,
} from './CloudRegionalSeaVolume.js';

import parcelColumn from './shaders/planetCloudColumn.wgsl';
import parcel from './shaders/planetCloudField.wgsl';
import parcelView from './shaders/planetCloudTransport.wgsl';
import parcelShadow from './shaders/planetCloudShadow.wgsl';
const sampling = samplingBase + '\n' + jitter;
const globalMapSampling = globalMapInputs + '\n' + layerWeights;
/** Existing B entries retain their bindings. The complete consumer explicitly
 * relocates these four owned declarations once at module preparation; function
 * bodies and frame execution never perform source rewriting.
 */
const atmosphere = cloudAtmosphereSamplingCode
  .replace('@group(1) @binding(0) var<uniform> atmosphere:', '@group(1) @binding(1) var<uniform> atmosphere:')
  .replace('@group(2) @binding(0) var cloudAirT:', '@group(2) @binding(7) var cloudAirT:')
  .replace('@group(2) @binding(1) var cloudAirMS:', '@group(2) @binding(8) var cloudAirMS:')
  .replace('@group(2) @binding(2) var cloudSkyIrradiance:', '@group(2) @binding(9) var cloudSkyIrradiance:');
const planetInputs = [geometryMath, atmosphere, jitter, globalMapInputs, parcelColumn, parcel].join('\n');
export const planetCloudViewCode = planetInputs + '\n' + parcelView;
export const planetCloudShadowCode = planetInputs + '\n' + parcelShadow;
const globalField = [satelliteDeck, globalFieldSampling].join('\n');
/** Real numerical library;its four sampling dependencies are supplied below by
 * the production fixed-world field. Separate source composition also permits
 * original-coordinate controls without rewriting any numerical function body.
 */
const numericLibraries = [sampling, geometryMath, world, atmosphere, phase, beer, shadowKernel, shadow].join(
  '\n'
);
// The region-only march blocks have no references or work in legacy and numerical consumers.
const legacyRadiance = radiance.replace(
  /^[ \t]*\/\/ regional-sea-view-begin\r?\n.*?^[ \t]*\/\/ regional-sea-view-end\r?\n/gms,
  ''
);
const seaTextureDeclarations = regionalSeaSampling.indexOf('// Regional view substitutes');
const legacySea =
  regionalSeaSampling.slice(0, seaTextureDeclarations) +
  `
fn cloudHasRegionalSea() -> bool { return false; }
fn cloudRegionalSeaCoversHeight(height: f32) -> bool { return false; }
fn cloudRegionalSeaWeight(observerHeight: f32, rayDistance: f32, normalZ: f32) -> f32 { return 0.0; }
fn cloudRegionalSeaBsmExtinction(position: CloudPosition, point: CloudWorldPoint, column: vec4f) -> f32 {
  return 0.0;
}
`;

export const cloudRadianceNumericCode = [numericLibraries, legacyRadiance, legacyField].join('\n');
export const cloudRadianceCode = cloudRadianceNumericCode + '\n' + field;
export const cloudSceneRadianceCode = [
  numericLibraries,
  legacyRadiance,
  globalMapSampling,
  cycloneSampling,
  legacySea,
  globalField,
].join('\n');
export const cloudSceneCycloneRadianceCode = enableCloudCycloneSampling(cloudSceneRadianceCode);

const regionalSeaView = [
  numericLibraries,
  radiance,
  globalMapSampling,
  cycloneSampling,
  regionalSeaSampling,
  globalField,
]
  .join('\n')
  .replace('@group(2) @binding(2) var cloudWeather:texture_2d<f32>;', '')
  .replace('@group(2) @binding(3) var cloudTurbulence:texture_2d<f32>;', '');
export const cloudSceneRegionalSeaRadianceCode = enableCloudRegionalSeaViewSampling(
  regionalSeaView.replace('@group(2) @binding(17) var cloudCycloneVolume:texture_3d<f32>;', ''),
  true
);
export const cloudSceneRegionalSeaCycloneRadianceCode = enableCloudCycloneSampling(
  enableCloudRegionalSeaViewSampling(
    regionalSeaView.replace('@group(2) @binding(17) var cloudSeaCirrus: texture_2d<f32>;', ''),
    false
  )
);

// BSM needs macro occupancy even when the satellite column admits no ordinary media.
const shadowAtmosphere = atmosphere.slice(0, atmosphere.indexOf('@group(2) @binding(7)'));
const shadowLibraries = [sampling, geometryMath, world, shadowAtmosphere, phase, beer]
  .join('\n')
  .replace(
    'if(weather.cyclone.x>0.0||any(weather.density>vec4f(p[7].x))){',
    'if(cloudRegionalSeaCoversHeight(point.height)||weather.cyclone.x>0.0||any(weather.density>vec4f(p[7].x))){'
  );
const shadowSea = regionalSeaSampling
  .replace('@group(2) @binding(3) var cloudSeaDetail: texture_3d<f32>;', '')
  .replace('@group(2) @binding(17) var cloudSeaCirrus: texture_2d<f32>;', '')
  .replace('@group(2) @binding(18) var cloudSeaLighting: texture_3d<f32>;', '')
  .replace(/fn cloudRegionalSeaMicroShadowDensity[\s\S]*?(?=fn cloudRegionalSeaBsmExtinction)/, '');
export const cloudSceneRegionalSeaShadowCode = enableCloudRegionalSeaShadowSampling(
  [shadowLibraries, globalMapSampling, cycloneSampling, shadowSea, globalField].join('\n')
);
export const cloudSceneRegionalSeaCycloneShadowCode = enableCloudCycloneSampling(
  cloudSceneRegionalSeaShadowCode
);
interface CloudFieldShaders {
  readonly id: string;
  readonly view: string;
  readonly shadow: string;
}

// Each retained density field has one pipeline ID suffix and a source for each consumer.
const legacyFieldShaders = { id: 'legacy', view: cloudSceneRadianceCode, shadow: cloudSceneRadianceCode };
const cycloneFieldShaders = {
  id: 'cyclone',
  view: cloudSceneCycloneRadianceCode,
  shadow: cloudSceneCycloneRadianceCode,
};
const seaFieldShaders = {
  id: 'regionalSea',
  view: cloudSceneRegionalSeaRadianceCode,
  shadow: cloudSceneRegionalSeaShadowCode,
};
const seaCycloneFieldShaders = {
  id: 'regionalSea-cyclone',
  view: cloudSceneRegionalSeaCycloneRadianceCode,
  shadow: cloudSceneRegionalSeaCycloneShadowCode,
};

/** The regional sea shadow uses its own density integration and texture bindings. */
export function selectCloudFieldShaders(regionalSea: boolean, cyclone: boolean): CloudFieldShaders {
  if (regionalSea) {
    return cyclone ? seaCycloneFieldShaders : seaFieldShaders;
  }
  return cyclone ? cycloneFieldShaders : legacyFieldShaders;
}

/** Native ABI metadata,derived through the existing uniform-layout implementation. */
export const cloudShadowPacker = new UniformPacker({
  members: [
    { name: 'anchorHigh', type: 'vec4<f32>' },
    { name: 'anchorLow', type: 'vec4<f32>' },
    { name: 'depthRow', type: 'vec4<f32>' },
    { name: 'options', type: 'vec4<f32>' },
    { name: 'intervals', type: { kind: 'array', elementType: 'vec4<f32>', length: 4 } },
    { name: 'matrices', type: { kind: 'array', elementType: 'mat4x4<f32>', length: 8 } },
  ],
});
/** Prepare one actual complete cloud shader outside frame encoding.
 * @param code Consumer entry using the real shared radiance/BSM functions.
 * @param entryPoint Unique compute or fragment entry identity.
 * @param stage Actual physical pass stage.
 * @returns ShaderSystem source;no native owner,encoder or submission is created.
 */
export function createCloudShaderSource(
  code: string,
  entryPoint: string,
  stage: 'compute' | 'fragment' = 'compute'
) {
  return createShaderSource({
    id: 'mapzeta/cloud/complete/' + entryPoint,
    stage,
    code: cloudRadianceCode + '\n' + code,
    entryPoints: [entryPoint],
    sampledTextures: [
      'weather',
      'turbulence',
      'shape',
      'detail',
      'STBN',
      'transmittance',
      'multipleScattering',
      'skyIrradiance',
      'beerShadow',
    ],
  });
}
