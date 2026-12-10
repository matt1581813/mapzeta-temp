// Actual immutable fork algorithm calls. Only the atmosphere import is routed
// to the explicit MapZeta physical-model boundary; no candidate WGSL is used.
import {float,uniform} from 'three/tsl';
import {sampleWeather,sampleMedia} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/common.ts';
import {createMarchClouds,createMarchOpticalDepth,createSunSkyIrradianceCache} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/marchClouds.ts';
import {createMarchBSM} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/marchBSM.ts';
import {phaseFunction} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/phaseFunction.ts';
import {getStructureNormal,intersectStructuredPlanes} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/structuredSampling.ts';
import {readShadowOpticalDepth,sampleShadowOpticalDepthPCF,sampleShadowOpticalDepth,getFadedCascadeIndex} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/webgpu/shadowSampling.ts';
import {defaults} from '../../../artifacts/migration/cloudForkReference/reference/packages/clouds/src/qualityPresets.ts';

export {phaseFunction,getStructureNormal,intersectStructuredPlanes,readShadowOpticalDepth,sampleShadowOpticalDepthPCF,getFadedCascadeIndex};
/** Construct genuine original uniforms/functions for one frozen test batch. */
export function originalOperations({parameters,layers,textures,direction,options,shadow}){
 const o={...defaults.clouds,skyLightScale:1,groundBounceScale:1,powderScale:.8,powderExponent:150,...options};
 const number=(name,type)=>uniform(o[name],type),uniforms={skyLightScale:number('skyLightScale'),groundBounceScale:number('groundBounceScale'),powderScale:number('powderScale'),powderExponent:number('powderExponent'),maxIterationCount:number('maxIterationCount','int'),minStepSize:number('minStepSize'),maxStepSize:number('maxStepSize'),perspectiveStepScale:number('perspectiveStepScale'),minDensity:number('minDensity'),minExtinction:number('minExtinction'),minTransmittance:number('minTransmittance'),maxIterationCountToSun:number('maxIterationCountToSun','int'),maxIterationCountToGround:number('maxIterationCountToGround','int'),maxShadowLengthIterationCount:number('maxShadowLengthIterationCount','int'),minShadowLengthStepSize:number('minShadowLengthStepSize')};
 const weather=sampleWeather(parameters,layers,textures,{shapeDetail:true,turbulence:true}),media=sampleMedia(parameters,layers,textures,{shapeDetail:true,turbulence:true});
 const optical=createMarchOpticalDepth({bottomRadius:float(6360000),minSecondaryStepSize:number('minSecondaryStepSize'),secondaryStepScale:number('secondaryStepScale'),sampleWeather:weather,sampleMedia:media});
 const shadowWeather=sampleWeather(parameters,layers,textures,{shadow:true,shapeDetail:true,turbulence:true});
 const bsm=createMarchBSM({temporalJitter:false,bottomRadius:float(6360000),minIntervalHeights:layers.minIntervalHeights,maxIntervalHeights:layers.maxIntervalHeights,uniforms:{maxIterationCount:uniform(defaults.shadow.maxIterationCount,'int'),minStepSize:uniform(defaults.shadow.minStepSize),maxStepSize:uniform(defaults.shadow.maxStepSize),minDensity:uniform(defaults.shadow.minDensity),minExtinction:uniform(defaults.shadow.minExtinction),minTransmittance:uniform(defaults.shadow.minTransmittance),opticalDepthTailScale:uniform(2)},sampleWeather:shadowWeather,sampleMedia:media});
 const phaseOptions={accuratePhaseFunction:options.accuratePhaseFunction??false,scatterAnisotropy1:options.scatterAnisotropy1??.7,scatterAnisotropy2:options.scatterAnisotropy2??-.2,scatterAnisotropyMix:options.scatterAnisotropyMix??.5};
 return {weather,media,optical,bsm,phaseOptions,primary(observer,origin,rayDirection,nearFar,jitter,texels){
  const cache=createSunSkyIrradianceCache(observer,{bottomRadius:float(6360000),worldToUnit:float(.001),sunDirectionECEF:direction,minHeight:layers.minHeight,maxHeight:layers.maxHeight});
  const march=createMarchClouds({options:{multiScatteringOctaves:options.multiScatteringOctaves??8,accurateSunSkyLight:options.accurateSunSkyLight??true,groundBounce:options.groundBounce??true,powder:options.powder??true},phaseFunctionOptions:phaseOptions,bottomRadius:float(6360000),worldToUnit:float(.001),sunDirectionECEF:direction,parameterUniforms:parameters,layerUniforms:layers,uniforms,sampleWeather:weather,sampleMedia:media,marchOpticalDepth:optical,shadow:options.bsm===false?null:shadow,groundIrradiance:cache.groundIrradiance,cloudsIrradiance:cache.cloudsIrradiance});
  return march(origin,rayDirection,nearFar,direction.dot(rayDirection),jitter,texels);
 }};
}
/** Original full cascaded BSM consumer, not a constant shadow approximation. */
export function originalShadow(buffer,uniforms,dependencies){return {sampleShadowOpticalDepth:sampleShadowOpticalDepth(buffer,uniforms,dependencies,{cascadeCount:3,shadowSampleCount:8,includeTail:true}),maxShadowFilterRadius:uniforms.maxShadowFilterRadius};}
