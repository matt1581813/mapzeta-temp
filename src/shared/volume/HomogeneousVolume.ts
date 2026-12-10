import { Matrix4, Matrix3, Cartesian3 } from '@cesium/core';
import { captureResourceFields } from '../data/ResourceRequest.js';
import { readAtmosphereVector } from '../environment/AtmosphereParameters.js';

/** A finite, homogeneous medium. Distances and extinction use world metres. */
export interface HomogeneousVolumeOptions {
  /** Column-major affine local-to-ECEF matrix; translation retains double precision. */
  readonly modelMatrix: Matrix4 | readonly number[];
  /** Full local box dimensions in metres, centred at the matrix origin. */
  readonly dimensions: readonly [number, number, number];
  /** Extinction per world metre. Zero is a genuinely transparent medium. */
  readonly extinctionPerMeter: number;
  /** Linear RGB single-scattering albedo, each channel in [0,1]; default white. */
  readonly scatteringAlbedo?: readonly [number, number, number];
  /** Default true. Hidden entries keep their configuration but contribute no medium. */
  readonly show?: boolean;
}
/** Detached, immutable values admitted at a configuration/transport boundary. */
export interface HomogeneousVolumeConfiguration {
  readonly modelMatrix: readonly number[];
  readonly dimensions: readonly [number, number, number];
  readonly extinctionPerMeter: number;
  readonly scatteringAlbedo: readonly [number, number, number];
  readonly show: boolean;
}
const fields = new Set(['modelMatrix', 'dimensions', 'extinctionPerMeter', 'scatteringAlbedo', 'show']);
const empty: readonly HomogeneousVolumeConfiguration[] = Object.freeze([]);

/** Capture up to four real media, matching the bounded native parameter and intersection storage.
 * @param value New external array; omitted means no volumes.
 * @returns Immutable owned records, including explicit zero extinction and visibility.
 * @throws TypeError for malformed fields, unsupported counts or noninvertible/nonrepresentable placement.
 */
export function readHomogeneousVolumes(value: unknown): readonly HomogeneousVolumeConfiguration[] {
  if (value === undefined) {
    return empty;
  }
  if (!Array.isArray(value) || value.length > 4) {
    throw new TypeError('volumes must contain at most four homogeneous media.');
  }
  const result: HomogeneousVolumeConfiguration[] = [];
  for (let index = 0; index < value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(value, String(index));
    if (entry === undefined || !('value' in entry)) {
      throw new TypeError('Volume entries must be data values.');
    }
    const raw = captureResourceFields(entry.value, fields, 'volume');
    const modelMatrix = _matrix(raw.modelMatrix);
    const dimensions = readAtmosphereVector(raw.dimensions, 'volume dimensions', true);
    if (dimensions.some((v) => v <= 0)) {
      throw new TypeError('Volume dimensions must be positive.');
    }
    const extinction = raw.extinctionPerMeter;
    if (typeof extinction !== 'number' || !Number.isFinite(Math.fround(extinction * 4)) || extinction < 0) {
      throw new TypeError('Volume extinctionPerMeter must have finite nonnegative four-medium accumulation.');
    }
    const albedo = readAtmosphereVector(
      raw.scatteringAlbedo === undefined ? [1, 1, 1] : raw.scatteringAlbedo,
      'volume scatteringAlbedo',
      true
    );
    if (albedo.some((v) => v < 0 || v > 1)) {
      throw new TypeError('Volume scatteringAlbedo must be in [0,1].');
    }
    const show = raw.show === undefined ? true : raw.show;
    if (typeof show !== 'boolean') {
      throw new TypeError('Volume show must be boolean.');
    }
    result.push(
      Object.freeze({
        modelMatrix,
        dimensions,
        extinctionPerMeter: extinction,
        scatteringAlbedo: albedo,
        show,
      })
    );
  }
  return Object.freeze(result);
}

/** Admit the currently implemented analytic-volume path without silently disabling other effects.
 * @param environment Already captured environment containing volumes and atmosphere state.
 * @param hdrEnabled Current requested HDR enablement; either Cesium or UE is supported.
 * @param aaMode Current requested anti-aliasing mode.
 * @returns No value; called only at actual configuration/initialization boundaries.
 * @throws TypeError for an unavailable atmosphere, HDR-off or TAA combination.
 */
export function validateVolumePipeline(
  environment: {
    readonly volumes: readonly HomogeneousVolumeConfiguration[];
    readonly atmosphere: { readonly enabled: boolean };
  },
  hdrEnabled: boolean,
  aaMode: string
): void {
  if (environment.volumes.length === 0) {
    return;
  }
  if (environment.atmosphere.enabled) {
    throw new TypeError('Homogeneous volume foundation does not yet support atmosphere composition.');
  }
  if (!hdrEnabled) {
    throw new TypeError('Homogeneous volume foundation requires enabled Cesium or UE HDR.');
  }
  if (aaMode !== 'off') {
    throw new TypeError(
      'Homogeneous volume foundation requires TAA off until volume history is implemented.'
    );
  }
}

/**
 * @private Capture affine doubles and prove that the inverse linear transform fits the GPU ABI.
 * @param value External Matrix4 or sixteen-number array.
 * @returns Frozen affine matrix with original ECEF translation precision.
 * @throws TypeError for accessors, nonfinite entries or singular/unrepresentable linear transforms.
 */
function _matrix(value: unknown): readonly number[] {
  if (value === null || typeof value !== 'object' || (Array.isArray(value) && value.length !== 16)) {
    throw new TypeError('Volume modelMatrix requires sixteen affine numbers.');
  }
  const matrix: number[] = [];
  for (let index = 0; index < 16; index++) {
    const field = Object.getOwnPropertyDescriptor(value, String(index));
    const v = field?.value;
    if (field === undefined || !('value' in field) || typeof v !== 'number' || !Number.isFinite(v)) {
      throw new TypeError('Volume matrix entries must be finite data values.');
    }
    matrix.push(v);
  }
  if (matrix[3] !== 0 || matrix[7] !== 0 || matrix[11] !== 0 || matrix[15] !== 1) {
    throw new TypeError('Volume modelMatrix must be affine.');
  }
  const linear = Matrix4.fromArray(matrix);
  Matrix4.setTranslation(linear, Cartesian3.ZERO, linear);
  // Cesium inverse intentionally accepts an all-zero scale as a special case;
  // a medium needs a genuinely invertible coordinate domain.
  if (Matrix3.determinant(Matrix4.getMatrix3(linear, new Matrix3())) === 0) {
    throw new TypeError('Volume modelMatrix must be invertible.');
  }
  const inverse = Matrix4.inverse(linear, new Matrix4());
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(Math.fround(inverse[i]!))) {
      throw new TypeError('Volume inverse transform exceeds GPU range.');
    }
  }
  for (let i = 12; i < 15; i++) {
    if (!Number.isFinite(Math.fround(matrix[i]!))) {
      throw new TypeError('Volume ECEF translation exceeds GPU high/low range.');
    }
  }
  return Object.freeze(matrix);
}
