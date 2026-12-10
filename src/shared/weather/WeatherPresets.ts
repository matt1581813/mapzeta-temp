import type { WeatherPresetId, WeatherParametersOptions } from './WeatherTypes.js';

export interface WeatherMaterial {
  cloudCoverage: number;
  cloudBaseAltitudeMetres: number;
  cloudTopAltitudeMetres: number;
  cloudDensityScale: number;
  precipitationRateMmHr: number;
  rainCurtainScale: number;
  visibilityMetres: number;
  wetMistScale: number;
  surfaceWetness: number;
  windSpeedMetresPerSecond: number;
  windDirectionDegrees: number;
  altitudeShear: number;
  styleIndex: number;
  extinction: number;
  albedo: number;
  aerosol: number;
  wetness: number;
}
interface WeatherPreset extends Readonly<WeatherMaterial> {
  readonly precipitationType: 'none' | 'rain';
  readonly lightningActivity: number;
  readonly spectrum: readonly [number, number, number];
}
// The six offline water materials use a neutral scattering spectrum. Extinction is per metre.
function preset(
  styleIndex: number,
  bottom: number,
  top: number,
  cloudCoverage: number,
  cloudDensityScale: number,
  precipitationRateMmHr: number,
  rainCurtainScale: number,
  visibilityMetres: number,
  wetMistScale: number,
  windSpeedMetresPerSecond: number,
  windDirectionDegrees: number,
  extinction: number,
  albedo: number,
  aerosol: number,
  wetness: number,
  lightningActivity = 0
): WeatherPreset {
  return Object.freeze({
    styleIndex,
    cloudBaseAltitudeMetres: bottom,
    cloudTopAltitudeMetres: top,
    cloudCoverage,
    cloudDensityScale,
    precipitationType: precipitationRateMmHr ? 'rain' : 'none',
    precipitationRateMmHr,
    rainCurtainScale,
    visibilityMetres,
    wetMistScale,
    surfaceWetness: wetness,
    windSpeedMetresPerSecond,
    windDirectionDegrees,
    altitudeShear: 1.6,
    extinction,
    albedo,
    aerosol,
    wetness,
    lightningActivity,
    spectrum: Object.freeze([1, 1, 1] as const),
  });
}
export const weatherPresets: Readonly<Record<WeatherPresetId, WeatherPreset>> = Object.freeze({
  clear: preset(0, 850, 2600, 0, 0, 0, 0, 120000, 0, 2, 315, 0.02, 0.997, 1, 0),
  'cumulus-sea': preset(0, 570, 2880, 0.52, 1, 0, 0, 80000, 0, 6, 295, 0.02, 0.997, 1, 0),
  'cumulus-congestus': preset(1, 580, 4800, 0.64, 1, 0, 0, 60000, 0.08, 8, 270, 0.018, 0.996, 1.06, 0.08),
  'stratocumulus-banks': preset(2, 350, 2450, 0.74, 1, 0, 0, 48000, 0.13, 9, 285, 0.017, 0.994, 1.15, 0.13),
  overcast: preset(3, 300, 3300, 0.97, 1, 0, 0, 22000, 0.45, 7, 250, 0.016, 0.991, 1.65, 0.41),
  rain: preset(4, 0, 3900, 0.94, 1, 18, 1, 6800, 0.88, 12, 240, 0.015, 0.981, 1.75, 0.78),
  storm: preset(5, 0, 9900, 0.88, 1, 48, 1, 3500, 1.4, 21, 225, 0.012, 0.976, 1.46, 0.8, 0.75),
  cyclone: preset(5, 600, 15000, 0.95, 1.8, 76, 2.1, 1800, 1.65, 52, 100, 0.012, 0.976, 1.46, 0.94, 0.8),
});
export const weatherMaterialKeys = Object.freeze(
  Object.keys(weatherPresets.clear).filter(
    (k) => k !== 'precipitationType' && k !== 'lightningActivity' && k !== 'spectrum'
  ) as (keyof WeatherMaterial)[]
);

export function resolveWeatherMaterial(
  base: Readonly<WeatherMaterial>,
  options: WeatherParametersOptions
): WeatherMaterial {
  const result = {} as WeatherMaterial;
  for (const key of weatherMaterialKeys) {
    const override = options[key as keyof WeatherParametersOptions];
    result[key] = typeof override === 'number' ? override : base[key];
  }
  result.windSpeedMetresPerSecond = options.wind?.speedMetresPerSecond ?? base.windSpeedMetresPerSecond;
  result.windDirectionDegrees = options.wind?.directionDegrees ?? base.windDirectionDegrees;
  result.altitudeShear = options.wind?.altitudeShear ?? base.altitudeShear;
  if (options.precipitationType === 'none') {
    result.precipitationRateMmHr = 0;
  }
  return result;
}
