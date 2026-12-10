import type { WeatherQualityMode } from './WeatherTypes.js';
const realtimeDims = Object.freeze([128, 128, 32] as const);
const referenceDims = Object.freeze([384, 384, 128] as const);
const pipelines = Object.freeze({
  realtime: Object.freeze({
    solarLightingMode: 'cached-3d-neural',
    flashVolumeScale: 0.25,
    densityContextDims: realtimeDims,
    lightingCacheDims: realtimeDims,
    lightingCacheSliceFrames: 8,
    lightingDirtySunAngleDeg: 0.25,
    primarySampling: 'bayer-4x4',
    maxOccupiedSteps: 14,
    earlyStopT: 0.015,
    microShadowStepMetres: 40,
    cloudBufferFormat: 'rgba16float',
  } as const),
  reference: Object.freeze({
    solarLightingMode: 'per-step-neural',
    flashVolumeScale: 1,
    densityContextDims: referenceDims,
    lightingCacheDims: undefined,
    lightingCacheSliceFrames: 0,
    lightingDirtySunAngleDeg: 0,
    primarySampling: 'full',
    maxOccupiedSteps: 64,
    earlyStopT: 0.001,
    microShadowStepMetres: 0,
    cloudBufferFormat: 'rgba32float',
  } as const),
});
export function weatherPipelineConfig(quality: WeatherQualityMode) {
  return pipelines[quality];
}
