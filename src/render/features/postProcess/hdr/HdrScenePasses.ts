import { waitForRenderPreparations } from '../../../pipeline/waitForRenderPreparations.js';
import { LightningPasses } from '../../weather/LightningPasses.js';
import { WeatherCompositePass } from '../../weather/WeatherCompositePass.js';
import type { CloudScenePass } from '../../volume/clouds/CloudScenePass.js';
import type { CloudViewPass } from '../../volume/clouds/CloudViewPass.js';
import type { UnifiedCloudScenePass } from '../../volume/unifiedClouds/UnifiedCloudSceneOwner.js';
import { CloudTemporalResolve } from '../../temporalReconstruction/clouds/CloudTemporalResolve.js';
import { HomogeneousVolumePass } from '../../volume/HomogeneousVolumePass.js';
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
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { PostProcessResource, PostProcessStage } from '../PostProcessTypes.js';

export interface HdrScenePassOptions {
  readonly clouds?: CloudScenePass | undefined;
  readonly unifiedClouds?: UnifiedCloudScenePass | undefined;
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
  private _cloudView: CloudViewPass | undefined;
  private _cloudTarget: SceneColorSnapshot | undefined;
  private _lightning: LightningPasses | undefined;
  private readonly _flashDisplays: HdrDisplayConsumer[] = [];
  private _weatherComposite: WeatherCompositePass | undefined;
  private _cloudTemporal: CloudTemporalResolve | undefined;
  private readonly _cloudComposition = new Float64Array([1, 0, 0, 0]);
  private _volume: HomogeneousVolumePass | undefined;
  private _volumeTarget: SceneColorSnapshot | undefined;
  private _volumeExposure = 1;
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
  private _displayView: FrameView | undefined;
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
    const compensation = this.settings.unreal ? 1 / (SCENE_COLOR_SCALE * source) : 1;
    this._unrealDisplay?.configure(this._unreal!, compensation);
    this._surfaceExposure = surface;
    this._storageCompensation = compensation;
    this._volumeExposure = source;
    this._cloudComposition[0] = source;
    this._cloudView?.setPreparedColorScale(SCENE_COLOR_SCALE * source);
    this.options.unifiedClouds?.setPreparedColorScale(SCENE_COLOR_SCALE * source);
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
  /** Update an already matching published profile at an actual configuration boundary.
   * @param settings Admitted display controls for the same Cesium/UE mode as this record.
   * @param unreal Independently derived immutable UE LUT/exposure values, absent on Cesium.
   * @returns No value; numeric edits reuse the same targets/programs and only actual UE dependencies alter its LUT identity.
   * @throws No admission error: the receiving configuration owner has already validated the joint Scene/UE exposure.
   */
  configure(settings: CesiumHdrSettingsSnapshot, unreal: UnrealSdrSettingsSnapshot | undefined): void {
    if (this._unrealDisplay !== undefined && unreal !== this._unreal) {
      this._unrealDisplay.configure(unreal!, this._storageCompensation);
    }
    this.settings = settings;
    this._unreal = unreal;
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
  /** Invalidate only at a real content/light/camera-cut boundary; exposure leaves unexposed cloud history intact. */
  invalidateCloudHistory(reason: string): void {
    this._cloudTemporal?.invalidate(reason);
    this.options.unifiedClouds?.invalidateHistory();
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
    this._displayView = displayView;
    this._bloom = bloom;
    this._role = this.options.temporal?.geometry.history.readIndex ?? 0;
    this.options.pipeline.beginFrame(
      this._role === 0 ? this._plan : this._alternatePlan,
      encoder,
      this.options.depth?.view
    );
    this._captured = true;
    try {
      this.options.pipeline.encode();
    } finally {
      this._presentation = undefined;
      this._viewFrame = undefined;
      this._controls = undefined;
      this._raster = undefined;
      this._displayView = undefined;
      this._light = undefined;
    }
  }
  /**
   * @param accepted Actual original queue.submit acceptance.
   * @returns No value; settle only an actually captured plan and clear its encoder/depth loans.
   */
  endFrame(accepted: boolean): void {
    if (!this._captured) {
      this.options.unifiedClouds?.settleFrame(false);
      this.options.temporal?.state.settleFrame(false);
      return;
    }
    this._captured = false;
    this.options.unifiedClouds?.settleFrame(accepted);
    this._unrealDisplay?.endFrame(accepted);
    this.options.pipeline.endFrame(accepted);
  }
  /** Retire consumers before their sampled parents/scratch; caller already settled the actual Scene frame. */
  destroy(): void {
    this._unrealDisplay?.destroy();
    this._alternateDisplay?.destroy();
    this._display?.destroy();
    for (const display of this._flashDisplays) {
      display.destroy();
    }
    this._lightning?.destroy();
    this._weatherComposite?.destroy();
    this._cloudTemporal?.destroy();
    this._cloudTemporal = undefined;
    if (this._cloudView !== undefined) {
      this.options.clouds!.releaseView(this._cloudView);
    }
    this._cloudView = undefined;
    this._volume?.destroy();
    this._atmosphere?.destroy();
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
      this._atmosphere.encode(encoder, this._viewFrame!, this._target!.view, this._controls!, this._bloom);
    } else {
      (this._bloom ? this._bloomCommon! : this._common!).encode(encoder, this._target!.view);
    }
  };
  /**
   * @private Apply native exposure/tone/gamma after common HDR, using only this frame's actual artistic View loan.
   */
  /**
   * @private Integrate admitted homogeneous media after real opaque depth and linear composition.
   */
  private readonly _encodeCloud = (encoder: GPUCommandEncoder): void => {
    if (this.options.unifiedClouds !== undefined) {
      this.options.unifiedClouds.encode(
        encoder,
        this._cloudTarget!.view,
        this._target!.view,
        this.options.depth!.view
      );
    } else if (this._cloudTemporal !== undefined) {
      this._cloudTemporal.beginFrame(this._raster!, this.options.temporal?.geometry.jitter.uv);
      this._cloudComposition[1] = this._cloudTemporal.history.writeIndex;
      this._cloudTemporal.encode(encoder);
    } else {
      this.options.clouds!.encode(encoder, this._cloudView!, this._cloudTarget!.view);
    }
  };
  private readonly _composeWeather = (encoder: GPUCommandEncoder): void => {
    this._weatherComposite!.encode(encoder, this._cloudTarget!.view);
  };
  private readonly _settleCloud = (): void => {
    // The cloud owner also requires markEncoded and the actual accepted native serial.
    this._cloudTemporal!.settle();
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
  private readonly _encodeDisplay = (encoder: GPUCommandEncoder): void => {
    // The fused shader writes pure scene histories before cloud composition in its display-only branch.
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
    const pulse =
      this._lightning?.encode(
        encoder,
        this._displayView!,
        this._cloudTemporal?.history.writeIndex ?? 0,
        this._cloudComposition[0]!,
        temporal?.geometry.jitter.pixels
      ) ?? false;
    if (this._unrealDisplay !== undefined) {
      this._unrealDisplay.encode(encoder, this._presentation!, this._role === 1, pulse);
    } else {
      (pulse
        ? this._flashDisplays[this._role]!
        : this._role === 0
          ? this._display!
          : this._alternateDisplay!
      ).encode(encoder, this._presentation!, this._viewFrame?.values, this.settings);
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
    const weatherQuality = o.clouds?.weatherGpu?.quality;
    const cloudTemporal =
      o.unifiedClouds === undefined &&
      (weatherQuality === 'realtime' ||
        (weatherQuality === undefined && o.clouds !== undefined && temporal !== undefined));
    const separateComposition = cloudTemporal && temporal === undefined;
    // 仅准备当前真实消费者。水面反射/折射、GI/SSR 去噪应先向着色供信号；云独立重建及透明多层另定合成合同。
    const reconstruction = temporal?.strategy.prepare(
      temporal.geometry,
      temporal.state,
      temporal.configuration
    );
    this._reconstruction = reconstruction;
    const temporalStage = reconstruction?.createStage(
      o.settings.unreal ? 'unreal' : 'cesium',
      this._encodeDisplay,
      cloudTemporal,
      weatherQuality === 'reference' || o.unifiedClouds !== undefined ? 'cloudHdr' : 'commonHdr'
    );
    const hasVolumes = (o.volumes?.length ?? 0) > 0;
    const hasClouds = o.clouds !== undefined || o.unifiedClouds !== undefined;
    const displayInput = hasClouds ? 'cloudHdr' : hasVolumes ? 'volumeHdr' : 'commonHdr';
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
      const stages: PostProcessStage[] = [
        {
          contract: new PostProcessStageContract({
            name: 'Common environment HDR',
            phase: 'scene-composite',
            colorInput: 'environment',
            colorOutput: 'commonHdr',
            inputDomain: 'environment-layers',
            outputDomain: 'scene-linear',
            inputResolution: 'internal',
            outputResolution: 'internal',
          }),
          encode: this._encodeCommon,
        },
      ];
      if (cloudTemporal) {
        // Logical previous/current cloud roles belong to the independent cloud owner, never this scene role.
        for (const prefix of ['cloudPrevious', 'cloudCurrent']) {
          for (const [suffix, format] of [
            ['Color', o.clouds?.weatherGpu?.pipeline.cloudBufferFormat ?? 'rgba32float'],
            ['Front', 'r32float'],
            ['Complete', 'rg8unorm'],
            ['Moments', 'rg32float'],
          ] as const) {
            resources.push({
              id: prefix + suffix,
              resourceType: 'texture',
              lifetime: 'history',
              descriptor: {
                domain: 'scene-linear',
                resolution: 'internal',
                width: source.width,
                height: source.height,
                format,
              },
            });
          }
        }
        for (const [id, format] of [
          ['cloudCoverage', source.format],
          ['cloudDepth', o.depth!.format],
        ] as const) {
          resources.push({
            id,
            resourceType: 'texture',
            lifetime: 'imported',
            descriptor: {
              domain: 'scene-linear',
              resolution: 'internal',
              width: source.width,
              height: source.height,
              format,
            },
          });
        }
        stages.push({
          contract: new PostProcessStageContract({
            name: 'Independent cloud temporal reconstruction',
            phase: 'hdr-before-temporal',
            colorInput: 'commonHdr',
            colorOutput: 'cloudCurrentColor',
            inputDomain: 'scene-linear',
            outputDomain: 'scene-linear',
            inputResolution: 'internal',
            outputResolution: 'internal',
            history: true,
            reads: [
              'commonHdr',
              'cloudCoverage',
              'cloudDepth',
              'cloudPreviousColor',
              'cloudPreviousFront',
              'cloudPreviousComplete',
              'cloudPreviousMoments',
            ],
            writes: ['cloudCurrentColor', 'cloudCurrentFront', 'cloudCurrentComplete', 'cloudCurrentMoments'],
          }),
          encode: this._encodeCloud,
          settleFrame: this._settleCloud,
        });
      }
      if (hasClouds && (!cloudTemporal || separateComposition)) {
        resources.push({
          id: 'cloudHdr',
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
            name: separateComposition ? 'Weather temporal composition' : 'Physical cloud integration',
            phase: 'hdr-before-temporal',
            colorInput: 'commonHdr',
            ...(separateComposition ? { reads: ['commonHdr', 'cloudCurrentColor'] } : {}),
            colorOutput: 'cloudHdr',
            inputDomain: 'scene-linear',
            outputDomain: 'scene-linear',
            inputResolution: 'internal',
            outputResolution: 'internal',
          }),
          encode: separateComposition ? this._composeWeather : this._encodeCloud,
        });
      }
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
        if (hasClouds && (!cloudTemporal || separateComposition)) {
          this._cloudTarget = plan.targets.get('cloudHdr')!;
        }
        if (hasVolumes) {
          this._volumeTarget = plan.targets.get('volumeHdr')!;
        }
      } else {
        this._alternatePlan = plan;
      }
    }
    // Both roles share the allocated commonHdr target and borrow scene depth. Only drawing needs the HDR pixels.
    const common = this._prepareCommonHdr();
    if (cloudTemporal) {
      await waitForRenderPreparations([
        common,
        CloudTemporalResolve.create(o.backend, o.clouds!, {
          source: this._target!,
          coverage: source,
          depth: o.depth!,
          signal: o.signal,
        }).then((clouds) => {
          this._cloudTemporal = clouds;
        }),
      ]);
      if (separateComposition) {
        this._weatherComposite = new WeatherCompositePass(
          o.backend,
          this._target!.view,
          this._cloudTemporal!.history.frames.map((f) => f.color.view),
          this._cloudComposition,
          o.signal
        );
        await this._weatherComposite.prepare();
      }
    } else {
      await common;
    }
    if (o.clouds !== undefined && !cloudTemporal) {
      this._cloudView = await o.clouds.prepareView({
        source: this._target!,
        coverage: source,
        depth: o.depth!,
        signal: o.signal,
      });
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
    const first =
      reconstruction?.outputs[0].color ?? this._cloudTarget ?? this._volumeTarget ?? this._target!;
    const alternate = reconstruction?.outputs[1].color;
    // Codex,2026-11-09:fixed roles borrow original commonHDR/motion/history;only the final display creates a native pass.
    const cloud = this._cloudTemporal;
    const roles = reconstruction?.bindColor(
      this._cloudTarget ?? this._target!,
      cloud === undefined
        ? undefined
        : {
            colors: [cloud.history.frames[0].color.view, cloud.history.frames[1].color.view],
            complete: [cloud.history.frames[0].complete.view, cloud.history.frames[1].complete.view],
            composition: this._cloudComposition,
          }
    );
    if (o.clouds?.weatherGpu) {
      this._lightning = new LightningPasses(o.backend, o.clouds.weatherGpu, source.width, source.height);
      await this._lightning.prepare(
        source.view,
        o.depth!.view,
        cloud?.history.frames.map((f) => f.front.view) ?? [],
        o.signal
      );
    }
    if (o.settings.unreal) {
      this._unrealDisplay = new UnrealSdrDisplayConsumer(
        o.backend,
        first,
        this._unreal!,
        1,
        o.signal,
        alternate,
        roles,
        this._lightning?.output
      );
      await this._unrealDisplay.prepare();
    } else {
      if (this._lightning) {
        for (const [role, input] of [first, alternate].entries()) {
          if (!input) {
            continue;
          }
          const reader = new HdrDisplayConsumer(
            o.backend,
            input,
            o.signal,
            roles?.[role],
            this._lightning.output
          );
          this._flashDisplays.push(reader);
          await reader.prepare();
        }
      }
      this._display = new HdrDisplayConsumer(o.backend, first, o.signal, roles?.[0]);
      await this._display.prepare();
      if (alternate !== undefined) {
        this._alternateDisplay = new HdrDisplayConsumer(o.backend, alternate, o.signal, roles?.[1]);
        await this._alternateDisplay.prepare();
      }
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
