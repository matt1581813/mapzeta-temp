import { Matrix4, Cartesian3 } from '@cesium/core';
import { PostProcessColorPass } from '../postProcess/PostProcessColorPass.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { HomogeneousVolumeConfiguration } from '../../../shared/volume/HomogeneousVolume.js';
import type { NaturalLightSnapshot } from '../environment/lighting/NaturalLightingState.js';
import type { CesiumHdrSettingsSnapshot } from '../postProcess/hdr/CesiumHdrSettings.js';
import { decodeSceneSrgb, SCENE_COLOR_SCALE } from '../../../shared/color/SceneColorEncoding.js';
import { encodePositionHighLow } from '../../gpu/coordinates/encodePositionHighLow.js';
import depthCode from '../../gpu/shaderLibrary/sceneDepthReconstruction.wgsl';
import code from './shaders/homogeneousVolume.wgsl';

/** Bounded native ABI; arrays are allocated once and updated in place. */
const uniforms = {
  members: [
    { name: 'inverseProjection', type: 'mat4x4<f32>' },
    { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
    { name: 'cameraHigh', type: 'vec4<f32>' },
    { name: 'cameraLow', type: 'vec4<f32>' },
    { name: 'viewport', type: 'vec4<f32>' },
    { name: 'illumination', type: 'vec4<f32>' },
    { name: 'background', type: 'vec4<f32>' },
    { name: 'inverseModels', type: { kind: 'array' as const, elementType: 'mat4x4<f32>', length: 4 } },
    { name: 'anchorHigh', type: { kind: 'array' as const, elementType: 'vec4<f32>', length: 4 } },
    { name: 'anchorLow', type: { kind: 'array' as const, elementType: 'vec4<f32>', length: 4 } },
    { name: 'boxExtinction', type: { kind: 'array' as const, elementType: 'vec4<f32>', length: 4 } },
    { name: 'albedo', type: { kind: 'array' as const, elementType: 'vec4<f32>', length: 4 } },
  ],
};

/** Scene-owned analytic medium compositor. No independent encoder, clock or submission. */
export class HomogeneousVolumePass extends PostProcessColorPass {
  private readonly _values: ReturnType<typeof _values>;
  private _dirty = true;
  private _view = -1;
  private _projection = -1;
  private _light: NaturalLightSnapshot | undefined;
  private _scale = -1;
  private _settings: CesiumHdrSettingsSnapshot | undefined;
  private readonly _background = [NaN, NaN, NaN, NaN];

  /** Prepare a real depth-aware consumer over the ordinary HDR and opaque coverage attachments.
   * @param backend Sole Scene native owner.
   * @param source Borrowed common FP32 HDR input.
   * @param coverage Real opaque color alpha, cleared to zero independently of the display background.
   * @param depth Real same-frame Reverse-Z attachment, including finite orthographic far=0.
   * @param volumes Already admitted immutable media.
   * @param signal Owning environment candidate cancellation.
   * @throws Actual native preparation errors through prepare(); placement was admitted at configuration.
   */
  constructor(
    backend: WebGPUBackend,
    source: SceneColorSnapshot,
    coverage: SceneColorSnapshot,
    depth: SceneDepthSnapshot,
    volumes: readonly HomogeneousVolumeConfiguration[],
    signal: AbortSignal
  ) {
    const values = _values(source.width, source.height);
    super(backend, {
      shaderId: 'mapzeta/volume/homogeneous',
      label: 'Homogeneous volume integration',
      code: depthCode + '\n' + code,
      colorFormat: 'rgba32float',
      uniforms,
      values,
      sourceViews: [source.view, coverage.view],
      depthView: depth.view,
      signal,
    });
    this._values = values;
    this.configure(volumes);
  }

  /** Update admitted medium values at an actual environment change; preserve native resources.
   * @param volumes Current bounded configurations, including hidden media.
   * @returns No value; captures affine transforms and high/low ECEF anchors once.
   * @throws No validation error; the receiving boundary proved invertibility and representation.
   */
  configure(volumes: readonly HomogeneousVolumeConfiguration[]): void {
    const v = this._values;
    v.viewport[3] = volumes.length;
    for (let i = 0; i < volumes.length; i++) {
      const volume = volumes[i]!;
      const matrix = Matrix4.fromArray(Array.from(volume.modelMatrix));
      encodePositionHighLow(matrix[12]!, matrix[13]!, matrix[14]!, v.anchorHigh[i]!, v.anchorLow[i]!);
      Matrix4.setTranslation(matrix, Cartesian3.ZERO, matrix);
      Matrix4.inverse(matrix, matrix);
      for (let j = 0; j < 16; j++) {
        v.inverseModels[i]![j] = matrix[j]!;
      }
      for (let j = 0; j < 3; j++) {
        v.boxExtinction[i]![j] = volume.dimensions[j]! * 0.5;
        v.albedo[i]![j] = volume.scatteringAlbedo[j]!;
      }
      v.boxExtinction[i]![3] = volume.show ? volume.extinctionPerMeter : 0;
    }
    this._dirty = true;
  }

  /** Consume actual current Camera/light data without snapshots or parameter normalization.
   * @param encoder Existing Scene encoder after opaque depth and HDR composition.
   * @param output Distinct retained FP32 target.
   * @param view Same-frame Camera containers; no reference becomes history.
   * @param light Prepared physical direct illumination; the first slice uses unshadowed isotropic scattering.
   * @param exposure Already derived Scene storage compensation.
   * @param background Actual Scene background color.
   * @param settings Admitted Cesium/UE profile for background interpretation.
   * @returns No value; unchanged frames skip packing and upload.
   * @throws Actual encoding errors; dirty values survive failed native encoding.
   */
  encode(
    encoder: GPUCommandEncoder,
    output: GPUTextureView,
    view: FrameView,
    light: NaturalLightSnapshot,
    exposure: number,
    background: GPUColorDict,
    settings: CesiumHdrSettingsSnapshot
  ): void {
    const v = this._values;
    if (this._view !== view.viewRevision || this._projection !== view.projectionRevision) {
      for (let i = 0; i < 16; i++) {
        v.inverseProjection[i] = view.inverseProjection[i]!;
        v.inverseViewRotation[i] = view.inverseViewMatrix[i]!;
      }
      v.inverseViewRotation[12] = v.inverseViewRotation[13] = v.inverseViewRotation[14] = 0;
      for (let i = 0; i < 3; i++) {
        v.cameraHigh[i] = view.positionHigh[i]!;
        v.cameraLow[i] = view.positionLow[i]!;
      }
      v.viewport[2] = view.depthConvention === 'reverse-z-finite-orthographic' ? 1 : 0;
      this._view = view.viewRevision;
      this._projection = view.projectionRevision;
      this._dirty = true;
    }
    const scale = SCENE_COLOR_SCALE * exposure;
    const old = this._background;
    if (
      this._light !== light ||
      this._scale !== scale ||
      this._settings !== settings ||
      old[0] !== background.r ||
      old[1] !== background.g ||
      old[2] !== background.b ||
      old[3] !== background.a
    ) {
      for (let i = 0; i < 3; i++) {
        v.illumination[i] =
          ((light.illuminanceLux * light.color[i]! + light.moonIlluminanceLux * light.moonColor[i]!) *
            scale) /
          (4 * Math.PI);
      }
      old[0] = background.r;
      old[1] = background.g;
      old[2] = background.b;
      old[3] = background.a;
      for (let i = 0; i < 3; i++) {
        v.background[i] =
          (settings.unreal
            ? decodeSceneSrgb(old[i]!) * scale
            : old[i]! ** settings.configuration.cesium.gamma) * background.a;
      }
      v.background[3] = background.a;
      this._light = light;
      this._scale = scale;
      this._settings = settings;
      this._dirty = true;
    }
    this.encodePrepared(encoder, output, this._dirty);
    this._dirty = false;
  }
}

/**
 * @private Allocate the bounded parameter containers only at resource creation.
 * @param width Actual drawing-buffer width.
 * @param height Actual drawing-buffer height.
 * @returns Stable vectors and four affine/medium records, never recreated per frame.
 * @throws Allocation error.
 */
function _values(width: number, height: number) {
  return {
    inverseProjection: new Array<number>(16).fill(0),
    inverseViewRotation: new Array<number>(16).fill(0),
    cameraHigh: [0, 0, 0, 0],
    cameraLow: [0, 0, 0, 0],
    viewport: [width, height, 0, 0],
    illumination: [0, 0, 0, 0],
    background: [0, 0, 0, 0],
    inverseModels: Array.from({ length: 4 }, () => new Array<number>(16).fill(0)),
    anchorHigh: Array.from({ length: 4 }, () => [0, 0, 0, 0]),
    anchorLow: Array.from({ length: 4 }, () => [0, 0, 0, 0]),
    boxExtinction: Array.from({ length: 4 }, () => [0, 0, 0, 0]),
    albedo: Array.from({ length: 4 }, () => [0, 0, 0, 0]),
  };
}
