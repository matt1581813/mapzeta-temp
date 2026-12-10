// Original non-atmospheric linear HDR composition, adapted from accepted Cesium (Apache-2.0).
import { PostProcessColorPass } from '../PostProcessColorPass.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import { getDisplayExposureMultiplier } from '../../../../shared/color/SceneColorEncoding.js';
import sceneCode from './shaders/hdrSceneComposite.wgsl';
import celestialCode from './shaders/hdrCelestialComposite.wgsl';

/** Configuration-time storage compensation; these are actual paired storage scales, not physical light intensities. */
export interface HdrCompositePhotometry {
  /** Captured manual EV100 controlling physical-radiance inputs. */
  readonly exposureEV100: number;
  /** Positive surface storage multiplier paired with the shared fixed SCENE_COLOR_SCALE. */
  readonly sourceScale: number;
  /** Default1; independent positive solar storage multiplier, consumed only when body inputs exist. */
  readonly sunScale?: number;
  /** Default1; independent positive lunar storage multiplier, consumed only when body inputs exist. */
  readonly moonScale?: number;
  /** Defaultfalse physical input; true selects original display-referred/nominal-unlit semantics. */
  readonly unlit?: boolean;
  /** Defaultfalse compatibility embedding; true retains native nominal-unlit and actual partial coverage. */
  readonly nativeHdr?: boolean;
}
/** Complete borrowed body pair; an owning ordinary record supplies real zero layers for omitted body instances when it needs this variant. */
export interface HdrCompositeCelestial {
  readonly sun: SceneColorSnapshot;
  readonly moon: SceneColorSnapshot;
}
export const hdrCompositeUniforms = Object.freeze({
  members: Object.freeze([Object.freeze({ name: 'exposure', type: 'vec4<f32>' })]),
});

/** Composes independently stored inputs into common FP32 scene-linear color without white balance, tone mapping or output encoding. */
export class HdrCompositeConsumer extends PostProcessColorPass {
  private readonly _values: { exposure: number[] };
  private readonly _sourceFormat: SceneColorSnapshot['format'];
  private readonly _celestial: boolean;
  private _dirty = true;
  /**
   * @param backend Sole Scene GPU/cache owner.
   * @param source Actual borrowed surface color.
   * @param photometry Captured manual EV/storage/input mode.
   * @param celestial Complete optional actual body pair.
   * @param signal Local native preparation cancellation.
   * @throws Original exposure/storage errors before any GPU preparation.
   */
  constructor(
    backend: WebGPUBackend,
    source: SceneColorSnapshot,
    photometry: HdrCompositePhotometry,
    celestial?: HdrCompositeCelestial,
    signal?: AbortSignal
  ) {
    const values = { exposure: [0, 0, 0, 0] };
    super(backend, {
      shaderId: 'mapzeta/hdr/composite/' + (celestial === undefined ? 'scene' : 'celestial'),
      label: 'Cesium HDR scene composition',
      code: celestial === undefined ? sceneCode : celestialCode,
      colorFormat: 'rgba32float',
      uniforms: hdrCompositeUniforms,
      values,
      sourceViews:
        celestial === undefined ? [source.view] : [source.view, celestial.sun.view, celestial.moon.view],
      signal,
    });
    this._values = values;
    this._sourceFormat = source.format;
    this._celestial = celestial !== undefined;
    this.configurePhotometry(photometry);
  }
  /** Resolve the original independent storage/exposure conversion at an actual control/source change, never a stable-frame poll.
   * @param photometry Admitted configuration values and the scales paired with this exact surface/body generation.
   * @returns Whether the fixed shader vector changed; unchanged state retains any pending dirty write after a failed encode.
   * @throws Original finite-display-range error before replacing any private parameter value.
   */
  configurePhotometry(photometry: HdrCompositePhotometry): boolean {
    const x = getDisplayExposureMultiplier(photometry.exposureEV100, photometry.sourceScale);
    const y = this._celestial
      ? getDisplayExposureMultiplier(photometry.exposureEV100, photometry.sunScale ?? 1)
      : 0;
    const z = this._celestial
      ? getDisplayExposureMultiplier(photometry.exposureEV100, photometry.moonScale ?? 1)
      : 0;
    const w = photometry.unlit
      ? (this._sourceFormat === 'rgba16float' ? 1 : 2) + (photometry.nativeHdr ? 2 : 0)
      : photometry.nativeHdr
        ? 5
        : 0;
    const v = this._values.exposure;
    if (v[0] === x && v[1] === y && v[2] === z && v[3] === w) {
      return false;
    }
    v[0] = x;
    v[1] = y;
    v[2] = z;
    v[3] = w;
    this._dirty = true;
    return true;
  }
  /** Consume independently prepared Scene/body storage compensation at its actual owner notification.
   * @param source Already derived surface exposure multiplier.
   * @param sun Already derived multiplier paired with the current solar storage.
   * @param moon Already derived multiplier paired with the current lunar storage.
   * @returns No value; preserves the prepared nominal/physical input mode and never validates EV in frame execution.
   */
  setPreparedExposure(source: number, sun: number, moon: number): void {
    const values = this._values.exposure;
    const y = this._celestial ? sun : 0;
    const z = this._celestial ? moon : 0;
    if (values[0] === source && values[1] === y && values[2] === z) {
      return;
    }
    values[0] = source;
    values[1] = y;
    values[2] = z;
    this._dirty = true;
  }
  /**
   * @param encoder Original active Scene encoder.
   * @param output Distinct complete FP32 HDR destination.
   * @returns No value; stable encoding does not derive/validate photometry, allocate or submit.
   * @throws Original owner/uniform/native error, retaining dirty parameters when encoding fails.
   */
  encode(encoder: GPUCommandEncoder, output: GPUTextureView): void {
    this.encodePrepared(encoder, output, this._dirty);
    this._dirty = false;
  }
}
