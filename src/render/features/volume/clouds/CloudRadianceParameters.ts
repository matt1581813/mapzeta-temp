/** Once-admitted mapped-metre integration controls. Defaults are the fixed fork
 * qualityPresets/CloudsMarchNode/CloudShadowNode at SHA55e36d6 (MIT,2024 Shota Matsuda).
 * Opacity remapping,powder and ground bounce are preserved empirical models.
 */
export interface CloudRadianceOptions {
  readonly maxIterationCount?: number;
  readonly minStepSize?: number;
  readonly maxStepSize?: number;
  readonly perspectiveStepScale?: number;
  readonly minDensity?: number;
  readonly minExtinction?: number;
  readonly minTransmittance?: number;
  readonly maxIterationCountToSun?: number;
  readonly maxIterationCountToGround?: number;
  readonly minSecondaryStepSize?: number;
  readonly secondaryStepScale?: number;
  readonly skyLightScale?: number;
  readonly groundBounceScale?: number;
  readonly powderScale?: number;
  readonly powderExponent?: number;
  readonly multiScatteringOctaves?: number;
  readonly scatterAnisotropy1?: number;
  readonly scatterAnisotropy2?: number;
  readonly scatterAnisotropyMix?: number;
  readonly accuratePhaseFunction?: boolean;
  readonly accurateSunSkyLight?: boolean;
  readonly groundBounce?: boolean;
  readonly powder?: boolean;
  readonly bsm?: boolean;
  readonly maxShadowFilterRadius?: number;
  readonly shadowSampleCount?: number;
  readonly bsmMaxIterationCount?: number;
  readonly bsmMinStepSize?: number;
  readonly bsmMaxStepSize?: number;
  readonly bsmMinTransmittance?: number;
  readonly bsmMinDensity?: number;
  readonly bsmMinExtinction?: number;
  readonly opticalDepthTailScale?: number;
}
/** Immutable9-vec4/144B capture;consumers create/upload bytes only on replacement.
 * Row0:max iterations[count],min/max step[mapped m],perspective step multiplier.
 * Row1:min density[1],min extinction[mapped m^-1],min T[1],sun secondary count.
 * Row2:ground secondary count,sky scale[1],ground bounce scale[1],powder scale[1].
 * Row3:powder exponent[mapped m],MS octaves[count],anisotropy1/2[1].
 * Row4:anisotropy mix[1],accurate phase flag,accurate sun/sky flag,ground flag.
 * Row5:powder flag,BSM flag,max filter radius[texels],PCF samples[count].
 * Row6:BSM max iterations[count],min/max step[mapped m],BSM min T[1].
 * Row7:BSM min density[1],min extinction[mapped m^-1],empirical tail scale,
 *      minimum secondary sampling distance[mapped m].
 * Row8:secondary step multiplier[1],three reserved zeros.
 */
export interface CloudRadianceParameters {
  readonly packed: readonly number[];
}
const names: readonly (keyof CloudRadianceOptions)[] = [
  'maxIterationCount',
  'minStepSize',
  'maxStepSize',
  'perspectiveStepScale',
  'minDensity',
  'minExtinction',
  'minTransmittance',
  'maxIterationCountToSun',
  'maxIterationCountToGround',
  'skyLightScale',
  'groundBounceScale',
  'powderScale',
  'powderExponent',
  'multiScatteringOctaves',
  'scatterAnisotropy1',
  'scatterAnisotropy2',
  'scatterAnisotropyMix',
  'accuratePhaseFunction',
  'accurateSunSkyLight',
  'groundBounce',
  'powder',
  'bsm',
  'maxShadowFilterRadius',
  'shadowSampleCount',
  'bsmMaxIterationCount',
  'bsmMinStepSize',
  'bsmMaxStepSize',
  'bsmMinTransmittance',
  'bsmMinDensity',
  'bsmMinExtinction',
  'opticalDepthTailScale',
  'minSecondaryStepSize',
  'secondaryStepScale',
];
const defaults: readonly (number | boolean)[] = [
  500,
  50,
  1000,
  1.01,
  1e-5,
  1e-5,
  0.01,
  2,
  3,
  1,
  1,
  0.8,
  150,
  8,
  0.7,
  -0.2,
  0.5,
  false,
  true,
  true,
  true,
  true,
  6,
  8,
  50,
  100,
  1000,
  1e-4,
  1e-5,
  1e-5,
  2,
  100,
  2,
];
/** Capture externally supplied integration controls once, outside any ray loop.
 * @param input Private feature configuration, distances mapped m.
 * @returns Stable byte layout with finite admitted physical/empirical controls.
 * @throws TypeError/RangeError For nonfinite values,invalid flags/counts or singular integration/phase ranges.
 */
export function captureCloudRadianceParameters(input: CloudRadianceOptions = {}): CloudRadianceParameters {
  const packed = new Array<number>(36).fill(0);
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    const value = input[name] ?? defaults[i]!;
    if (typeof defaults[i] === 'boolean') {
      if (typeof value !== 'boolean') {
        throw new TypeError('Cloud radiance ' + name + ' must be boolean.');
      }
      packed[i] = value ? 1 : 0;
    } else {
      if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isFinite(Math.fround(value))) {
        throw new TypeError('Cloud radiance ' + name + ' must be finite f32.');
      }
      if ([0, 7, 8, 13, 23, 24].includes(i) && (!Number.isInteger(value) || value < 0 || value > 4096)) {
        throw new RangeError('Cloud integration counts must be bounded integers.');
      }
      packed[i] = Math.fround(value);
    }
  }
  if (packed[13]! < 1 || packed[13]! > 12 || packed[23]! < 1 || packed[23]! > 16) {
    throw new RangeError('Cloud octaves/taps exceed their bounded kernel contract.');
  }
  if (
    packed[1]! <= 0 ||
    packed[2]! < packed[1]! ||
    packed[3]! < 1 ||
    packed[25]! <= 0 ||
    packed[26]! < packed[25]! ||
    packed[31]! <= 0 ||
    packed[32]! <= 0
  ) {
    throw new RangeError('Cloud step periods must be positive and ordered.');
  }
  if (
    packed[6]! <= 0 ||
    packed[6]! >= 1 ||
    packed[27]! <= 0 ||
    packed[27]! >= 1 ||
    Math.abs(packed[14]!) >= 1 ||
    Math.abs(packed[15]!) >= 1 ||
    packed[16]! < 0 ||
    packed[16]! > 1
  ) {
    throw new RangeError('Cloud transmittance/phase parameters are singular or outside range.');
  }
  for (const i of [4, 5, 9, 10, 11, 12, 22, 28, 29, 30]) {
    if (packed[i]! < 0) {
      throw new RangeError('Cloud coefficients/scales must be nonnegative.');
    }
  }
  return Object.freeze({ packed: Object.freeze(packed) });
}
