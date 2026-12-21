// Original independent Cesium/compatibility display consumer (Apache-2.0).
import { lightningDisplay } from '../../weather/lightningDisplay.js';
import { PostProcessColorPass } from '../PostProcessColorPass.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { CesiumHdrSettingsSnapshot } from './CesiumHdrSettings.js';
import code from './shaders/hdrDisplay.wgsl';
import { createTemporalDisplayOptions } from '../../temporalReconstruction/TemporalDisplayResolve.js';
import type { TemporalDisplayInput } from '../../temporalReconstruction/TemporalDisplayResolve.js';

/** Original64-byte shader ABI, prepared once with the actual program. */
export const hdrDisplayUniforms = Object.freeze({
  members: Object.freeze([
    Object.freeze({ name: 'colorBalance', type: 'vec4<f32>' }),
    Object.freeze({ name: 'options', type: 'vec4<f32>' }),
    Object.freeze({ name: 'exposureGamma', type: 'vec4<f32>' }),
    Object.freeze({ name: 'white', type: 'vec4<f32>' }),
  ]),
});
/** Borrowed artistic controls from the actual prepared atmosphere frame, never current requested configuration. */
export interface HdrDisplayAtmosphere {
  readonly colorBalance: readonly number[];
  readonly displayOptions: readonly number[];
}
const identityBalance = Object.freeze([1, 1, 1, 1]);

/** One original display/output pass over an independently completed common HDR input; owns no environment, history or submission. */
export class HdrDisplayConsumer extends PostProcessColorPass {
  private readonly _values: {
    colorBalance: number[];
    options: number[];
    exposureGamma: number[];
    white: number[];
  };
  private _hasValues = false;
  private _cesium: CesiumHdrSettingsSnapshot | undefined;
  /**
   * @param backend Sole Scene native owner and UNORM presentation format.
   * @param source Actual borrowed premultiplied common HDR color.
   * @param signal Local preparation cancellation.
   * @param _temporal Fixed five-input history role;when present,the existing display writes both linear histories and canvas in one MRT.
   * @throws TypeError for an unsupported sRGB/float presentation format.
   */
  constructor(
    backend: WebGPUBackend,
    source: Pick<SceneColorSnapshot, 'view'>,
    signal?: AbortSignal,
    private readonly _temporal?: TemporalDisplayInput,
    emission?: GPUTextureView
  ) {
    if (backend.format !== 'rgba8unorm' && backend.format !== 'bgra8unorm') {
      throw new TypeError('HDR display requires a non-sRGB UNORM presentation view.');
    }
    const values = {
      colorBalance: [1, 1, 1, 1],
      options: [1, 0, 0, 0],
      exposureGamma: [1, 1 / 2.2, 0, 0],
      white: [1, 1, 1, 0],
    };
    const options = {
      shaderId: 'mapzeta/hdr/display',
      label: 'Cesium HDR display transform and output encoding',
      code,
      colorFormat: backend.format,
      uniforms: hdrDisplayUniforms,
      values,
      sourceViews: [source.view],
      signal,
    };
    super(
      backend,
      lightningDisplay(
        _temporal === undefined ? options : createTemporalDisplayOptions(options, _temporal, 'cesium'),
        emission,
        _temporal !== undefined
      )
    );
    this._values = values;
  }
  /** Apply native Cesium exposure/tone/inverse-gamma, or the original separate compatibility display controls.
   * 修改信息：Codex，2026-10-30 — invalidate parameter-cache knowledge before mutation so aborted B encoding cannot make a later A reuse B bytes.
   * Modification:Codex,2026-11-09;an explicitly prepared temporal role writes unchanged linear histories and this display in one physical MRT.
   * @param encoder Original active Scene encoder.
   * @param output Actual distinct current UNORM output, never retained after the synchronous native pass.
   * @param atmosphere Current prepared artistic balance/saturation/contrast loan; absent means original neutral compatibility controls.
   * @param cesium Already validated immutable native setting; UE/disabled does not select a Cesium tone operator.
   * @returns No value;stable display-only frames skip packing;an explicit temporal role also packs its current raster block,without allocating native objects.
   * @throws Actual unprepared/retired, uniform-transaction or native pass failure.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPURenderPassColorAttachment['view'],
    atmosphere?: HdrDisplayAtmosphere,
    cesium?: CesiumHdrSettingsSnapshot,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    const balance = atmosphere?.colorBalance ?? identityBalance;
    const contrast = atmosphere?.displayOptions[0] ?? 1;
    const enabled = atmosphere === undefined ? 0 : 1;
    const v = this._values;
    const old = v.colorBalance;
    const changed =
      !this._hasValues ||
      old[0] !== balance[0] ||
      old[1] !== balance[1] ||
      old[2] !== balance[2] ||
      old[3] !== balance[3] ||
      v.options[0] !== contrast ||
      v.options[1] !== enabled ||
      this._cesium !== cesium;
    if (changed) {
      // A native pass can fail after these private vectors and the uniform page already contain B. Keep the old A cache invalid until encoding succeeds, so restoring A rewrites its complete bytes.
      this._hasValues = false;
      for (let index = 0; index < 4; index++) {
        old[index] = balance[index]!;
      }
      v.options[0] = contrast;
      v.options[1] = enabled;
      v.options[2] = cesium?.enabled ? 1 : 0;
      if (cesium?.enabled) {
        v.options[3] = cesium.operator;
        v.exposureGamma[0] = cesium.exposure;
        v.exposureGamma[1] = 1 / cesium.gamma;
        v.exposureGamma[2] = cesium.configuration.cesium.daylightGrade ?? 0;
        for (let index = 0; index < 3; index++) {
          v.white[index] = cesium.white[index]!;
        }
      }
    }
    this.encodePrepared(
      encoder,
      this._temporal?.output.color.view ?? output,
      changed || this._temporal !== undefined,
      this._temporal?.output.depth.view,
      this._temporal === undefined ? undefined : output,
      undefined,
      timestampWrites
    );
    if (changed) {
      this._cesium = cesium;
      this._hasValues = true;
    }
  }
}
