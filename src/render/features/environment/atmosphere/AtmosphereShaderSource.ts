import aerialResolve from '../../../gpu/shaderLibrary/atmosphereAerialResolve.wgsl';
import horizonAerialResolve from '../../../gpu/shaderLibrary/atmosphereAerialResolveHorizon.wgsl';
import aerialSampling from '../../../gpu/shaderLibrary/atmosphereAerialSampling.wgsl';
import backgroundAlpha from '../../../gpu/shaderLibrary/atmosphereBackgroundAlpha.wgsl';
import fineBounds from '../../../gpu/shaderLibrary/atmosphereFineBounds.wgsl';
import fullscreenTriangleVertex from '../../../gpu/shaderLibrary/fullscreenTriangleVertex.wgsl';
import hdrFragment from '../../../gpu/shaderLibrary/atmosphereHdrFragment.wgsl';
import hdrLinearSource from '../../../gpu/shaderLibrary/atmosphereHdrLinearSource.wgsl';
import hdrUnormSource from '../../../gpu/shaderLibrary/atmosphereHdrUnormSource.wgsl';
import height from '../../../gpu/shaderLibrary/atmosphereHeight.wgsl';
import horizonInfo from '../../../gpu/shaderLibrary/atmosphereHorizonInfo.wgsl';
import horizonMapping from '../../../gpu/shaderLibrary/atmosphereHorizonMapping.wgsl';
import horizonSampling from '../../../gpu/shaderLibrary/atmosphereHorizonSampling.wgsl';
import inverseReinhard from '../../../gpu/shaderLibrary/atmosphereInverseReinhard.wgsl';
import pixelRay from '../../../gpu/shaderLibrary/atmospherePixelRay.wgsl';
import rayIntersections from '../../../gpu/shaderLibrary/atmosphereRayIntersections.wgsl';
import sceneDepthAerial from '../../../gpu/shaderLibrary/atmosphereSceneDepthAerial.wgsl';
import sdrDisplay from '../../../gpu/shaderLibrary/atmosphereSdrDisplay.wgsl';
import sdrFragment from '../../../gpu/shaderLibrary/atmosphereSdrFragment.wgsl';
import skySample from '../../../gpu/shaderLibrary/atmosphereSkySample.wgsl';
import skyUv from '../../../gpu/shaderLibrary/atmosphereSkyUv.wgsl';
import sourceIntegral from '../../../gpu/shaderLibrary/atmosphereSourceIntegral.wgsl';
import viewDistance from '../../../gpu/shaderLibrary/atmosphereViewDistance.wgsl';
import medium from './shaders/atmosphereMedium.wgsl';

const aerialResolveFunction = aerialResolve.trimEnd();
const horizonAerialResolveFunction = horizonAerialResolve.trimEnd();
const aerialSamplingFunctions = aerialSampling.trimEnd();
const displayVertexEntry = fullscreenTriangleVertex.trimEnd();
const sceneDepthAerialBlock = sceneDepthAerial.trimEnd();
const backgroundAlphaBlock = backgroundAlpha.trimEnd();
const sdrFragmentEntry = expandFragmentBlocks(sdrFragment);
const hdrFragmentTemplate = expandFragmentBlocks(hdrFragment);
const hdrLinearFragmentEntry = hdrFragmentTemplate.replace('/* ATM_HDR_SCENE_COLOR */', hdrLinearSource.trimEnd());
const hdrUnormFragmentEntry = hdrFragmentTemplate.replace('/* ATM_HDR_SCENE_COLOR */', hdrUnormSource.trimEnd());
const heightFunction = height.trimEnd();
const intersectionFunctions = rayIntersections.trimEnd();
const sourceIntegralFunction = sourceIntegral.trimEnd();
const pixelRayFunction = pixelRay.trimEnd();
const viewDistanceFunction = viewDistance.trimEnd();
const horizonInfoFunction = horizonInfo.trimEnd();
const horizonMappingFunctions = horizonMapping.trimEnd();
const horizonSamplingFunctions = horizonSampling.trimEnd();
const fineBoundsFunction = fineBounds.trimEnd();
const inverseReinhardFunction = inverseReinhard.trimEnd();
const sdrDisplayFunctions = sdrDisplay.trimEnd();
const skySampleFunction = skySample.trimEnd();
const skyUvFunction = skyUv.trimEnd();

function expandFragmentBlocks(template: string): string {
  return template
    .trimEnd()
    .replace('/* ATM_SCENE_DEPTH_AERIAL */', sceneDepthAerialBlock)
    .replace('/* ATM_BACKGROUND_ALPHA */', backgroundAlphaBlock);
}

/** The template supplies its own atmosphere uniform and ray types; keep shader diagnostic lines at their original positions. */
function withAtmosphereCommonFunctions(template: string): string {
  return template
    .replace('/* ATM_HEIGHT */', heightFunction)
    .replace('/* ATM_RAY_INTERSECTIONS */', intersectionFunctions)
    .replace('/* ATM_SOURCE_INTEGRAL */', sourceIntegralFunction);
}

/** Expand the shared functions requested by each view or composite template. */
export function withAtmosphereViewGeometry(template: string): string {
  return withAtmosphereCommonFunctions(template)
    .replace('/* ATM_DISPLAY_VERTEX */', displayVertexEntry)
    .replace('/* ATM_PIXEL_RAY */', pixelRayFunction)
    .replace('/* ATM_VIEW_DISTANCE */', viewDistanceFunction)
    .replace('/* ATM_HORIZON_INFO */', horizonInfoFunction)
    .replace('/* ATM_HORIZON_MAPPING */', horizonMappingFunctions)
    .replace('/* ATM_HORIZON_SAMPLING */', horizonSamplingFunctions)
    .replace('/* ATM_FINE_BOUNDS */', fineBoundsFunction)
    .replace('/* ATM_INVERSE_REINHARD */', inverseReinhardFunction)
    .replace('/* ATM_SDR_DISPLAY */', sdrDisplayFunctions)
    .replace('/* ATM_SKY_UV */', skyUvFunction)
    .replace('/* ATM_SKY_SAMPLE */', skySampleFunction)
    .replace('/* ATM_AERIAL_SAMPLING */', aerialSamplingFunctions)
    .replace('/* ATM_AERIAL_RESOLVE */', aerialResolveFunction)
    .replace('/* ATM_AERIAL_RESOLVE_HORIZON */', horizonAerialResolveFunction)
    .replace('/* ATM_SDR_FRAGMENT */', sdrFragmentEntry)
    .replace('/* ATM_HDR_LINEAR_FRAGMENT */', hdrLinearFragmentEntry)
    .replace('/* ATM_HDR_UNORM_FRAGMENT */', hdrUnormFragmentEntry);
}

export const atmosphereMediumCode = withAtmosphereCommonFunctions(medium);
