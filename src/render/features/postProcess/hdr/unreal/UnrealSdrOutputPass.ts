// Derived from UE5.7.4 ColorLookupTable. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build; subject to the Unreal Engine EULA.
import { lightningDisplay } from '../../../weather/lightningDisplay.js';
import { PostProcessColorPass } from '../../PostProcessColorPass.js';
import type { WebGPUBackend } from '../../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../../gpu/SceneColorTarget.js';
import type { UnrealSdrLutSnapshot } from './UnrealSdrLutPass.js';
import code from './shaders/lutOutput.wgsl';
import { createTemporalDisplayOptions } from '../../../temporalReconstruction/TemporalDisplayResolve.js';
import type { TemporalDisplayInput } from '../../../temporalReconstruction/TemporalDisplayResolve.js';
const uniforms = Object.freeze({
  members: Object.freeze([Object.freeze({ name: 'exposure', type: 'vec4<f32>' })]),
});

/** Original packed-LUT trilinear output with one radiance exposure, blue-noise dither and one sRGB encoding; owns neither source, LUT nor dither table. */
export class UnrealSdrOutputPass extends PostProcessColorPass {
  private readonly _values: { exposure: number[] };
  private _hasValues = false;
  /**
   * @param backend Sole Scene GPU owner and actual UNORM presentation format.
   * @param source Borrowed premultiplied linear HDR input.
   * @param lut Borrowed prepared original RGB10A2 lattice.
   * @param dither Borrowed 64x64 blue-noise table.
   * @param signal Owning preparation cancellation.
   * @param _temporal Optional fixed history role;adds the original resolve before display within one physical MRT.
   * @throws TypeError for unsupported presentation encoding.
   */
  constructor(
    backend: WebGPUBackend,
    source: Pick<SceneColorSnapshot, 'view'>,
    lut: UnrealSdrLutSnapshot,
    dither: GPUTextureView,
    signal?: AbortSignal,
    private readonly _temporal?: TemporalDisplayInput,
    emission?: GPUTextureView
  ) {
    if (backend.format !== 'rgba8unorm' && backend.format !== 'bgra8unorm') {
      throw new TypeError('Internal UE SDR output requires UNORM presentation.');
    }
    const values = { exposure: [1, 0, 0, 0] };
    const options = {
      shaderId: 'mapzeta/hdr/unreal/lutOutput',
      label: 'Internal UE SDR LUT display',
      code,
      colorFormat: backend.format,
      uniforms,
      values,
      sourceViews: [source.view, lut.view, dither],
      signal,
    };
    super(
      backend,
      lightningDisplay(
        _temporal === undefined ? options : createTemporalDisplayOptions(options, _temporal, 'unreal'),
        emission,
        _temporal !== undefined
      )
    );
    this._values = values;
  }
  /** Apply already derived global exposure/storage compensation and the original LUT transform.
   * Modification:Codex,2026-11-09;optional fixed temporal inputs share this output pass while retaining untouched linear color/depth history.
   * @param encoder Original active Scene encoder.
   * @param output Distinct actual current presentation/output view; borrowed only during encoding.
   * @param multiplier Configuration-time globalExposure/(storageScale*preExposure), already admitted by the owner.
   * @param ditherOffset Per-frame blue-noise offset in [0,1); it changes every frame, so each frame rewrites the 16-byte parameter slot in place.
   * @returns No value; no resource creation.
   * @throws Actual base preparation/owner/native error; the caller settles the real frame transaction.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPURenderPassColorAttachment['view'],
    multiplier: number,
    ditherOffset: number,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    const exposure = this._values.exposure;
    const changed = !this._hasValues || exposure[0] !== multiplier || exposure[1] !== ditherOffset;
    if (changed) {
      this._hasValues = false;
      exposure[0] = multiplier;
      exposure[1] = ditherOffset;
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
    this._hasValues = true;
  }
}
