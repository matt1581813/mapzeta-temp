// Adapted from accepted Cesium atmosphere SI/f32 boundaries (Apache-2.0).
// Exact source: artifacts/migration/atmosphereMedium/reference/manifest.json.
import { captureResourceFields } from '../data/ResourceRequest.js';
import { getAtmosphereStyle } from './AtmosphereStyles.js';
import type {
  AtmosphereParameters,
  AtmosphereQuality,
  AtmosphereQualityId,
  AtmosphereVector3,
  ResolvedAtmosphereParameters,
} from './AtmosphereTypes.js';

const vectorFields = [
  'rayleighScattering',
  'mieScattering',
  'mieExtinction',
  'absorptionExtinction',
  'groundAlbedo',
] as const;
const distanceFields = [
  'bottomRadius',
  'atmosphereHeight',
  'rayleighScaleHeight',
  'mieScaleHeight',
  'ozoneLowerHeight',
  'ozonePeakHeight',
  'ozoneUpperHeight',
] as const;
const scalarFields = [...distanceFields, 'mieAnisotropy'] as const;
const fields = new Set<string>([...vectorFields, ...scalarFields]);
const minimumNormalF32 = 2 ** -126;

/** Original fixed quality/algorithm budgets; they are not per-frame user parameters. */
export const atmosphereQualities: Readonly<Record<AtmosphereQualityId, AtmosphereQuality>> = Object.freeze({
  low: Object.freeze({
    transmittance: Object.freeze([128, 32, 32] as const),
    multipleScattering: Object.freeze([16, 16, 12, 2] as const),
    skyView: Object.freeze([64, 32, 12] as const),
    aerialPerspective: Object.freeze([16, 24, 32, 4] as const),
  }),
  standard: Object.freeze({
    transmittance: Object.freeze([256, 64, 64] as const),
    multipleScattering: Object.freeze([32, 32, 16, 32] as const),
    skyView: Object.freeze([128, 64, 24] as const),
    aerialPerspective: Object.freeze([128, 128, 128, 8] as const),
  }),
  high: Object.freeze({
    transmittance: Object.freeze([512, 128, 96] as const),
    multipleScattering: Object.freeze([48, 48, 24, 64] as const),
    skyView: Object.freeze([192, 96, 40] as const),
    aerialPerspective: Object.freeze([128, 128, 128, 8] as const),
    horizonPerspective: Object.freeze([192, 152, 160, 8] as const),
  }),
});

/** Capture explicit overrides in canonical field order, detaching arrays without invoking accessors.
 * @param input New public SI record, with only supported distance/coefficient/albedo/phase fields.
 * @returns Frozen own-data overrides; defaults remain the selected style's responsibility.
 * @throws TypeError for malformed, unknown, nonfinite, negative or unsupported values.
 */
export function normalizeAtmosphereOverrides(input: unknown = {}): Partial<AtmosphereParameters> {
  const raw = captureResourceFields(input, fields, 'atmosphere parameters');
  const result: Record<string, number | AtmosphereVector3> = {};
  for (const name of vectorFields) {
    if (!Object.hasOwn(raw, name)) {
      continue;
    }
    const triple = readAtmosphereVector(raw[name], `atmosphere ${name}`);
    for (const component of triple) {
      if (component < 0 || (name === 'groundAlbedo' && component > 0.95)) {
        throw new TypeError(`Atmosphere parameter out of range: ${name}`);
      }
    }
    result[name] = triple;
  }
  for (const name of scalarFields) {
    if (!Object.hasOwn(raw, name)) {
      continue;
    }
    const item = raw[name];
    if (
      typeof item !== 'number' ||
      !Number.isFinite(Math.fround(item)) ||
      Object.is(item, -0) ||
      item < (name === 'mieAnisotropy' ? -0.95 : 0) ||
      (name === 'mieAnisotropy' && item > 0.95) ||
      (name !== 'mieAnisotropy' && !name.startsWith('ozone') && item <= 0)
    ) {
      throw new TypeError(`Invalid atmosphere parameter: ${name}`);
    }
    result[name] = item;
  }
  return Object.freeze(result) as Partial<AtmosphereParameters>;
}

/** Capture an exact dense RGB triple at the public parameter/color boundary.
 * @param input Unknown array; no symbolic, hidden, sparse, executable or extra members are accepted.
 * @param path Receiving field for diagnostics.
 * @param allowSignedZero Source-direction/color ports may retain IEEE signed zeros; physical coefficient inputs keep their existing default restriction.
 * @returns Detached finite-f32 tuple; public double precision values remain unchanged.
 * @throws TypeError for malformed array or nonfinite/signed-zero values.
 */
export function readAtmosphereVector(
  input: unknown,
  path: string,
  allowSignedZero = false
): AtmosphereVector3 {
  if (
    !Array.isArray(input) ||
    input.length !== 3 ||
    Object.getOwnPropertySymbols(input).length !== 0 ||
    Object.getOwnPropertyNames(input).length !== 4
  ) {
    throw new TypeError(`${path} requires three own data values.`);
  }
  const result: number[] = [];
  for (let index = 0; index < 3; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(input, index);
    if (descriptor === undefined || !descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) {
      throw new TypeError(`${path} requires dense data values.`);
    }
    const item: unknown = descriptor.value;
    if (
      typeof item !== 'number' ||
      !Number.isFinite(Math.fround(item)) ||
      (!allowSignedZero && Object.is(item, -0))
    ) {
      throw new TypeError(`${path} requires finite f32 values.`);
    }
    result.push(item);
  }
  return Object.freeze(result) as unknown as AtmosphereVector3;
}

/** Resolve and validate a new public medium, preserving the original cross-field and uploaded-f32 invariants.
 * @param styleID One admitted physical preset ID.
 * @param overrides New explicit SI overrides.
 * @returns Frozen complete SI/km parameters and separate T/MS dependency keys.
 * @throws TypeError for unsupported fields, extinction/profile constraints or GPU-unrepresentable media.
 */
export function resolveAtmosphereParameters(
  styleID: string,
  overrides: unknown = {}
): ResolvedAtmosphereParameters {
  const result = deriveAtmosphereParameters(styleID, normalizeAtmosphereOverrides(overrides));
  const parameters = result.parameters;
  if (!(
    parameters.ozoneLowerHeight < parameters.ozonePeakHeight &&
    parameters.ozonePeakHeight < parameters.ozoneUpperHeight
  )) {
    throw new TypeError('Ozone heights must be strictly ordered.');
  }
  for (let channel = 0; channel < 3; channel++) {
    if (parameters.mieScattering[channel]! > parameters.mieExtinction[channel]!) {
      throw new TypeError('Mie extinction must cover scattering in each channel.');
    }
  }
  _validateGpu(result.km);
  return result;
}

/**
 * @internal Derive prepared typed configuration at mutation only; public normalize owns field/physical admission.
 * @param styleID Already-admitted style name.
 * @param overrides Detached overrides already checked by the configuration boundary.
 * @returns Immutable full SI/km values and value-only keys; never called in the frame loop.
 * @throws TypeError if a caller bypasses the style contract.
 */
export function deriveAtmosphereParameters(
  styleID: string,
  overrides: Partial<AtmosphereParameters>
): ResolvedAtmosphereParameters {
  const parameters = Object.freeze({ ...getAtmosphereStyle(styleID).parameters, ...overrides });
  const km = Object.freeze({
    bottomRadius: parameters.bottomRadius / 1000,
    atmosphereHeight: parameters.atmosphereHeight / 1000,
    rayleighScattering: _coefficients(parameters.rayleighScattering),
    mieScattering: _coefficients(parameters.mieScattering),
    mieExtinction: _coefficients(parameters.mieExtinction),
    absorptionExtinction: _coefficients(parameters.absorptionExtinction),
    rayleighScaleHeight: parameters.rayleighScaleHeight / 1000,
    mieScaleHeight: parameters.mieScaleHeight / 1000,
    mieAnisotropy: parameters.mieAnisotropy,
    ozoneLowerHeight: parameters.ozoneLowerHeight / 1000,
    ozonePeakHeight: parameters.ozonePeakHeight / 1000,
    ozoneUpperHeight: parameters.ozoneUpperHeight / 1000,
    groundAlbedo: parameters.groundAlbedo,
  });
  const { groundAlbedo: _albedo, mieAnisotropy: _phase, mieScattering: _scatter, ...transmittance } = km;
  return Object.freeze({
    parameters,
    km,
    transmittanceKey: JSON.stringify(transmittance),
    mediumKey: JSON.stringify(km),
  });
}

/**
 * @private Convert one immutable RGB coefficient vector from inverse metres to inverse kilometres at configuration mutation.
 */
function _coefficients(value: AtmosphereVector3): AtmosphereVector3 {
  return Object.freeze([value[0] * 1000, value[1] * 1000, value[2] * 1000]);
}

/**
 * @private Actual f32 divisors/shell products can collapse after SI conversion; this runs only at the new configuration boundary.
 */
function _validateGpu(km: AtmosphereParameters): void {
  const gpu = Object.fromEntries(
    Object.entries(km).map(([name, value]) => [
      name,
      Array.isArray(value) ? value.map(Math.fround) : Math.fround(value as number),
    ])
  ) as unknown as AtmosphereParameters;
  if (
    Object.values(gpu)
      .flat()
      .some((value: unknown) => typeof value !== 'number' || !Number.isFinite(value))
  ) {
    throw new TypeError('Atmosphere coefficients/distances are not finite in f32 kilometres.');
  }
  const bottom = gpu.bottomRadius;
  const top = Math.fround(km.bottomRadius + km.atmosphereHeight);
  const thickness = Math.fround(top - bottom);
  const radiusSum = Math.fround(top + bottom);
  const bottomSquared = Math.fround(bottom * bottom);
  const horizonSquared = Math.fround(thickness * radiusSum);
  const horizon = Math.fround(Math.sqrt(horizonSquared));
  const maximumChord = Math.fround(2 * horizon);
  const positive = [
    bottom,
    top,
    gpu.atmosphereHeight,
    gpu.rayleighScaleHeight,
    gpu.mieScaleHeight,
    Math.fround(gpu.ozonePeakHeight - gpu.ozoneLowerHeight),
    Math.fround(gpu.ozoneUpperHeight - gpu.ozonePeakHeight),
    thickness,
    radiusSum,
    bottomSquared,
    Math.fround(top * top),
    horizonSquared,
    Math.fround(Math.fround(horizon * horizon) + bottomSquared),
    Math.fround(maximumChord * maximumChord),
    Math.fround(Math.fround(2 * top) * maximumChord),
  ];
  if (positive.some((value) => !Number.isFinite(value) || value < minimumNormalF32)) {
    throw new TypeError(
      'Atmosphere f32 shell/profile denominators must remain positive and normal after SI-to-km conversion.'
    );
  }
  for (let channel = 0; channel < 3; channel++) {
    if (
      !Number.isFinite(
        Math.fround(
          Math.fround(gpu.rayleighScattering[channel]! + gpu.mieExtinction[channel]!) +
            gpu.absorptionExtinction[channel]!
        )
      )
    ) {
      throw new TypeError('Atmosphere f32 extinction sum must remain finite.');
    }
  }
}
