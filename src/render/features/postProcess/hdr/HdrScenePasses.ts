import { HomogeneousVolumePass } from '../../volume/HomogeneousVolumePass.js';
import { CloudHdrCompositePass } from '../../volume/clouds/CloudHdrCompositePass.js';
import { CloudGpuTelemetry } from '../../volume/clouds/CloudGpuTelemetry.js';
import {
  resolveVolumetricFroxelProfile,
  VolumetricFroxelPass,
} from '../../volume/froxel/VolumetricFroxelPass.js';
import type {
  VolumetricFogConfiguration,
  VolumetricFogQuality,
} from '../../../../shared/volume/VolumetricFog.js';
import type {
  CloudDiagnosticCounterSample,
  CloudGpuDiagnostics,
} from '../../../../shared/volume/CloudDiagnostics.js';
import type { HomogeneousVolumeConfiguration } from '../../../../shared/volume/HomogeneousVolume.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../../gpu/SceneColorTarget.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../pipeline/contracts/SceneDepth.js';
import type { ResolvedAtmosphere } from '../../../../shared/environment/AtmosphereTypes.js';
import type {
  AtmosphereViewRenderer,
  AtmosphereViewFrame,
} from '../../environment/atmosphere/AtmosphereViewRenderer.js';
import type { CelestialLayers } from '../../environment/celestial/CelestialTargets.js';
import { PostProcessPipeline } from '../PostProcessPipeline.js';
import type { PostProcessPlan } from '../PostProcessPipeline.js';
import { PostProcessStageContract } from '../PostProcessStageContract.js';
import { AtmosphereComposite } from './AtmosphereComposite.js';
import type { AtmosphereDisplayInput } from './AtmosphereComposite.js';
import { HdrCompositeConsumer } from './HdrCompositeConsumer.js';
import { HdrDisplayConsumer } from './HdrDisplayConsumer.js';
import type { CesiumHdrSettingsSnapshot } from './CesiumHdrSettings.js';
import { UnrealSdrDisplayConsumer } from './unreal/UnrealSdrDisplayConsumer.js';
import type { UnrealSdrSettingsSnapshot } from './unreal/UnrealSdrSettings.js';
import { SCENE_COLOR_SCALE } from '../../../../shared/color/SceneColorEncoding.js';
import type {
  PreparedTemporalReconstruction,
  TemporalReconstructionStrategy,
} from '../../temporalReconstruction/TemporalReconstructionStrategy.js';
import type { TemporalGeometry } from '../../temporalReconstruction/TemporalGeometry.js';
import type { TemporalFrameState } from '../../temporalReconstruction/TemporalFrameState.js';
import type { TemporalResolveConfiguration } from '../../temporalReconstruction/TemporalResolveParameters.js';
import type {
  PreparedTemporalLayer,
  TemporalLayerPlugin,
} from '../../temporalReconstruction/TemporalLayerPlugin.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { PostProcessResource, PostProcessStage } from '../PostProcessTypes.js';

export interface HdrScenePassOptions {
  readonly backend: WebGPUBackend;
  readonly pipeline: PostProcessPipeline;
  readonly source: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot | undefined;
  readonly resolved: ResolvedAtmosphere;
  readonly view: AtmosphereViewRenderer | undefined;
  readonly bodies: CelestialLayers;
  readonly bloom: SceneColorSnapshot | undefined;
  readonly settings: CesiumHdrSettingsSnapshot;
  readonly unreal: UnrealSdrSettingsSnapshot | undefined;
  readonly physical?: boolean;
  readonly signal: AbortSignal;
  readonly volumes?: readonly HomogeneousVolumeConfiguration[];
  readonly volumetricFog?:
    | {
        readonly quality: VolumetricFogQuality;
        readonly getConfiguration: () => VolumetricFogConfiguration;
        readonly getSimTimeSec: () => number;
      }
    | undefined;
  readonly temporalLayer?: TemporalLayerPlugin | undefined;
  readonly temporal?:
    | {
        readonly geometry: TemporalGeometry;
        readonly state: TemporalFrameState;
        readonly configuration: TemporalResolveConfiguration;
        readonly strategy: TemporalReconstructionStrategy;
      }
    | undefined;
}

/** Current/size-record consumer: one common FP32 scratch and the independently prepared Cesium or internal UE display. */
export class HdrScenePasses {
  private _volume: HomogeneousVolumePass | undefined;
  private _volumeTarget: SceneColorSnapshot | undefined;
  private _volumeExposure = 1;
  private _froxel: VolumetricFroxelPass | undefined;
  private _temporalLayer: PreparedTemporalLayer | undefined;
  private _layerComposite: CloudHdrCompositePass | undefined;
  private _layerTarget: SceneColorSnapshot | undefined;
  private _layerExposure = 1;
  private _light: NaturalLightSnapshot | undefined;
  settings: CesiumHdrSettingsSnapshot;
  private _plan: PostProcessPlan | undefined;
  private _target: SceneColorSnapshot | undefined;
  private _atmosphere: AtmosphereComposite | undefined;
  private _common: HdrCompositeConsumer | undefined;
  private _bloomCommon: HdrCompositeConsumer | undefined;
  private _display: HdrDisplayConsumer | undefined;
  private _blank: SceneColorTarget | undefined;
  private _unrealDisplay: UnrealSdrDisplayConsumer | undefined;
  private _unreal: UnrealSdrSettingsSnapshot | undefined;
  private _storageCompensation = 1;
  private _displayGain = 1;
  private _lastSourceExposure = 0;
  private _surfaceExposure: number | undefined;
  private _presentation: GPURenderPassColorAttachment['view'] | undefined;
  private _viewFrame: AtmosphereViewFrame | undefined;
  private _controls: AtmosphereDisplayInput | undefined;
  private _bloom = false;
  private _captured = false;
  private _alternatePlan: PostProcessPlan | undefined;
  private _alternateDisplay: HdrDisplayConsumer | undefined;
  private _reconstruction: PreparedTemporalReconstruction | undefined;
  private _role: 0 | 1 = 0;
  private _raster: FrameView | undefined;
  private _telemetry: CloudGpuTelemetry | undefined;
  /**
   * @private Retain only existing Scene owners and the captured native Cesium configuration.
   */
  private constructor(private readonly options: HdrScenePassOptions) {
    this.settings = options.settings;
    this._unreal = options.unreal;
  }
  /**
   * @param options Actual current extent/source/depth/View/body bindings plus already admitted controls.
   * @returns Complete unpublished consumer/plan.
   * @throws Native creation/cancellation after partial ownership cleanup.
   */
  static async create(options: HdrScenePassOptions): Promise<HdrScenePasses> {
    const owner = new HdrScenePasses(options);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /**
   * @param source Already derived surface compensation.
   * @param sun Current configured solar compensation.
   * @param moon Current configured lunar compensation.
   * @returns No value; no EV normalization or computation in ordinary frame execution.
   */
  setPreparedExposure(source: number, sun: number, moon: number, physicalPreExposure?: number): void {
    // UE opaque inputs retain unit radiance in FP16. Scale in the FP32 common
    // target and remove that same scale at display, preserving the original
    // physical input without forcing dark surface colors into half subnormals.
    const surface = this.options.physical
      ? source / physicalPreExposure!
      : this.settings.unreal
        ? SCENE_COLOR_SCALE * source
        : undefined;
    // In physical scenes with `physicalCamera: false` (default), `common` already carries
    // `NaturalLighting.exposureEV100`, so UnrealDisplay applies only UE bias (`compensation` / `lensAttenuation`)
    // without cancelling scene EV100. Explicit `physicalCamera: true` or non-physical unit-radiance scenes
    // still cancel the common storage scale so UE camera EV100 / unit gain stays exact.
    const followSceneExposure =
      this.options.physical === true && this.settings.unreal && !(this._unreal?.usesPhysicalCamera ?? true);
    const compensation = this.settings.unreal && !followSceneExposure ? 1 / (SCENE_COLOR_SCALE * source) : 1;
    const displayGain =
      this.settings.unreal && this._unreal !== undefined ? this._unreal.globalExposure * compensation : 1;
    this._unrealDisplay?.configure(this._unreal!, compensation);
    this._surfaceExposure = surface;
    this._storageCompensation = compensation;
    this._displayGain = displayGain;
    this._lastSourceExposure = source;
    this._volumeExposure = source;
    this._layerExposure = source;
    this._temporalLayer?.setExposure(source, displayGain);
    this._common?.setPreparedExposure(surface ?? source, sun, moon);
    this._bloomCommon?.setPreparedExposure(surface ?? source, sun, moon);
  }
  /**
   * @returns Prepared UE unit-surface conversion into the same common radiance grid; absent retains the original Cesium source multiplier.
   */
  get surfaceExposureMultiplier(): number | undefined {
    return this._surfaceExposure;
  }
  /**
   * @returns Actual prepared UE global exposure for the receiving owner's joint Scene-scale admission, or undefined for Cesium records.
   */
  get unrealGlobalExposure(): number | undefined {
    return this.settings.unreal ? this._unreal?.globalExposure : undefined;
  }
  /**
   * @returns Whether this prepared Unreal record follows NaturalLighting.exposureEV100 rather than dividing out the common storage scale.
   */
  get unrealFollowsSceneExposure(): boolean {
    return (
      this.options.physical === true && this.settings.unreal && !(this._unreal?.usesPhysicalCamera ?? true)
    );
  }
  /** Update an already matching published profile at an actual configuration boundary.
   * @param settings Admitted display controls for the same Cesium/UE mode as this record.
   * @param unreal Independently derived immutable UE LUT/exposure values, absent on Cesium.
   * @returns No value; numeric edits reuse the same targets/programs and only actual UE dependencies alter its LUT identity.
   * @throws No admission error: the receiving configuration owner has already validated the joint Scene/UE exposure.
   */
  configure(settings: CesiumHdrSettingsSnapshot, unreal: UnrealSdrSettingsSnapshot | undefined): void {
    this.settings = settings;
    this._unreal = unreal;
    if (this._unrealDisplay !== undefined && unreal !== undefined) {
      const followSceneExposure =
        this.options.physical === true && settings.unreal && !unreal.usesPhysicalCamera;
      const compensation =
        settings.unreal && !followSceneExposure && this._lastSourceExposure > 0
          ? 1 / (SCENE_COLOR_SCALE * this._lastSourceExposure)
          : 1;
      this._storageCompensation = compensation;
      this._unrealDisplay.configure(unreal, compensation);
    }
  }
  /**
   * @param configuration Actual admitted AA numeric mutation.
   * @returns No value;retain native roles and targets.
   */
  configureTemporal(configuration: TemporalResolveConfiguration): void {
    this._reconstruction?.parameters.configure(configuration);
  }
  /**
   * @param volumes Admitted medium replacement at an actual control change.
   * @returns No value; preserve native targets and bindings.
   */
  configureVolumes(volumes: readonly HomogeneousVolumeConfiguration[]): void {
    this._volume?.configure(volumes);
  }
  /** Invalidate any independent temporal layer and 3D Froxel history (e.g. camera cut, light or content edit). */
  invalidateTemporalLayer(reason: string): void {
    this._temporalLayer?.invalidate(reason);
    // For `'camera-cut'` (invoked on every `camera.setView`, including smooth scripted flythrough glides),
    // let `VolumetricFroxelUniforms.capture` decide via actual displacement/rotation thresholds (`moveM` / `rotRad`).
    if (reason !== 'camera-cut') {
      this._froxel?.invalidate();
    }
  }
  /** Invalidate 3D Froxel volumetric fog & Tyndall temporal history on live parameter edits. */
  invalidateVolumetricFog(): void {
    this._froxel?.invalidate();
  }
  /** Non-blocking snapshot of recent same-frame GPU timestamps and latest diagnostic counters. */
  cloudDiagnosticsSnapshot(): CloudGpuDiagnostics {
    const b = this.options.backend;
    const info = b.adapterInfo;
    const layer = this._temporalLayer;
    return {
      timestampsSupported: b.timestampsSupported,
      adapterVendor: info?.vendor ?? '',
      adapterArchitecture: info?.architecture ?? '',
      adapterDescription: info?.description ?? '',
      internalWidth: layer?.internalWidth ?? this.options.source.width,
      internalHeight: layer?.internalHeight ?? this.options.source.height,
      outputWidth: this.options.source.width,
      outputHeight: this.options.source.height,
      cloudsEnabled: layer !== undefined,
      aaMode: this.options.temporal !== undefined ? 'taa' : 'off',
      hdrPipeline: this.settings.unreal ? 'unreal' : 'cesium',
      hasHorizon: layer?.hasHorizon ?? this.options.view?.outputs[0]?.horizon !== undefined,
      latest: this._telemetry?.latest,
      samples: this._telemetry?.getSamplesSnapshot() ?? [],
      counters: layer?.getDiagnosticCounters?.(),
    };
  }
  /** Request one non-blocking GPU atomic counter sample on the next accepted cloud march frame. */
  requestCloudDiagnostics(): Promise<CloudDiagnosticCounterSample | undefined> {
    if (this._temporalLayer?.requestDiagnosticSample === undefined) {
      return Promise.resolve(undefined);
    }
    return this._temporalLayer.requestDiagnosticSample();
  }
  /** Encode the prepared composite/display plan inside Backend's current effect/abort boundary.
   * Modification:Codex,2026-11-09;TAA writes its unchanged linear histories and final display in the same MRT pass.
   * @param encoder Existing sole Scene encoder.
   * @param frame Actual encoded View loan, absent with no atmosphere.
   * @param controls Current published environment/body numeric controls.
   * @param presentation Actual new canvas view.
   * @param bloom Select already prepared current solar glow, never an old frame.
   * @param raster Actual current jittered geometry view when this record includes TAA.
   * @param displayView Unjittered camera for emission added after scene and cloud history.
   * @returns No value; native submission remains with Backend.
   */
  /** Open the per-frame GPU timestamp slot early (before AtmosphereViewRenderer) so atmosphere + cloud passes share one query set. */
  beginTelemetryFrame(): CloudGpuTelemetry | undefined {
    this._telemetry?.beginFrame(this.options.backend.frameSubmissionSerial);
    return this._telemetry;
  }

  /** Borrow the active GPU telemetry recorder (undefined when timestamp-query is unsupported). */
  get telemetry(): CloudGpuTelemetry | undefined {
    return this._telemetry;
  }

  encode(
    encoder: GPUCommandEncoder,
    frame: AtmosphereViewFrame | undefined,
    controls: AtmosphereDisplayInput,
    presentation: GPURenderPassColorAttachment['view'],
    bloom: boolean,
    raster?: FrameView,
    light?: NaturalLightSnapshot,
    displayView = raster
  ): void {
    this._light = light;
    this._viewFrame = frame;
    this._controls = controls;
    this._presentation = presentation;
    this._raster = raster;
    this._bloom = bloom;
    this._role = this.options.temporal?.geometry.history.readIndex ?? 0;
    if (this._temporalLayer !== undefined && displayView !== undefined && raster !== undefined) {
      const uv = this.options.temporal?.geometry.jitter.uv;
      this._temporalLayer.beginFrame({
        displayView,
        rasterView: raster,
        atmosphereFrame: frame,
        light,
        jitterUv: uv === undefined ? undefined : [uv[0]!, uv[1]!],
      });
    }
    if (
      this._froxel !== undefined &&
      this.options.volumetricFog !== undefined &&
      displayView !== undefined &&
      frame !== undefined &&
      light !== undefined
    ) {
      this._froxel.captureFrame(
        displayView,
        frame,
        light,
        this.options.volumetricFog.getConfiguration(),
        this.options.volumetricFog.getSimTimeSec(),
        this.options.source.width,
        this.options.source.height,
        this._temporalLayer?.cloudShadowSnapshot
      );
    }
    this._telemetry?.beginFrame(this.options.backend.frameSubmissionSerial);
    this.options.pipeline.beginFrame(
      this._role === 0 ? this._plan : this._alternatePlan,
      encoder,
      this.options.depth?.view
    );
    this._captured = true;
    try {
      this.options.pipeline.encode();
      this._telemetry?.resolveInEncoder(encoder);
    } finally {
      this._presentation = undefined;
      this._viewFrame = undefined;
      this._controls = undefined;
      this._raster = undefined;
      this._light = undefined;
    }
  }
  /**
   * @param accepted Actual original queue.submit acceptance.
   * @returns No value; settle only an actually captured plan and clear its encoder/depth loans.
   */
  endFrame(accepted: boolean): void {
    if (!this._captured) {
      this._telemetry?.settleFrame(false);
      this.options.temporal?.state.settleFrame(false);
      this._temporalLayer?.settleFrame(false);
      this._froxel?.settleFrame(false);
      return;
    }
    this._captured = false;
    this._telemetry?.settleFrame(accepted);
    this._unrealDisplay?.endFrame(accepted);
    this.options.pipeline.endFrame(accepted);
  }
  /** Retire consumers before their sampled parents/scratch; caller already settled the actual Scene frame. */
  destroy(): void {
    this._telemetry?.destroy();
    this._telemetry = undefined;
    this._unrealDisplay?.destroy();
    this._alternateDisplay?.destroy();
    this._display?.destroy();
    this._layerComposite?.destroy();
    this._layerComposite = undefined;
    this._atmosphere?.destroy();
    this._temporalLayer?.destroy();
    this._temporalLayer = undefined;
    this._froxel?.destroy();
    this._froxel = undefined;
    this._volume?.destroy();
    this._common?.destroy();
    this._bloomCommon?.destroy();
    if (this._alternatePlan !== undefined) {
      this.options.pipeline.releasePlan(this._alternatePlan);
      this._alternatePlan = undefined;
    }
    if (this._plan !== undefined) {
      this.options.pipeline.releasePlan(this._plan);
      this._plan = undefined;
    }
    this._blank?.destroy();
    this._reconstruction = undefined;
  }
  /**
   * @private Concrete original compositor; actual depth/View/body preparation remains with the environment record.
   */
  private readonly _encodeCommon = (encoder: GPUCommandEncoder): void => {
    if (this._atmosphere !== undefined) {
      this._atmosphere.encode(
        encoder,
        this._viewFrame!,
        this._target!.view,
        this._controls!,
        this._bloom,
        this._telemetry?.claimAtmoCompositeWrites()
      );
    } else {
      (this._bloom ? this._bloomCommon! : this._common!).encode(encoder, this._target!.view);
    }
  };
  /**
   * @private Integrate captured homogeneous media after common HDR.
   */
  private readonly _encodeVolume = (encoder: GPUCommandEncoder): void => {
    this._volume!.encode(
      encoder,
      this._volumeTarget!.view,
      this._raster!,
      this._light!,
      this._volumeExposure,
      this._controls!.background,
      this.settings
    );
  };
  private readonly _encodeFroxel = (encoder: GPUCommandEncoder): void => {
    const layer = this._temporalLayer;
    if (layer?.encodeShadowMap !== undefined) {
      const runField = (layer.hasFieldWork ?? false) && !(layer.fieldEncodedThisFrame ?? false);
      const fieldWrites = runField ? this._telemetry?.claimFieldWrites() : undefined;
      const shadowWrites =
        (layer.hasShadowWork ?? layer.cloudShadowSnapshot?.active ?? false)
          ? this._telemetry?.claimCloudShadowWrites()
          : undefined;
      layer.encodeShadowMap(encoder, shadowWrites, fieldWrites);
    }
    this._froxel?.encode(encoder, this._telemetry?.claimFroxelWrites());
  };
  private readonly _settleFroxel = (accepted: boolean): void => {
    this._froxel?.settleFrame(accepted);
  };
  private readonly _encodeTemporalLayer = (encoder: GPUCommandEncoder): void => {
    const layer = this._temporalLayer!;
    const hasOverride =
      layer.internalWidth !== undefined &&
      layer.internalHeight !== undefined &&
      (layer.internalWidth < this.options.source.width || layer.internalHeight < this.options.source.height);
    const runField = (layer.hasFieldWork ?? true) && !(layer.fieldEncodedThisFrame ?? false);
    layer.encode(
      encoder,
      this._telemetry?.claimLayerWrites(hasOverride, runField, layer.hasHighShellWork ?? false)
    );
  };
  private readonly _settleTemporalLayer = (accepted: boolean): void => {
    this._temporalLayer?.settleFrame(accepted);
  };
  private readonly _encodeLayerComposite = (encoder: GPUCommandEncoder): void => {
    this._layerComposite!.encode(encoder, this._layerTarget!.view, this._telemetry?.claimCompositeWrites());
  };
  private readonly _encodeDisplay = (encoder: GPUCommandEncoder): void => {
    const temporal = this.options.temporal;
    if (temporal !== undefined) {
      this._reconstruction!.parameters.update(
        this._raster!,
        temporal.state.weight,
        temporal.state.groundScale,
        temporal.state.skyScale,
        temporal.state.flags
      );
    }
    const displayTimestamps = this._telemetry?.claimDisplayWrites();
    if (this._unrealDisplay !== undefined) {
      this._unrealDisplay.encode(encoder, this._presentation!, this._role === 1, false, displayTimestamps);
    } else {
      (this._role === 0 ? this._display! : this._alternateDisplay!).encode(
        encoder,
        this._presentation!,
        this._viewFrame?.values,
        this.settings,
        displayTimestamps
      );
    }
  };
  /**
   * @private Prepare the exact physical consumers and retained graph once; imported inputs allocate no scratch or placeholder pass.
   */
  private async _prepare(): Promise<void> {
    const o = this.options;
    const source = o.source;
    const presentation = o.backend.format as 'bgra8unorm' | 'rgba8unorm';
    const temporal = o.temporal;
    // 仅准备当前真实消费者。水面反射/折射、GI/SSR 去噪应先向着色供信号；云独立重建及透明多层另定合成合同。
    const layerPlugin = o.temporalLayer;
    const layerDecl = layerPlugin?.declareGraph({
      width: source.width,
      height: source.height,
      coverageFormat: source.format,
    });
    const reconstruction = temporal?.strategy.prepare(
      temporal.geometry,
      temporal.state,
      temporal.configuration
    );
    this._reconstruction = reconstruction;
    const temporalStage = reconstruction?.createStage(
      o.settings.unreal ? 'unreal' : 'cesium',
      this._encodeDisplay,
      layerDecl?.displayReads ?? false,
      'commonHdr'
    );
    const hasVolumes = (o.volumes?.length ?? 0) > 0;
    const hasFroxel = o.volumetricFog !== undefined && o.view !== undefined && o.depth !== undefined;
    const froxelProfile = hasFroxel ? resolveVolumetricFroxelProfile(o.volumetricFog!.quality) : undefined;
    const hasLayerComposite = layerDecl !== undefined && temporal === undefined;
    const preLayerInput = hasVolumes ? 'volumeHdr' : 'commonHdr';
    const displayInput = hasLayerComposite ? 'layerHdr' : preLayerInput;
    for (const role of (temporal === undefined ? [0] : [0, 1]) as (0 | 1)[]) {
      const resources: PostProcessResource[] = [
        {
          id: 'environment',
          resourceType: 'texture',
          lifetime: 'imported',
          descriptor: {
            domain: 'environment-layers',
            resolution: 'internal',
            width: source.width,
            height: source.height,
            format: source.format,
          },
        },
        {
          id: 'commonHdr',
          resourceType: 'texture',
          lifetime: role === 0 ? 'transient' : 'persistent',
          descriptor: {
            domain: 'scene-linear',
            resolution: 'internal',
            width: source.width,
            height: source.height,
            format: 'rgba32float',
          },
        },
        {
          id: 'presentation',
          resourceType: 'texture',
          lifetime: 'presentation',
          descriptor: {
            domain: 'display-encoded',
            resolution: 'output',
            width: source.width,
            height: source.height,
            format: presentation,
          },
        },
      ];
      const stages: PostProcessStage[] = [];
      if (hasFroxel && froxelProfile !== undefined) {
        const froxelDesc = Object.freeze({
          domain: 'scene-linear' as const,
          resolution: 'internal' as const,
          width: froxelProfile.width,
          height: froxelProfile.height,
          format: 'rgba16float' as GPUTextureFormat,
        });
        resources.push(
          { id: 'froxelPrevious', resourceType: 'texture', lifetime: 'history', descriptor: froxelDesc },
          { id: 'froxelIntegrated', resourceType: 'texture', lifetime: 'history', descriptor: froxelDesc }
        );
        stages.push({
          contract: new PostProcessStageContract({
            name: 'Volumetric Froxel lighting and fog',
            phase: 'scene-composite',
            colorInput: 'froxelPrevious',
            colorOutput: 'froxelIntegrated',
            inputDomain: 'scene-linear',
            outputDomain: 'scene-linear',
            inputResolution: 'internal',
            outputResolution: 'internal',
            history: true,
          }),
          encode: this._encodeFroxel,
          settleFrame: this._settleFroxel,
        });
      }
      stages.push({
        contract: new PostProcessStageContract({
          name: 'Common environment HDR',
          phase: 'scene-composite',
          colorInput: 'environment',
          colorOutput: 'commonHdr',
          inputDomain: 'environment-layers',
          outputDomain: 'scene-linear',
          inputResolution: 'internal',
          outputResolution: 'internal',
          ...(hasFroxel ? { reads: ['environment', 'froxelIntegrated'] } : {}),
        }),
        encode: this._encodeCommon,
      });
      if (hasVolumes) {
        resources.push({
          id: 'volumeHdr',
          resourceType: 'texture',
          lifetime: 'transient',
          descriptor: {
            domain: 'scene-linear',
            resolution: 'internal',
            width: source.width,
            height: source.height,
            format: 'rgba32float',
          },
        });
        stages.push({
          contract: new PostProcessStageContract({
            name: 'Homogeneous volume integration',
            phase: 'hdr-before-temporal',
            colorInput: 'commonHdr',
            colorOutput: 'volumeHdr',
            inputDomain: 'scene-linear',
            outputDomain: 'scene-linear',
            inputResolution: 'internal',
            outputResolution: 'internal',
          }),
          encode: this._encodeVolume,
        });
      }
      if (layerDecl !== undefined) {
        resources.push(...layerDecl.resources);
        stages.push({
          contract: layerDecl.stageContract,
          encode: this._encodeTemporalLayer,
          settleFrame: this._settleTemporalLayer,
        });
        if (hasLayerComposite) {
          resources.push({
            id: 'layerHdr',
            resourceType: 'texture',
            lifetime: 'transient',
            descriptor: {
              domain: 'scene-linear',
              resolution: 'internal',
              width: source.width,
              height: source.height,
              format: 'rgba32float',
            },
          });
          stages.push({
            contract: new PostProcessStageContract({
              name: 'Temporal layer linear HDR composite',
              phase: 'hdr-before-temporal',
              colorInput: preLayerInput,
              colorOutput: 'layerHdr',
              inputDomain: 'scene-linear',
              outputDomain: 'scene-linear',
              inputResolution: 'internal',
              outputResolution: 'internal',
              reads: [preLayerInput, ...layerDecl.displayReads],
              writes: ['layerHdr'],
            }),
            encode: this._encodeLayerComposite,
          });
        }
      }
      if (reconstruction !== undefined) {
        resources.push(...reconstruction.resources[role]);
        stages.push(temporalStage!);
      } else {
        stages.push({
          contract: new PostProcessStageContract({
            name: o.settings.unreal ? 'Internal UE SDR display' : 'Native Cesium HDR display',
            phase: 'display-output',
            colorInput: displayInput,
            colorOutput: 'presentation',
            inputDomain: 'scene-linear',
            outputDomain: 'display-encoded',
            inputResolution: 'internal',
            outputResolution: 'output',
          }),
          encode: this._encodeDisplay,
        });
      }
      const plan = o.pipeline.preparePlan({ resources, stages });
      if (role === 0) {
        this._plan = plan;
        this._target = plan.targets.get('commonHdr')!;
        if (hasVolumes) {
          this._volumeTarget = plan.targets.get('volumeHdr')!;
        }
        if (hasLayerComposite) {
          this._layerTarget = plan.targets.get('layerHdr')!;
        }
      } else {
        this._alternatePlan = plan;
      }
    }
    // Both roles share the allocated commonHdr target and borrow scene depth. Only drawing needs the HDR pixels.
    if (hasFroxel && froxelProfile !== undefined) {
      const preparedLayer = await layerPlugin?.prepare({
        backend: o.backend,
        coverage: source,
        depth: o.depth,
        signal: o.signal,
      });
      this._temporalLayer = preparedLayer;
      this._temporalLayer?.setExposure(this._layerExposure, this._displayGain);
      this._froxel = await VolumetricFroxelPass.create({
        backend: o.backend,
        atmosphereView: o.view!,
        resolved: o.resolved,
        depth: o.depth!,
        profile: froxelProfile,
        cloudShadowView: preparedLayer?.cloudShadowView,
        signal: o.signal,
      });
      await Promise.all([
        this._prepareCommonHdr(),
        preparedLayer?.attachVolumetricFroxel?.(this._froxel.consumerBindings, o.signal),
      ]);
    } else {
      const [, preparedLayer] = await Promise.all([
        this._prepareCommonHdr(),
        layerPlugin?.prepare({
          backend: o.backend,
          coverage: source,
          depth: o.depth,
          signal: o.signal,
        }),
      ]);
      this._temporalLayer = preparedLayer;
      this._temporalLayer?.setExposure(this._layerExposure, this._displayGain);
    }
    if (hasVolumes) {
      this._volume = new HomogeneousVolumePass(
        o.backend,
        this._target!,
        source,
        o.depth!,
        o.volumes!,
        o.signal
      );
      await this._volume.prepare();
    }
    if (hasLayerComposite) {
      this._layerComposite = new CloudHdrCompositePass(
        o.backend,
        (this._volumeTarget ?? this._target!).view,
        this._temporalLayer!.displayInput,
        o.signal
      );
      await this._layerComposite.prepare();
    }
    const first =
      reconstruction?.outputs[0].color ?? this._layerTarget ?? this._volumeTarget ?? this._target!;
    const alternate = reconstruction?.outputs[1].color;
    // Codex,2026-11-09:fixed roles borrow original commonHDR/motion/history;only the final display creates a native pass.
    const roles = reconstruction?.bindColor(this._target!, this._temporalLayer?.displayInput);
    if (o.settings.unreal) {
      this._unrealDisplay = new UnrealSdrDisplayConsumer(
        o.backend,
        first,
        this._unreal!,
        1,
        o.signal,
        alternate,
        roles
      );
      await this._unrealDisplay.prepare();
    } else {
      this._display = new HdrDisplayConsumer(o.backend, first, o.signal, roles?.[0]);
      await this._display.prepare();
      if (alternate !== undefined) {
        this._alternateDisplay = new HdrDisplayConsumer(o.backend, alternate, o.signal, roles?.[1]);
        await this._alternateDisplay.prepare();
      }
    }
    if (o.backend.timestampsSupported) {
      this._telemetry = new CloudGpuTelemetry(o.backend);
    }
  }
  private async _prepareCommonHdr(): Promise<void> {
    const o = this.options;
    const source = o.source;
    if (o.view !== undefined) {
      this._atmosphere = await AtmosphereComposite.create({
        backend: o.backend,
        view: o.view,
        source,
        depth: o.depth!,
        resolved: o.resolved,
        bodies: o.bodies,
        bloom: o.bloom,
        volumetricFroxel: this._froxel?.consumerBindings,
        output: 'hdr',
        signal: o.signal,
      });
    } else {
      let sun = o.bodies.sun;
      let moon = o.bodies.moon;
      const hasBodies = sun !== undefined || moon !== undefined;
      if (hasBodies && (sun === undefined || moon === undefined)) {
        this._blank = new SceneColorTarget(o.backend);
        this._blank.publish(this._blank.prepare({ width: 1, height: 1 }));
        sun ??= this._blank.snapshot!;
        moon ??= this._blank.snapshot!;
      }
      const photometry = {
        exposureEV100: 0,
        sourceScale: 1,
        nativeHdr: o.settings.configuration.enabled,
        unlit: !o.settings.unreal && !o.physical,
      };
      this._common = new HdrCompositeConsumer(
        o.backend,
        source,
        photometry,
        hasBodies ? { sun: sun!, moon: moon! } : undefined,
        o.signal
      );
      await this._common.prepare();
      if (o.bloom !== undefined) {
        this._bloomCommon = new HdrCompositeConsumer(
          o.backend,
          source,
          photometry,
          { sun: o.bloom, moon: moon! },
          o.signal
        );
        await this._bloomCommon.prepare();
      }
    }
  }
}
