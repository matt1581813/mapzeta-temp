// Derived from Unreal Engine 5.7.4. Copyright Epic Games, Inc. All Rights Reserved.
// Internal project/team build only; subject to the Unreal Engine EULA.
import { HdrConfiguration } from '../../../../../shared/postProcess/HdrConfiguration.js';
import type {
  UnrealHdrConfiguration,
  UnrealHdrExposure,
} from '../../../../../shared/postProcess/HdrTypes.js';

export type UnrealSdrParameterName =
  | 'filmA'
  | 'filmB'
  | 'whiteBalance'
  | 'ranges'
  | 'colorScale'
  | 'overlay'
  | 'polynomial'
  | `${'global' | 'shadows' | 'midtones' | 'highlights'}_${'saturation' | 'contrast' | 'gamma' | 'gain' | 'offset'}`;
/** Original27vec4/432byte ABI; grading vectors are immutable borrowed config data, other vectors belong to this derived value. */
export type UnrealSdrParameters = Readonly<Record<UnrealSdrParameterName, readonly number[]>>;
/** Immutable prepared controls: parameter identity changes only for a LUT dependency; exposure has its own independent scalar. */
export interface UnrealSdrSettingsSnapshot {
  readonly parameters: UnrealSdrParameters;
  readonly globalExposure: number;
  readonly usesPhysicalCamera: boolean;
}

const defaultConfiguration = new HdrConfiguration().getSnapshot().unreal;
export const unrealSdrParameterNames: readonly UnrealSdrParameterName[] = Object.freeze([
  'filmA',
  'filmB',
  'whiteBalance',
  'ranges',
  'colorScale',
  'overlay',
  'polynomial',
  'global_saturation',
  'global_contrast',
  'global_gamma',
  'global_gain',
  'global_offset',
  'shadows_saturation',
  'shadows_contrast',
  'shadows_gamma',
  'shadows_gain',
  'shadows_offset',
  'midtones_saturation',
  'midtones_contrast',
  'midtones_gamma',
  'midtones_gain',
  'midtones_offset',
  'highlights_saturation',
  'highlights_contrast',
  'highlights_gamma',
  'highlights_gain',
  'highlights_offset',
]);
export const unrealSdrUniforms = Object.freeze({
  members: Object.freeze(unrealSdrParameterNames.map((name) => Object.freeze({ name, type: 'vec4<f32>' }))),
});

/** Derive UE manual exposure at the configuration boundary, independently of input storage and LUT grading.
 * @param camera Already admitted manual-camera settings; shutterSpeed is reciprocal seconds, compensation is EV/stops, lensAttenuation uses UE's0.01 floor.
 * @returns Positive global radiance multiplier, preserving the original physical-camera and lens formula.
 * @throws RangeError when individually legal fields combine into an exposure not representable by the actual f32 uniform.
 */
export function getUnrealManualExposure(camera: UnrealHdrExposure): number {
  const ev100 = camera.physicalCamera
    ? Math.log2((camera.fStop * camera.fStop * camera.shutterSpeed * 100) / Math.max(1, camera.iso))
    : 0;
  const exposure = 2 ** camera.compensation / ((0.78 / Math.max(camera.lensAttenuation, 0.01)) * 2 ** ev100);
  // Scalar ranges alone cannot guarantee their product/quotient fits the GPU.
  // Derive and admit this result once on a real config edit, never in encode.
  if (!Number.isFinite(Math.fround(exposure)) || Math.fround(exposure) <= 0) {
    throw new RangeError('UE manual exposure must be positive finite f32.');
  }
  return exposure;
}

/** Configuration-time UE Film/grading derivation; no resources, frame scheduling or public-property polling. */
export class UnrealSdrSettings {
  private _configuration: UnrealHdrConfiguration;
  private _snapshot: UnrealSdrSettingsSnapshot;
  /**
   * @param configuration Complete admitted initial UE config; absent uses the original public defaults.
   * @throws Original derived-exposure range error.
   */
  constructor(configuration: UnrealHdrConfiguration = defaultConfiguration) {
    this._configuration = configuration;
    this._snapshot = Object.freeze({
      parameters: _parameters(configuration),
      globalExposure: getUnrealManualExposure(configuration.exposure),
      usesPhysicalCamera: configuration.exposure.physicalCamera,
    });
  }
  /** Preserve independent LUT and exposure identities while accepting one actual configuration mutation.
   * @param configuration Immutable data already validated by HdrConfiguration at its receiving boundary.
   * @param acceptExposure Optional receiving-owner check against the current Scene storage scale, before this derived configuration is committed.
   * @returns Whether the supplied UE configuration identity changed; equivalent groups remain shared by HdrConfiguration.
   * @throws Derived-exposure range error before replacing any prior configuration or parameter value.
   */
  update(
    configuration: UnrealHdrConfiguration,
    acceptExposure?: (value: number, usesPhysicalCamera?: boolean) => void
  ): boolean {
    const previous = this._configuration;
    if (configuration === previous) {
      acceptExposure?.(this._snapshot.globalExposure, this._snapshot.usesPhysicalCamera);
      return false;
    }
    const changed =
      previous.whiteBalance !== configuration.whiteBalance ||
      previous.film !== configuration.film ||
      previous.colorGrading !== configuration.colorGrading ||
      previous.gamut !== configuration.gamut ||
      previous.output !== configuration.output;
    const globalExposure =
      previous.exposure === configuration.exposure
        ? this._snapshot.globalExposure
        : getUnrealManualExposure(configuration.exposure);
    const usesPhysicalCamera = configuration.exposure.physicalCamera;
    acceptExposure?.(globalExposure, usesPhysicalCamera);
    const parameters = changed ? _parameters(configuration) : this._snapshot.parameters;
    this._snapshot = Object.freeze({ parameters, globalExposure, usesPhysicalCamera });
    this._configuration = configuration;
    return true;
  }
  /**
   * @returns Existing immutable prepared values; stable use creates no vectors or serialized comparison key.
   */
  get snapshot(): UnrealSdrSettingsSnapshot {
    return this._snapshot;
  }
}

/** Map the complete admitted UE fields into the exact original27vec4 order.
 * @param value Immutable white-balance/Film/grades/gamut/output config; exposure does not enter LUT generation.
 * @returns Owned frozen scalar vectors plus borrowed frozen grading vectors, in the original native-HLSL ABI order.
 * @private
 */
function _parameters(value: UnrealHdrConfiguration): UnrealSdrParameters {
  const film = value.film;
  const grading = value.colorGrading;
  const output = value.output;
  const white = value.whiteBalance;
  const g = grading.global;
  const s = grading.shadows;
  const m = grading.midtones;
  const h = grading.highlights;
  return Object.freeze({
    filmA: Object.freeze([film.slope, film.toe, film.shoulder, film.blackClip]),
    filmB: Object.freeze([
      film.whiteClip,
      value.gamut.blueCorrection,
      value.gamut.expandGamut,
      film.toneCurveAmount,
    ]),
    whiteBalance: Object.freeze([
      white.temperature,
      white.tint,
      white.temperatureWhiteBalance ? 1 : 0,
      2.2 / output.displayGamma,
    ]),
    ranges: Object.freeze([grading.shadowsMax, grading.highlightsMin, grading.highlightsMax, output.lutSize]),
    colorScale: Object.freeze([...output.colorScale, 0]),
    overlay: output.overlay,
    polynomial: Object.freeze([...output.polynomial, 0]),
    global_saturation: g.saturation,
    global_contrast: g.contrast,
    global_gamma: g.gamma,
    global_gain: g.gain,
    global_offset: g.offset,
    shadows_saturation: s.saturation,
    shadows_contrast: s.contrast,
    shadows_gamma: s.gamma,
    shadows_gain: s.gain,
    shadows_offset: s.offset,
    midtones_saturation: m.saturation,
    midtones_contrast: m.contrast,
    midtones_gamma: m.gamma,
    midtones_gain: m.gain,
    midtones_offset: m.offset,
    highlights_saturation: h.saturation,
    highlights_contrast: h.contrast,
    highlights_gamma: h.gamma,
    highlights_gain: h.gain,
    highlights_offset: h.offset,
  });
}
