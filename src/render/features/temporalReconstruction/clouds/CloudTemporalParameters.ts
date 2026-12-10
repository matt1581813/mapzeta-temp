import type { CloudFrameCoordinates } from '../../volume/clouds/CloudFrameCoordinates.js';
import { cloudTemporalOffset } from '../../volume/clouds/CloudBayerSampling.js';
import type { CloudTemporalHistory } from './CloudTemporalHistory.js';
import type { CloudParameters } from '../../volume/clouds/CloudParameters.js';
import { CLOUD_MAX_RAY_DISTANCE } from '../../volume/clouds/CloudRayLimits.js';

export interface CloudTemporalConfiguration {
  readonly maxReprojectionErrorPixels: number;
  readonly varianceGamma: number;
}
/** The fork's RGB AABB gamma also bounds independent complete-ray Alpha moments.
 * Representative cloud depths are tested by their full-resolution pixel reprojection error.
 */
export const cloudTemporalDefaults: CloudTemporalConfiguration = Object.freeze({
  maxReprojectionErrorPixels: 1,
  varianceGamma: 2,
});
export const cloudTemporalUniforms = {
  members: [
    { name: 'inverseProjection', type: 'mat4x4<f32>' },
    { name: 'inverseRotation', type: 'mat4x4<f32>' },
    { name: 'previousRotation', type: 'mat4x4<f32>' },
    { name: 'previousProjection', type: 'mat4x4<f32>' },
    { name: 'cameraHighDelta', type: 'vec4<f32>' },
    { name: 'cameraLowDelta', type: 'vec4<f32>' },
    { name: 'mapping', type: 'vec4<f32>' },
    { name: 'extentPhase', type: 'vec4<f32>' },
    { name: 'rejection', type: 'vec4<f32>' },
    { name: 'observerHigh', type: 'vec4<f32>' },
    { name: 'observerLow', type: 'vec4<f32>' },
    { name: 'mappingHigh', type: 'vec4<f32>' },
    { name: 'mappingLow', type: 'vec4<f32>' },
    { name: 'shell', type: 'vec4<f32>' },
    { name: 'currentProjection', type: 'mat4x4<f32>' },
    { name: 'jitter', type: 'vec4<f32>' },
  ],
};

/** Retained 496-byte resolve values; high/low camera and B lanes remain separate. */
export class CloudTemporalParameters {
  readonly values = {
    inverseProjection: new Float64Array(16),
    inverseRotation: new Float64Array(16),
    previousRotation: new Float64Array(16),
    previousProjection: new Float64Array(16),
    cameraHighDelta: new Float64Array(4),
    cameraLowDelta: new Float64Array(4),
    mapping: new Float64Array(4),
    extentPhase: new Float64Array(4),
    // The fourth lane caps the quantized confidence: at most seven old weights plus one real fresh ray.
    rejection: new Float64Array([0, 0, 0, 8]),
    observerHigh: new Float64Array(4),
    observerLow: new Float64Array(4),
    mappingHigh: new Float64Array(4),
    mappingLow: new Float64Array(4),
    shell: new Float64Array(4),
    currentProjection: new Float64Array(16),
    // Current XY / accepted previous ZW, in top-left UV. Raster depth stays jittered;
    // resolved cloud history lives on the stable display pixel grid.
    jitter: new Float64Array(4),
  };
  /** Validate private configuration once at creation.
   * @param history Numeric/texture owner.
   * @param configuration Full-resolution reprojection error in pixels and RGB gamma.
   * @throws RangeError Nonfinite or negative external controls.
   */
  constructor(
    private readonly _history: CloudTemporalHistory,
    private readonly _configuration: CloudTemporalConfiguration
  ) {
    for (const value of [_configuration.maxReprojectionErrorPixels, _configuration.varianceGamma]) {
      if (!Number.isFinite(value) || value < 0) {
        throw new RangeError('Cloud temporal controls must be finite nonnegative values.');
      }
    }
  }
  /** Capture only changed frame values into stable containers for both pre-created native roles.
   * @param coordinates Actual Scene mapped-coordinate state updated by beginFrame.
   * @param density Current admitted shell configuration, borrowed from Scene.
   * @returns No value; no snapshots or resource allocation.
   */
  update(
    coordinates: CloudFrameCoordinates,
    density: CloudParameters,
    shell?: Pick<CloudParameters, 'minimumHeight' | 'maximumHeight'>
  ): void {
    const h = this._history;
    const c = h.currentCamera;
    const p = h.valid ? h.previousCamera : c;
    const v = this.values;
    const configuration = this._configuration;
    v.inverseProjection.set(c.inverseProjection);
    v.inverseRotation.set(c.inverseRotation);
    v.previousRotation.set(p.rotation);
    v.previousProjection.set(p.projection);
    v.currentProjection.set(c.projection);
    v.jitter.set(c.jitter, 0);
    v.jitter.set(p.jitter, 2);
    for (let i = 0; i < 3; i++) {
      v.cameraHighDelta[i] = c.high[i]! - p.high[i]!;
      v.cameraLowDelta[i] = c.low[i]! - p.low[i]!;
      v.mapping[i] = coordinates.packed[i]! + coordinates.packed[32 + i]!;
    }
    for (let i = 0; i < 3; i++) {
      v.observerHigh[i] = coordinates.packed[4 + i]!;
      v.observerLow[i] = coordinates.packed[8 + i]!;
      v.mappingHigh[i] = coordinates.packed[i]!;
      v.mappingLow[i] = coordinates.packed[32 + i]!;
    }
    // Density ABI row18.x/y are the admitted minimum/maximum cloud shell heights.
    v.observerHigh[3] = coordinates.packed[3]!;
    v.observerLow[3] = coordinates.packed[35]!;
    v.shell[0] = shell?.minimumHeight ?? density.packed[72]!;
    v.shell[1] = shell?.maximumHeight ?? density.packed[73]!;
    v.shell[2] = CLOUD_MAX_RAY_DISTANCE;
    v.cameraHighDelta[3] = h.orthographic ? 1 : 0;
    v.mapping[3] = h.valid ? 1 : 0;
    const offset = cloudTemporalOffset(h.phase);
    v.extentPhase[0] = h.width;
    v.extentPhase[1] = h.height;
    v.extentPhase[2] = offset[0];
    v.extentPhase[3] = offset[1];
    v.rejection[0] = configuration.maxReprojectionErrorPixels;
    v.rejection[2] = configuration.varianceGamma;
  }
}
