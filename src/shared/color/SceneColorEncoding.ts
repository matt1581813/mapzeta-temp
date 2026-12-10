// Exact exposure/storage numerical body adapted from accepted Cesium (Apache-2.0).
/** Shared HDR storage and exposure math; independent of effects, shader generation and GPU resources. */
// Modification: Codex, 2026-10-21 — extract the unchanged numerical contract from the display artifact factory.
const SCENE_COLOR_SCALE = 1 / 65536;

/** Decodes an admitted display-referred sRGB color component to scene-linear color.
 * @param {number} value Existing Scene Color component.
 * @returns {number} Linear value; this conversion performs no input validation.
 * @private
 */
function decodeSceneSrgb(value: number): number {
  return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
}

/**
 * Converts manual EV100 into a multiplier for the scaled HDR attachment.
 * The 1.2 calibration factor is explicit; this is not automatic exposure.
 * @param {number} [exposureEV100=15] Exposure value; one stop higher halves light.
 * @param {number} [preExposure=1] Positive paired storage multiplier, independent of physical lux.
 * @returns {number} Multiplier compensating the fixed scene-color scale.
 * @throws {TypeError} EV or the resulting half-float-input/f32 operation is invalid.
 */
function getDisplayExposureMultiplier(exposureEV100 = 15, preExposure = 1): number {
  const multiplier = 2 ** -exposureEV100 / (1.2 * SCENE_COLOR_SCALE * preExposure);
  if (
    !Number.isFinite(exposureEV100) ||
    !Number.isFinite(preExposure) ||
    preExposure <= 0 ||
    !Number.isFinite(Math.fround(multiplier * 65504)) ||
    Math.fround(multiplier) <= 0
  ) {
    throw new TypeError('exposureEV100 exceeds the finite display range.');
  }
  return multiplier;
}

/** Selects a storage multiplier without changing physical light or displayed exposure.
 * @param {number} exposureEV100 Manual exposure, not an automatic metering result.
 * @param {number} maximumRadiance Conservative nonnegative linear scene radiance bound.
 * @returns {number} Positive f32 scale retaining half-float headroom for compositing.
 * @throws {TypeError|RangeError} Invalid bound or unrepresentable scale.
 */
function getScenePreExposure(exposureEV100: number, maximumRadiance: number): number {
  getDisplayExposureMultiplier(exposureEV100);
  if (!Number.isFinite(maximumRadiance) || maximumRadiance < 0) {
    throw new TypeError('Scene radiance bound must be finite and nonnegative.');
  }
  const desired = 2 ** (15 - exposureEV100);
  const limit = maximumRadiance === 0 ? desired : 32752 / (maximumRadiance * SCENE_COLOR_SCALE);
  const scale = Math.fround(Math.min(desired, limit));
  if (!Number.isFinite(scale) || scale <= 0) {
    throw new RangeError('Scene radiance cannot be represented with finite pre-exposure.');
  }
  getDisplayExposureMultiplier(exposureEV100, scale);
  return scale;
}

export { SCENE_COLOR_SCALE, getDisplayExposureMultiplier, getScenePreExposure, decodeSceneSrgb };
