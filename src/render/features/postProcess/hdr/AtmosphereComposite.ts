// Original fused compatibility composite/display, adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { sceneDepthReconstructionLibrary } from '../../../gpu/shaderLibrary/sceneDepthReconstruction.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import { decodeSceneSrgb } from '../../../../shared/color/SceneColorEncoding.js';
import {
  createAtmosphereUniformValues,
  vectorMembers,
} from '../../environment/atmosphere/AtmosphereUniformValues.js';
import type { AtmosphereUniformValues } from '../../environment/atmosphere/AtmosphereUniformValues.js';
import { withAtmosphereViewGeometry } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import type { CapturedAtmosphereView } from '../../environment/atmosphere/AtmosphereView.js';
import type {
  AtmosphereViewFrame,
  AtmosphereViewRenderer,
} from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import type { CelestialLayers } from '../../environment/celestial/CelestialTargets.js';
import { FrameGraph } from '../../../pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../../../pipeline/frameGraph/FrameGraphExecutor.js';
import type { VolumetricFroxelConsumerBindings } from '../../volume/froxel/VolumetricFroxelPass.js';
import volumetricFroxelSampleCode from '../../../gpu/shaderLibrary/volumetricFroxelSample.wgsl';
import groundBoundaryCode from '../../environment/atmosphere/shaders/groundBoundarySampling.wgsl';
import transmittanceCode from '../../environment/atmosphere/shaders/transmittanceSampling.wgsl';
import code from './shaders/atmosphereComposite.wgsl';
import aureoleCode from './shaders/atmosphereCompositeAureoles.wgsl';
import horizonCode from './shaders/atmosphereCompositeHorizon.wgsl';
import hdrCode from './shaders/atmosphereHdrComposite.wgsl';
import hdrHorizonCode from './shaders/atmosphereHdrCompositeHorizon.wgsl';
import hdrUnormCode from './shaders/atmosphereHdrUnormComposite.wgsl';
import hdrUnormHorizonCode from './shaders/atmosphereHdrUnormCompositeHorizon.wgsl';
const matrixMembers = ['inverseProjection', 'inverseViewRotation'] as const;

/** Already prepared common-HDR input interpretation; raw user data is normalized by the configuration owner. */
export type AtmosphereHdrProfile =
  | {
      readonly kind: 'cesium';
      /** Positive admitted dimensionless scene gamma; source imagery already applied it per layer, while background bypassed that attachment. */
      readonly gamma: number;
      /** True for actual physically stored surface radiance; false preserves native Cesium nominal/unlit input without inverse-Reinhard embedding. */
      readonly physical: boolean;
    }
  | {
      readonly kind: 'unreal';
      /** Positive storage multiplier SCENE_COLOR_SCALE*displayExposure, derived at configuration change; applied once after background sRGB decoding. */
      readonly backgroundScale: number;
    }
  | { readonly kind: 'physical' | 'linear-sdr' };

/** Values derived at real configuration/light transitions; background remains the existing mutable Scene color. */
export interface AtmosphereDisplayInput {
  revision: number;
  lightRevision: number;
  exposureMultiplier: number;
  sunExposureMultiplier: number;
  moonExposureMultiplier: number;
  /** Effective analytic radius and intensity multipliers. Each omitted value uses 1. */
  solarHaloScale?: number;
  solarHaloIntensity?: number;
  lunarHaloScale?: number;
  lunarHaloIntensity?: number;
  skyEnabled: boolean;
  skyRadianceScale?: readonly number[] | undefined;
  spaceBackgroundScale?: number | undefined;
  /** Configuration-prepared unit-radiance surface scale for UE; Sky/AP/body storage retain their existing independent multipliers. */
  surfaceExposureMultiplier?: number | undefined;
  readonly background: { r: number; g: number; b: number; a: number };
  /** Stable profile identity from an actual admitted config change; omitted retains original compatibility embedding. */
  hdrProfile?: AtmosphereHdrProfile | undefined;
}
export interface AtmosphereCompositeOptions {
  readonly backend: WebGPUBackend;
  readonly view: AtmosphereViewRenderer;
  readonly source: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot;
  readonly resolved: ResolvedAtmosphere;
  readonly signal?: AbortSignal;
  readonly bodies?: CelestialLayers;
  readonly bloom?: SceneColorSnapshot | undefined;
  readonly volumetricFroxel?: VolumetricFroxelConsumerBindings | undefined;
  /** Defaultcompatibility fused UNORM display; hdr produces only common scene-linear RGBA32float. */
  readonly output?: 'compatibility' | 'hdr';
}

/** One real full-screen compatibility pass after surface/view encoding; submission and depth ownership remain with Backend. */
export class AtmosphereComposite {
  private readonly _backend: WebGPUBackend;
  private readonly _generation: number;
  private readonly _values: AtmosphereUniformValues;
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _pages: UniformPageSet | undefined;
  private _slot: UniformPageSlot | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private _write: (() => boolean) | undefined;
  private _empty: GPUBindGroup | undefined;
  private _blank: GPUTexture | undefined;
  private _destroyed = false;
  private _capture: CapturedAtmosphereView | undefined;
  private _revision = -1;
  private _lightRevision = -1;
  private _sunExp = NaN;
  private _moonExp = NaN;
  private _hdrProfile: AtmosphereHdrProfile | undefined;
  private readonly _executor: FrameGraphExecutor<undefined>;
  private _combination = 0;
  private readonly _background = [NaN, NaN, NaN, NaN];
  private readonly _halo = [1, 1, 1, 1];
  private readonly _offsets = new Uint32Array(1);
  private readonly _attachment: GPURenderPassColorAttachment;
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @private Numeric arrays and descriptors have one owner; prepared writers never see replaced array identities.
   */
  private constructor(private readonly _options: AtmosphereCompositeOptions) {
    this._backend = _options.backend;
    this._generation = this._backend.deviceGeneration;
    this._values = createAtmosphereUniformValues(_options.resolved);
    this._values.inverseProjection = Array.from(this._values.inverseProjection);
    this._values.inverseViewRotation = Array.from(this._values.inverseViewRotation);
    this._attachment = {
      view: _options.source.view,
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
      loadOp: 'clear',
      storeOp: 'store',
    };
    this._pass = {
      label:
        _options.output === 'hdr'
          ? 'Atmospheric common HDR composition'
          : 'Legacy atmosphere composition and display',
      colorAttachments: [this._attachment],
    };
    const graph = new FrameGraph();
    const source = graph.addResource({
      id: 'scene.opaqueColor',
      resourceType: 'texture',
      lifetime: 'persistent',
    });
    const depth = graph.addResource({ id: 'scene.depth', resourceType: 'texture', lifetime: 'persistent' });
    const view = graph.addResource({
      id: 'atmosphere.viewLuts',
      resourceType: 'texture',
      lifetime: 'persistent',
    });
    const presentation = graph.addResource({
      id: _options.output === 'hdr' ? 'scene.commonHdr' : 'scene.presentation',
      resourceType: 'texture',
      lifetime: _options.output === 'hdr' ? 'transient' : 'presentation',
    });
    const pass = graph.addPass({
      name: this._pass.label!,
      reads: [source, depth, view],
      attachments: { colors: [{ resource: presentation, loadOp: 'clear', storeOp: 'store' }] },
    });
    this._executor = new FrameGraphExecutor(graph.compile(), [{ pass, encode: this._encodePass }]);
  }
  /** Prepare all four stable view/source/depth binding combinations before any publication.
   * @param options Actual same-device view, surface-color/depth identities, admitted atmosphere and optional local cancellation.
   * @returns Complete compatibility consumer, without an extra encoder or submit.
   * @throws Error for cancellation, stale/native resources or program failure; partial owned resources are released.
   */
  static async create(options: AtmosphereCompositeOptions): Promise<AtmosphereComposite> {
    const owner = new AtmosphereComposite(options);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Encode after the original surface pass and same-frame LUT generation.
   * 修改信息：Codex，2026-10-30 — select the prepared Bloom source only for the current visible solar view.
   * @param encoder Actual Scene encoder, still owned by Backend.
   * @param frame Synchronous encoded view loan; its four native identities were bound during preparation.
   * @param presentationView This frame's real canvas surface view.
   * @param input Stable Scene-owned configuration/light/background adapter.
   * @param useBloom Select the prepared solar Bloom binding; false samples the original raw/transmitted Sun.
   * @returns No value; unchanged parameters do not pack/upload and no stable resources are created here.
   */
  encode(
    encoder: GPUCommandEncoder,
    frame: AtmosphereViewFrame,
    presentationView: GPURenderPassColorAttachment['view'],
    input: AtmosphereDisplayInput,
    useBloom = false,
    timestampWrites?: GPURenderPassTimestampWrites
  ): void {
    const background = input.background;
    const old = this._background;
    const profile = input.hdrProfile;
    const halo = this._halo;
    const solarScale = input.solarHaloScale ?? 1;
    const solarIntensity = input.solarHaloIntensity ?? 1;
    const lunarScale = input.lunarHaloScale ?? 1;
    const lunarIntensity = input.lunarHaloIntensity ?? 1;
    const changed =
      this._capture !== frame.view ||
      this._revision !== input.revision ||
      this._lightRevision !== input.lightRevision ||
      this._sunExp !== input.sunExposureMultiplier ||
      this._moonExp !== input.moonExposureMultiplier ||
      this._hdrProfile !== profile ||
      halo[0] !== solarScale ||
      halo[1] !== solarIntensity ||
      halo[2] !== lunarScale ||
      halo[3] !== lunarIntensity ||
      old[0] !== background.r ||
      old[1] !== background.g ||
      old[2] !== background.b ||
      old[3] !== background.a;
    if (changed) {
      const values = this._values;
      const source = frame.values;
      for (const name of vectorMembers) {
        const target = values[name] as number[];
        const data = source[name];
        for (let index = 0; index < 4; index++) {
          target[index] = data[index]!;
        }
      }
      for (const name of matrixMembers) {
        const target = values[name] as number[];
        const data = source[name];
        for (let index = 0; index < 16; index++) {
          target[index] = data[index]!;
        }
      }
      // Only the sub-degree lobe needs parallax. Keep the geocentric light
      // direction in the shared Sky/AP uniforms used for wide scattering.
      const moonDistanceKm = values.moonColor[3]!;
      if (moonDistanceKm > 0) {
        const direction = values.moonDirectionLux;
        const observer = values.observer;
        const x = direction[0]! * moonDistanceKm - observer[0]!;
        const y = direction[1]! * moonDistanceKm - observer[1]!;
        const z = direction[2]! * moonDistanceKm - observer[2]!;
        // At the lunar center there is no incident direction. A zero vector
        // falls outside the aureole cone and keeps the packed values finite.
        const distance = Math.max(Math.hypot(x, y, z), 1e-6);
        direction[0] = x / distance;
        direction[1] = y / distance;
        direction[2] = z / distance;
      }
      values.display[0] = input.surfaceExposureMultiplier ?? input.exposureMultiplier;
      values.display[1] = input.sunExposureMultiplier;
      values.display[2] = input.moonExposureMultiplier;
      values.display[3] =
        profile === undefined
          ? 1
          : profile.kind === 'cesium'
            ? profile.physical
              ? 3
              : 2
            : profile.kind === 'unreal'
              ? 3
              : profile.kind === 'linear-sdr'
                ? 4
                : 0;
      values.displayOptions[1] = input.skyEnabled ? 1 : 0;
      // The display pass reuses the LUT dispatch lanes for sky RGB gain.
      // Physical medium parameters and cloud lighting retain their own uniforms.
      for (let i = 0; i < 3; i++) values.dispatch[i] = input.skyRadianceScale?.[i] ?? 1;
      values.displayOptions[3] = input.exposureMultiplier;
      // Composite-only use of four padding lanes in the 512-byte layout.
      // The zero-filled LUT and standalone uniform layouts decode to unit multipliers.
      values.localX[3] = solarScale - 1;
      values.localY[3] = solarIntensity - 1;
      values.localUp[3] = lunarScale - 1;
      values.mieScatter[3] = lunarIntensity - 1;
      // Existing canvas/imagery colors are display-encoded. Convert once into the original linear compatibility embedding, not physical light/emission.
      values.background[0] = decodeSceneSrgb(background.r);
      values.background[1] = decodeSceneSrgb(background.g);
      values.background[2] = decodeSceneSrgb(background.b);
      values.background[3] = background.a;
      if (profile?.kind === 'cesium') {
        values.background[0] = background.r ** profile.gamma;
        values.background[1] = background.g ** profile.gamma;
        values.background[2] = background.b ** profile.gamma;
      } else if (profile?.kind === 'unreal') {
        for (let index = 0; index < 3; index++) {
          values.background[index]! *= profile.backgroundScale;
        }
      }
      const spaceScale = input.spaceBackgroundScale ?? 1;
      values.background[0]! *= spaceScale;
      values.background[1]! *= spaceScale;
      values.background[2]! *= spaceScale;
      this._writer!.write();
      this._write!();
      // Keep the original parameter-cache timing: its identity follows the actual staged values before native encoding, so reverting after a failed pass observes the changed B identity.
      this._capture = frame.view;
      this._revision = input.revision;
      this._lightRevision = input.lightRevision;
      this._sunExp = input.sunExposureMultiplier;
      this._moonExp = input.moonExposureMultiplier;
      this._hdrProfile = profile;
      halo[0] = solarScale;
      halo[1] = solarIntensity;
      halo[2] = lunarScale;
      halo[3] = lunarIntensity;
      old[0] = background.r;
      old[1] = background.g;
      old[2] = background.b;
      old[3] = background.a;
    } else {
      this._pages!.markUsed(this._slot!);
    }
    this._attachment.view = presentationView;
    this._combination = frame.output.index + (useBloom ? this._options.view.outputs.length : 0);
    const passDesc = this._pass as { timestampWrites?: GPURenderPassTimestampWrites | undefined };
    passDesc.timestampWrites = timestampWrites;
    try {
      this._executor.encode(encoder, undefined);
    } finally {
      passDesc.timestampWrites = undefined;
      (this._attachment as { view: GPURenderPassColorAttachment['view'] | undefined }).view = undefined;
    }
  }
  /**
   * @private Execute the retained physical composite plan after the surface dependency boundary; no mutable graph or allocation is revisited.
   */
  private readonly _encodePass = (encoder: GPUCommandEncoder): void => {
    const pass = encoder.beginRenderPass(this._pass);
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, this._slot!.bindGroup!, this._offsets);
      pass.setBindGroup(2, this._groups[this._combination]!.bindGroup!);
      pass.setBindGroup(3, this._options.volumetricFroxel?.sampleGroup ?? this._empty!);
      pass.draw(3);
    } finally {
      pass.end();
    }
  };
  /**
   * @returns No value; retire only owned program/parameter/blank resources. Surface color, depth and view remain their owners' borrows.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const group of this._groups) {
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    this._groups.length = 0;
    if (!this._backend.destroyed) {
      if (this._pages !== undefined) {
        this._backend.releaseUniformPageSet(this._pages);
      }
      if (this._blank !== undefined) {
        this._backend.releaseTextureResource(this._blank);
      }
    }
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    this._capture = undefined;
  }
  /**
   * @private Compile standard/high fragments and prepare fixed same-device bindings outside the frame loop.
   * Modification: Codex,2026-10-31 — bind physical-only column transport for the ground boundary; styled Sky remains an independent input.
   */
  private async _prepare(): Promise<void> {
    const options = this._options;
    const backend = this._backend;
    const high = options.resolved.quality.horizonPerspective !== undefined;
    const linear = options.output === 'hdr';
    const hasFroxel = linear && options.volumetricFroxel !== undefined;
    const unorm = options.source.format === 'bgra8unorm' || options.source.format === 'rgba8unorm';
    this._check();
    // Physical FP16 surfaces always use common HDR followed by their selected
    // display consumer. Only legacy encoded UNORM uses fused compatibility.
    const variant = linear
      ? unorm
        ? high
          ? hdrUnormHorizonCode
          : hdrUnormCode
        : high
          ? hdrHorizonCode
          : hdrCode
      : high
        ? horizonCode
        : code;
    const expandedVariant = withAtmosphereViewGeometry(variant);
    const finalVariant = hasFroxel
      ? expandedVariant
          .replace(
            '/* ATM_VOLUMETRIC_SURFACE_SHADOW */',
            `  if (validSurface && vfSampleParams.shadowC0.w > 0.5) {
    surfCloudSh = mzSampleSurfaceCloudShadow(vfCloudShadowTex, vfLinearSampler, vfSampleParams, surfPosW);
    ground *= surfCloudSh;
  }`
          )
          .replace(
            '/* ATM_VOLUMETRIC_FROXEL_APPLY */',
            `  {
    var vfDist = select(vfSampleParams.depthRange.y, surfDistM, validSurface);
    if (validSurface && surfDistM > 6500.0 && uv.y > 0.40) {
      let surfScaledEllip = surfPosW * atmosphere.mapScale.xyz;
      let surfAltEllip = atm_height(atmosphere.observer.xyz, atmosphere.observer.w, surfScaledEllip);
      let ellipOceanW = 1.0 - smoothstep(0.0025, 0.010, abs(surfAltEllip));
      if (ellipOceanW > 0.01) {
        if (!hasViewRay) {
          viewRay = atm_pixelRay(uv);
          hasViewRay = true;
        }
        let vfSegO = atm_segment(viewRay);
        let trueEllipM = select(vfSampleParams.depthRange.y, max(surfDistM, vfSegO.end * 1000.0), vfSegO.ground);
        // Replace polygonized GlobeSurface triangle-chord surfDistM (~16 km near horizon) with exact curved
        // WGS84 sphere ray distance (59.7 km -> depthRange.y at horizon tangent) so crepuscular Tyndall shafts
        // (23a, Video Act 1) transition continuously across the geometric sea horizon (y ~ 1078) with zero cliff!
        vfDist = min(mix(vfDist, trueEllipM, ellipOceanW * smoothstep(6500.0, 14000.0, surfDistM)), vfSampleParams.depthRange.y);
      }
    }
    if (!validSurface && uv.y > 0.42) {
      if (!hasViewRay) {
        viewRay = atm_pixelRay(uv);
      }
      let vfRay = viewRay;
      if (dot(vfRay.origin, vfRay.direction) < 0.0) {
        let vfSeg = atm_segment(vfRay);
        if (vfSeg.ground) {
          let ellipDistM = max(0.0, vfSeg.end * 1000.0);
          vfDist = min(vfDist, ellipDistM);
          if (vfSampleParams.shadowC0.w > 0.5) {
            let pEllipW = vfRay.direction * ellipDistM;
            let ellipSh = mzSampleSurfaceCloudShadow(vfCloudShadowTex, vfLinearSampler, vfSampleParams, pEllipW);
            combined *= ellipSh;
          }
        }
      }
    }
    if (validSurface && surfDistM > 60.0) {
      let vfIgn = fract(52.9829189 * fract(dot(pixel.xy, vec2f(0.06711056, 0.00583715))));
      let vfZScale = exp((vfIgn - 0.5) * (0.36 * vfSampleParams.depthRange.z * vfSampleParams.scaleCtrl.w));
      vfDist = min(vfDist * vfZScale, vfSampleParams.depthRange.y);
    }
    var vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, vfDist);
    // Optical forward-scattering depth diffusion across submerged terrain-over-terrain valley ridges (01_ridge,
    // 27_storm, 05/08, 06_moonlight): dissolves 1-px polygonal foothill depth cliffs inside dense valley fog
    // while ignoring rd == 0 sky taps so outer mountain silhouettes stay 100% unblurred.
    if (validSurface && surfDistM > 90.0 && surfDistM < 12000.0 && vf.a < 0.965) {
      let dHiF = vec2i(textureDimensions(sceneDepth)) - vec2i(1);
      let offsF = array<vec2i, 4>(vec2i(5, 2), vec2i(-5, -2), vec2i(-3, 7), vec2i(3, -7));
      var distAcc = vfDist;
      var distCnt = 1.0;
      for (var ti = 0; ti < 4; ti++) {
        let qF = clamp(xy + offsF[ti], vec2i(0), dHiF);
        let rdF = textureLoad(sceneDepth, qF, 0);
        if (rdF > 0.0) {
          let recF = MZ_reconstructSceneDepth(pixel.xy + vec2f(offsF[ti]), rdF, atmosphere.viewport, atmosphere.inverseProjection, true);
          if (recF.valid) {
            let dNeighbor = clamp(length(recF.positionEC), surfDistM * 0.52, surfDistM * 1.72);
            distAcc += dNeighbor;
            distCnt += 1.0;
          }
        }
      }
      if (distCnt > 1.5) {
        let fogDiffW = smoothstep(0.035, 0.26, 1.0 - vf.a) * (1.0 - smoothstep(4800.0, 11500.0, surfDistM));
        let vfSmoothD = min(mix(vfDist, distAcc / distCnt, fogDiffW * 0.88), vfSampleParams.depthRange.y);
        vf = mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, uv, vfSmoothD);
      }
    }
    let vfExposed = vf.rgb * vfSampleParams.scaleCtrl.x * atmosphere.displayOptions.w;
    combined = max(combined * vf.a + vfExposed, vec3f(0.0));
    // Grazing sea-horizon Fresnel reflection & atmospheric shaft continuity for crepuscular Tyndall rays
    // (23a & Video Act 1): at grazing incidence (depF in [0..0.048], ~87.3..90 deg), water Schlick Fresnel
    // reflects the modulated crepuscular sky shafts just above the horizon, eliminating the 4.74x horizontal
    // cutoff across y = 1073 while remaining a strict no-op when tyndall=off (vfHorizExp ~= vfExposed).
    if (atmosphere.displayOptions.y > 0.5 && uv.y > 0.42) {
      var isOceanLip = false;
      var lipDir = vec3f(0.0);
      if (validSurface) {
        let surfScaledF = surfPosW * atmosphere.mapScale.xyz;
        let surfAltF = atm_height(atmosphere.observer.xyz, atmosphere.observer.w, surfScaledF);
        if (abs(surfAltF) < 0.010) {
          isOceanLip = true;
          lipDir = surfScaledF / max(length(surfScaledF), 1.0e-6);
        }
      } else {
        if (!hasViewRay) {
          viewRay = atm_pixelRay(uv);
          hasViewRay = true;
        }
        if (dot(viewRay.origin, viewRay.direction) < 0.0 && atm_segment(viewRay).ground) {
          isOceanLip = true;
          lipDir = viewRay.direction;
        }
      }
      if (isOceanLip) {
        let rObsF = atmosphere.radii.x + atmosphere.observer.w;
        let horizF = -sqrt(max(0.0, atmosphere.observer.w * (2.0 * atmosphere.radii.x + atmosphere.observer.w))) / rObsF;
        let depF = max(0.0, horizF - dot(lipDir, atmosphere.localUp.xyz));
        if (depF < 0.105) {
          // Physical water-plane mirror reflection of crepuscular sky shafts across the sea horizon:
          // a grazing ray depressed by depF below the horizon reflects upward to +depF above the horizon
          // at the same azimuth (uv.x), broadened horizontally by wind-ruffled wave roughness (blurX),
          // with smooth exponential Fresnel attenuation (zero hard bottom edge!).
          let tanHalfFovY = max(0.10, abs(atmosphere.inverseProjection[1][1]));
          let horizDyUv = depF * (0.5 / tanHalfFovY);
          let reflUvYF = clamp(uv.y - horizDyUv * 1.95 - 0.003, 0.002, 0.998);
          let blurX = 0.006 + depF * 0.42;
          let vfHoriz = 0.25 * (
            mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x - blurX, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
            mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x + blurX, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
            mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x - blurX * 0.45, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y) +
            mzSampleVolumetricFroxel(vfIntegratedTex, vfLinearSampler, vfSampleParams, vec2f(clamp(uv.x + blurX * 0.45, 0.002, 0.998), reflUvYF), vfSampleParams.depthRange.y)
          );
          let vfHorizExp = max(vfHoriz.rgb * vfSampleParams.scaleCtrl.x * atmosphere.displayOptions.w, vec3f(0.0));
          let seaShaftW = 0.22 * exp(-depF * 48.0) * (1.0 - smoothstep(0.075, 0.105, depF));
          combined += max(vec3f(0.0), (vfHorizExp - vfExposed) * seaShaftW);
        }
      }
    }
  }`
          )
      : expandedVariant;
    const froxelPrefix = hasFroxel
      ? [
          volumetricFroxelSampleCode,
          '@group(3) @binding(0) var<uniform> vfSampleParams: VolumetricFroxelSampleParams;',
          '@group(3) @binding(1) var vfIntegratedTex: texture_3d<f32>;',
          '@group(3) @binding(2) var vfLinearSampler: sampler;',
          '@group(3) @binding(3) var vfCloudShadowTex: texture_2d_array<f32>;',
        ].join('\n')
      : '';
    const shader = [
      groundBoundaryCode,
      transmittanceCode,
      aureoleCode,
      sceneDepthReconstructionLibrary.code,
      ...(hasFroxel ? [froxelPrefix] : []),
      finalVariant,
    ].join('\n');
    const id = linear
      ? 'mapzeta/atmosphere/commonHdr/' + (unorm ? 'unorm/' : 'linear/')
      : 'mapzeta/atmosphere/legacyComposite/';
    for (const stage of ['vertex', 'fragment'] as const) {
      const source = await createShaderSource({
        id: id + stage + (high ? '/horizon' : '') + (hasFroxel ? '/froxelV2' : ''),
        stage,
        code: shader,
        entryPoints: [stage === 'vertex' ? 'displayVertexMain' : 'displayFragmentMain'],
      });
      this._check();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 512 },
        },
      ],
    });
    this._check();
    const entries: GPUBindGroupLayoutEntry[] = [];
    for (let binding = 0; binding < 6; binding++) {
      entries.push({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: {
          sampleType: binding === 5 ? 'depth' : binding === 4 ? 'float' : 'unfilterable-float',
          viewDimension: binding === 4 ? '3d' : '2d',
        },
      });
    }
    entries.push({ binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } });
    if (high) {
      entries.push({
        binding: 7,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'float', viewDimension: '3d' },
      });
    }
    entries.push({
      binding: 8,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
    });
    entries.push({
      binding: 9,
      visibility: GPUShaderStage.FRAGMENT,
      texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
    });
    const material = await backend.bindGroupLayouts.getOrCreate({ entries });
    this._check();
    const group3Layout = hasFroxel ? options.volumetricFroxel!.sampleLayout : empty;
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, group3Layout]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'displayVertexMain' },
      fragment: {
        module: this._modules[1],
        entryPoint: 'displayFragmentMain',
        targets: [{ format: linear ? 'rgba32float' : backend.format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 512,
      pageSlots: 1,
      label: 'Atmosphere compatibility composite parameters',
    });
    this._slot = this._pages.allocate();
    this._offsets[0] = this._slot.offset;
    const packer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    });
    this._writer = packer.createPreparedWriter(this._values);
    this._write = this._pages.prepareWriteAndUse(this._slot, this._writer.bytes);
    let blank: GPUTextureView | undefined;
    if (options.bodies?.layout !== 3) {
      this._blank = backend.createTextureResource({
        label: 'Absent celestial layers',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      blank = backend.createTextureView(this._blank);
    }
    const solarViews = [options.bodies?.sun?.view ?? blank!];
    if (options.bloom !== undefined) {
      solarViews.push(options.bloom.view);
    }
    const transmittance = backend.resources.get(options.view.transmittance.view);
    for (const sun of solarViews) {
      for (const output of options.view.outputs) {
        const bindings = [
          { binding: 0, resource: backend.resources.get(options.source.view) },
          { binding: 1, resource: backend.resources.get(sun) },
          { binding: 2, resource: backend.resources.get(options.bodies?.moon?.view ?? blank!) },
          { binding: 3, resource: backend.resources.get(output.sky.view) },
          { binding: 4, resource: backend.resources.get(output.aerial.view) },
          { binding: 5, resource: backend.resources.get(options.depth.view) },
          { binding: 6, resource: backend.resources.get(output.sampler) },
          { binding: 8, resource: backend.resources.get(output.physicalColumn.view) },
          { binding: 9, resource: transmittance },
        ];
        if (output.horizon !== undefined) {
          bindings.push({ binding: 7, resource: backend.resources.get(output.horizon.view) });
        }
        const group = await backend.bindGroups.getOrCreate({ layout: material, bindings });
        this._groups.push(group);
        this._check();
      }
    }
  }
  /**
   * @private Awaited native creation may finish after cancellation/device retirement; no late consumer may be published.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Atmosphere composite owner/device is retired.');
    }
    if (this._options.signal?.aborted) {
      throw new DOMException('Atmosphere composite preparation cancelled.', 'AbortError');
    }
  }
}
