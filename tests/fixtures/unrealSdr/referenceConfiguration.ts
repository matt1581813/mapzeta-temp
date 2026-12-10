import { HdrConfiguration } from '../../../src/shared/postProcess/HdrConfiguration.js';
import type { UnrealHdrConfiguration, UnrealHdrGrade } from '../../../src/shared/postProcess/HdrTypes.js';

/** Original native-HLSL generator's input names; arrays are complete parameter vectors, never production algorithms. */
export interface OriginalUnrealOptions {
  readonly temperature?: number;
  readonly tint?: number;
  readonly temperatureWhiteBalance?: boolean;
  readonly film?: readonly number[];
  readonly blueCorrection?: number;
  readonly expandGamut?: number;
  readonly toneCurveAmount?: number;
  readonly displayGamma?: number;
  readonly global?: Partial<UnrealHdrGrade>;
  readonly shadows?: Partial<UnrealHdrGrade>;
  readonly midtones?: Partial<UnrealHdrGrade>;
  readonly highlights?: Partial<UnrealHdrGrade>;
  readonly ranges?: readonly number[];
  readonly colorScale?: readonly number[];
  readonly overlay?: readonly number[];
  readonly polynomial?: readonly number[];
}

/** Map original test input names to the actual public config boundary, without duplicating rendering/exposure math.
 * @param options Frozen original native reference's settings object.
 * @returns The real HdrConfiguration owner's admitted UE data for this test row.
 * @throws Original configuration error for an invalid test input.
 */
export function referenceConfiguration(options: OriginalUnrealOptions): UnrealHdrConfiguration {
  return HdrConfiguration.normalize({
    unreal: {
      whiteBalance: _fields({
        temperature: options.temperature,
        tint: options.tint,
        temperatureWhiteBalance: options.temperatureWhiteBalance,
      }),
      film: _fields({
        slope: options.film?.[0],
        toe: options.film?.[1],
        shoulder: options.film?.[2],
        blackClip: options.film?.[3],
        whiteClip: options.film?.[4],
        toneCurveAmount: options.toneCurveAmount,
      }),
      colorGrading: _fields({
        global: options.global,
        shadows: options.shadows,
        midtones: options.midtones,
        highlights: options.highlights,
        shadowsMax: options.ranges?.[0],
        highlightsMin: options.ranges?.[1],
        highlightsMax: options.ranges?.[2],
      }),
      gamut: _fields({ blueCorrection: options.blueCorrection, expandGamut: options.expandGamut }),
      output: _fields({
        displayGamma: options.displayGamma,
        colorScale: options.colorScale,
        overlay: options.overlay,
        polynomial: options.polynomial,
        lutSize: options.ranges?.[3],
      }),
    },
  }).unreal;
}

/** Omit missing legacy fixture properties rather than passing explicitly undefined fields to the real strict boundary.
 * @param value One mapped original fixture group; keys are shader/config data names.
 * @returns Supplied values only; defaults remain the production configuration owner's responsibility.
 * @private
 */
function _fields(value: Record<string, unknown>): Record<string, unknown> {
  const captured: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (value[key] !== undefined) {
      captured[key] = value[key];
    }
  }
  return captured;
}
