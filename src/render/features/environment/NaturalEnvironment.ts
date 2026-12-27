import { WeatherSystem } from '../weather/WeatherSystem.js';
import type { WeatherOperation } from '../../../shared/protocol/WeatherProtocol.js';
import type {
  LightningStrikeRequest,
  WeatherLightningEventDetail,
  WeatherSnapshot,
  WeatherTransitionOptions,
} from '../../../shared/weather/WeatherTypes.js';
import { disabledWeather } from '../../../shared/weather/WeatherConfiguration.js';
import { validateCloudPipeline } from '../../../shared/volume/Clouds.js';
import type { CloudConfiguration } from '../../../shared/volume/Clouds.js';
import {
  resolveVolumetricFroxelProfile,
  validateVolumetricFogPipeline,
} from '../../../shared/volume/VolumetricFog.js';
import type { VolumetricFogConfiguration } from '../../../shared/volume/VolumetricFog.js';
import { CloudEnvironment } from '../volume/clouds/CloudEnvironment.js';
import type {
  CloudDiagnosticCounterSample,
  CloudGpuDiagnostics,
} from '../../../shared/volume/CloudDiagnostics.js';
import type { CloudEnvironmentGeneration } from '../volume/clouds/CloudEnvironment.js';
import { CloudTemporalPlugin } from '../temporalReconstruction/clouds/CloudTemporalPlugin.js';
import type { SceneWindHub } from '../wind/SceneWindHub.js';
import { buildHubEnuRelativeViewProjection, WindSlice2DPass } from '../wind/visualization/WindSlice2DPass.js';
import { WindStreamlinePass } from '../wind/visualization/WindStreamlinePass.js';
// Bounded ordinary environment ownership adapted from accepted Cesium (Apache-2.0).
import { validateVolumePipeline } from '../../../shared/volume/HomogeneousVolume.js';
import type { HomogeneousVolumeConfiguration } from '../../../shared/volume/HomogeneousVolume.js';
import type { EnvironmentConfigurationSnapshot } from '../../../shared/environment/EnvironmentConfiguration.js';
import { Cartesian3, Color } from '@cesium/core';
import type { WebGPUBackend, PreparedSurfaceResize } from '../../gpu/WebGPUBackend.js';
import { SceneColorTarget } from '../../gpu/SceneColorTarget.js';
import type { SceneColorSnapshot, SceneColorFormat } from '../../gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { SceneFrameEffect } from '../../pipeline/contracts/SceneFrameEffect.js';
import type { SceneFrameInputs, FrameView } from '../../pipeline/contracts/FrameView.js';
import type { FrameLoadBudget } from '../../pipeline/FrameLoadBudget.js';
import type { Scene } from '../../scene/Scene.js';
import type { ResourceClient } from '../../resources/ResourceClient.js';
import type { GlobeSurface } from '../globe/GlobeSurface.js';
import {
  EnvironmentConfiguration,
  withEnvironmentWeather,
} from '../../../shared/environment/EnvironmentConfiguration.js';
import type { EnvironmentSnapshot } from '../../../shared/environment/EnvironmentConfiguration.js';
import type { SunConfiguration } from '../../../shared/environment/CelestialConfiguration.js';
import type { ResolvedAtmosphere } from '../../../shared/environment/AtmosphereTypes.js';
import { AtmosphereMedium } from './atmosphere/AtmosphereMedium.js';
import { AtmosphereViewRenderer } from './atmosphere/AtmosphereViewRenderer.js';
import { NaturalCelestialState } from './celestial/NaturalCelestialState.js';
import NaturalLightingState from './lighting/NaturalLightingState.js';
import { AtmosphereComposite } from '../postProcess/hdr/AtmosphereComposite.js';
import type { AtmosphereDisplayInput, AtmosphereHdrProfile } from '../postProcess/hdr/AtmosphereComposite.js';
import { SurfaceColorState } from '../../pipeline/SurfaceColorState.js';
import type { PreparedSurfaceColor } from '../../pipeline/SurfaceColorState.js';
import { HdrConfiguration } from '../../../shared/postProcess/HdrConfiguration.js';
import type { HdrConfigurationSnapshot } from '../../../shared/postProcess/HdrTypes.js';
import type { HdrState } from '../../../shared/postProcess/HdrState.js';
import { CesiumHdrSettings } from '../postProcess/hdr/CesiumHdrSettings.js';
import type { CesiumHdrSettingsSnapshot } from '../postProcess/hdr/CesiumHdrSettings.js';
import { HdrScenePasses } from '../postProcess/hdr/HdrScenePasses.js';
import { PostProcessPipeline } from '../postProcess/PostProcessPipeline.js';
import { UnrealSdrSettings } from '../postProcess/hdr/unreal/UnrealSdrSettings.js';
import { decodeSceneSrgb, SCENE_COLOR_SCALE } from '../../../shared/color/SceneColorEncoding.js';
import { GlobeLightingUniforms } from './lighting/GlobeLightingUniforms.js';
import { CelestialEnvironment } from './celestial/CelestialEnvironment.js';
import { CelestialTargets } from './celestial/CelestialTargets.js';
import { CelestialComposite } from '../postProcess/hdr/CelestialComposite.js';
import { AtmosphereCelestialTransmissionPass } from './atmosphere/AtmosphereCelestialTransmissionPass.js';
import { SunBloomRenderer } from '../postProcess/bloom/SunBloomRenderer.js';
import { SolarBloomRegion } from '../postProcess/bloom/SolarBloomRegion.js';
import { AntiAliasingConfiguration } from '../../../shared/postProcess/AntiAliasingConfiguration.js';
import type { AntiAliasingSnapshot } from '../../../shared/postProcess/AntiAliasingConfiguration.js';
import type { AntiAliasingState } from '../../../shared/postProcess/AntiAliasingState.js';
import { TemporalSceneHistory } from '../temporalReconstruction/TemporalSceneHistory.js';
import type { TemporalSceneHistoryEntry } from '../temporalReconstruction/TemporalSceneHistory.js';
import type { TemporalFrameInput } from '../temporalReconstruction/TemporalFrameState.js';
import { TemporalResolveRoles } from '../temporalReconstruction/TemporalResolveRoles.js';
import { sceneTaaStrategy } from '../temporalReconstruction/TemporalDisplayResolve.js';

interface Record {
  volumes: readonly HomogeneousVolumeConfiguration[];
  clouds: CloudConfiguration;
  readonly cloudConfigBox: { value: CloudConfiguration };
  volumetricFog: VolumetricFogConfiguration;
  readonly volumetricFogBox: { value: VolumetricFogConfiguration };
  readonly cloudGeneration: CloudEnvironmentGeneration | undefined;
  readonly temporal: TemporalSceneHistoryEntry | undefined;
  aaConfiguration: AntiAliasingSnapshot;
  aaRevision: number;
  readonly id: number;
  readonly target: SceneColorTarget;
  readonly source: SceneColorSnapshot;
  readonly depth: SceneDepthSnapshot | undefined;
  readonly view: AtmosphereViewRenderer | undefined;
  readonly composite: AtmosphereComposite | undefined;
  readonly celestialComposite: CelestialComposite | undefined;
  readonly bodies: CelestialTargets;
  readonly transmission: AtmosphereCelestialTransmissionPass | undefined;
  readonly bloom: SunBloomRenderer | undefined;
  readonly bloomRequested: boolean;
  readonly color: PreparedSurfaceColor;
  readonly linearSdr: boolean;
  readonly sdrTemporal: TemporalResolveRoles | undefined;
  readonly sdrCompositeTarget: SceneColorTarget | undefined;
  readonly hdr: HdrScenePasses | undefined;
  readonly lighting: GlobeLightingUniforms | undefined;
  hdrSettings: CesiumHdrSettingsSnapshot;
  hdrRevision: number;
  atmosphereProfile: AtmosphereHdrProfile | undefined;
  readonly clear: GPUColorDict;
  readonly background: number[];
  resolved: ResolvedAtmosphere;
  activeRevision: number | undefined;
}
/** Opaque resize consumer token; only its creating owner may publish/discard it. */
export interface PreparedEnvironmentResize {
  readonly epoch: number;
  readonly surface: PreparedSurfaceResize;
  readonly record: Record;
}
interface Preparation {
  readonly controller: AbortController;
  readonly epoch: number;
  promise: Promise<void>;
}
export interface NaturalEnvironmentOptions {
  readonly backend: WebGPUBackend;
  readonly scene: Scene;
  readonly resources: ResourceClient;
  readonly globe?: GlobeSurface | undefined;
  readonly budget: FrameLoadBudget;
  readonly colors: SurfaceColorState;
  readonly onLightning?: (
    detail: import('../../../shared/weather/WeatherTypes.js').WeatherLightningEventDetail
  ) => void;
  readonly onWeatherState?: (snapshot: WeatherSnapshot) => void;
  readonly onState: (snapshot: EnvironmentSnapshot) => void;
  readonly onHdrState?: (snapshot: HdrState) => void;
  readonly onAntiAliasingState?: (snapshot: AntiAliasingState) => void;
  readonly windHub?: SceneWindHub | undefined;
}

/** Actual same-frame environment with one current/pending transition, independent of frame admission and GPU submission. */
export class NaturalEnvironment implements SceneFrameEffect {
  private readonly _aaConfiguration = new AntiAliasingConfiguration();
  private _aaConfigured = false;
  private _aaError: unknown;
  private _activeAa: AntiAliasingSnapshot | undefined;
  private _activeAaRevision: number | undefined;
  private _frameAa: AntiAliasingSnapshot | undefined;
  private _frameAaRevision = 0;
  private _announcedAaStatus: AntiAliasingState['status'] | undefined;
  private _announcedAaRevision = -1;
  private _announcedActiveAa: number | undefined;
  private readonly _onAntiAliasingState: ((state: AntiAliasingState) => void) | undefined;
  private _temporal: TemporalSceneHistory | undefined;
  private _temporalInput: TemporalFrameInput | undefined;
  private _temporalAtmosphereKey: string | undefined;
  private readonly _backend: WebGPUBackend;
  private readonly _scene: Scene;
  private readonly _budget: FrameLoadBudget;
  private readonly _onState: (snapshot: EnvironmentSnapshot) => void;
  readonly weather: WeatherSystem;
  private readonly _onWeatherState: ((snapshot: WeatherSnapshot) => void) | undefined;
  private _lastWeather: WeatherSnapshot | undefined;
  private _finishWeather = false;
  private readonly _configuration = new EnvironmentConfiguration();
  private readonly _celestial: NaturalCelestialState;
  private readonly _lightState = new NaturalLightingState();
  private readonly _hdrConfiguration = new HdrConfiguration();
  private readonly _hdrSettings = new CesiumHdrSettings();
  private readonly _postProcess: PostProcessPipeline;
  private readonly _colors: SurfaceColorState;
  private _unrealSettings: UnrealSdrSettings | undefined;
  private _lightingRequested = false;
  private readonly _onHdrState: ((state: HdrState) => void) | undefined;
  private _hdrConfigured = false;
  private _activeHdr: HdrConfigurationSnapshot | undefined;
  private _activeHdrRevision: number | undefined;
  private _frameHdr: CesiumHdrSettingsSnapshot | undefined;
  private _frameHdrRevision = 0;
  private _announcedHdrStatus: HdrState['status'] | undefined;
  private _announcedHdrRevision = -1;
  private _announcedActiveHdr: number | undefined;
  private readonly _bodies: CelestialEnvironment;
  private readonly _clouds: CloudEnvironment;
  private _globe: GlobeSurface | undefined;
  private readonly _emission = new Cartesian3();
  private readonly _light = {
    direction: undefined as Cartesian3 | undefined,
    color: new Color(1, 1, 1, 1),
    intensity: 2,
    illuminanceLux: undefined as number | undefined,
  };
  private readonly _display: AtmosphereDisplayInput;
  private readonly _acquire: () => boolean;
  private readonly _bloomRegion = new SolarBloomRegion();
  private readonly _transScissor: [number, number, number, number] = [0, 0, 0, 0];
  private _nextRecord = 0;
  private _bloomRecord = -1;
  private _bloomView = -1;
  private _bloomProjection = -1;
  private _bloomCelestial = -1;
  private _bloomConfiguration = -1;
  private readonly _windHub: SceneWindHub | undefined;
  private _windSlicePass: WindSlice2DPass | undefined;
  private _windStreamlinePass: WindStreamlinePass | undefined;
  private readonly _windViewProj = new Float32Array(16);
  private readonly _windCamEnu: [number, number, number] = [0, 0, 0];
  private _lastWindTimeSec: number | undefined;
  private _medium: AtmosphereMedium | undefined;
  private _current: Record | undefined;
  private _ready: Record | undefined;
  private _preparation: Preparation | undefined;
  // Codex,2026-11-01:direct restoration owns prepared raw readers too,but no color target,executor or empty postprocess pass.
  private _directColor: PreparedSurfaceColor | undefined;
  // Raw imagery is blended in float before the existing display pass. UNORM
  // accumulation changes up to11levels when identical inputs split101/15ways.
  private _imageryComposition = false;
  private _hasModels = false;
  private _resizeAbort: AbortController | undefined;
  private _resizeReady: PreparedEnvironmentResize | undefined;
  private _resizePreparing = false;
  private _resizeSurface: PreparedSurfaceResize | undefined;
  private _resizeWork: Promise<PreparedEnvironmentResize | undefined> | undefined;
  private _epoch = 0;
  private _needsPrepare = false;
  private _destroyed = false;
  private _error: unknown;
  private _lightDirty = true;
  private _seenMediumGeneration: number | undefined;
  private _frameRecord: Record | undefined;
  private _frameStart: number | undefined;
  private _frameRevision = 0;
  private _compositeEncoded = false;
  private _announcedStatus: EnvironmentSnapshot['status'] | undefined;
  private _announcedRevision = -1;
  private _announcedGeneration: number | undefined;
  /**
   * @param options Existing Scene/Backend/budget and low-frequency actual state notification. Construction allocates no native resource.
   */
  constructor(options: NaturalEnvironmentOptions) {
    this._celestial = new NaturalCelestialState(options.scene.computeCelestialRotation);
    this._backend = options.backend;
    this._scene = options.scene;
    this._budget = options.budget;
    this._onState = options.onState;
    this.weather = new WeatherSystem(options.scene.camera.ellipsoid, options.onLightning);
    this._onWeatherState = options.onWeatherState;
    this._globe = options.globe;
    this._colors = options.colors;
    this._postProcess = new PostProcessPipeline(options.backend);
    this._onHdrState = options.onHdrState;
    this._onAntiAliasingState = options.onAntiAliasingState;
    this._bodies = new CelestialEnvironment(options.backend, options.resources, this._onBodiesChanged);
    this._clouds = new CloudEnvironment(options.backend, options.resources);
    this._display = {
      revision: 0,
      lightRevision: 0,
      exposureMultiplier: this._configuration.exposureMultiplier,
      sunExposureMultiplier: this._configuration.exposureMultiplier,
      moonExposureMultiplier: this._configuration.exposureMultiplier,
      skyEnabled: true,
      background: options.scene.backgroundColor,
    };
    this._acquire = () => this._budget.tryAcquirePreparationSlot();
    this._windHub = options.windHub;
  }
  /** Authoritative Scene-Worker wind hub attached to this environment, if provided. */
  get windHub(): SceneWindHub | undefined {
    return this._windHub;
  }
  /** Notify environment after `SceneWindHub.configure()` so solvers, visualization passes, and FrameEffect align cleanly. */
  notifyWindChanged(): void {
    if (this._destroyed || this._windHub === undefined) {
      return;
    }
    const cfg = this._windHub.configuration;
    if (cfg.enabled) {
      void this._windHub.prepareActiveSolver();
      const vis = cfg.visualization;
      if (vis.sliceEnabled) {
        this._windSlicePass ??= new WindSlice2DPass(this._backend, this._windHub);
        void this._windSlicePass.prepare(this._backend.format, 'depth32float');
      }
      if (vis.streamlinesEnabled) {
        this._windStreamlinePass ??= new WindStreamlinePass(this._backend, this._windHub);
        void this._windStreamlinePass.prepare(this._backend.format, 'depth32float', vis.streamlineCount);
      }
    }
    this._refreshEffect();
  }
  /** Force active 3D wind streamlines to re-seed cleanly without cross-domain streak artifacts. */
  resetWindStreamlines(): void {
    this._windStreamlinePass?.resetTrails();
  }
  /** Receive a complete already captured replacement at the Worker HDR boundary.
   * @param value Full requested Cesium/UE config data; unknown wire data is normalized once here.
   * @returns Requested versus actually accepted state; preparation continues without occupying the API request.
   * @throws Original config/joint-exposure admission error before mutation, or a destroyed-owner error.
   */
  configureHdr(value: unknown): HdrState {
    if (this._destroyed) {
      throw new Error('Natural environment is destroyed.');
    }
    const next = HdrConfiguration.normalize(value, this._hdrConfiguration.getSnapshot());
    const previous = this._hdrSettings.getSnapshot();
    validateVolumePipeline(
      this._configuration.getSnapshot(),
      next.enabled,
      this._aaConfiguration.getSnapshot().mode
    );
    validateCloudPipeline(
      this._configuration.getSnapshot(),
      next.enabled,
      this._aaConfiguration.getSnapshot().mode
    );
    validateVolumetricFogPipeline(this._configuration.getSnapshot(), next.enabled);
    // Derive UE controls once at the receiving boundary, before requested or
    // current state changes. Structural sharing keeps exposure-only LUT data.
    if (next.enabled && next.pipeline === 'unreal') {
      const settings = this._unrealSettings ?? new UnrealSdrSettings();
      settings.update(next.unreal, this._admitUnrealExposure);
      this._unrealSettings = settings;
    }
    this._hdrConfigured = true;
    if (!this._hdrConfiguration.adopt(next) && this._error === undefined) {
      this._refreshEffect();
      this._announceHdr();
      return this.hdrSnapshot();
    }
    this._hdrSettings.update(this._hdrConfiguration.getSnapshot());
    const settings = this._hdrSettings.getSnapshot();
    this._error = undefined;
    if (previous.inputProfile !== settings.inputProfile) {
      this._epoch++;
      this._preparation?.controller.abort();
      this._resizeAbort?.abort();
      this._discardResizeReady();
      this._discardReady();
    }
    for (const record of [this._current, this._ready, this._resizeReady?.record]) {
      if (record !== undefined) {
        this._applyHdr(record, settings);
      }
    }
    this._refreshEffect();
    this._announceHdr();
    return this.hdrSnapshot();
  }
  /**
   * @returns Independent low-rate requested/active data; only real accepted rendering advances activeRevision.
   */
  hdrSnapshot(): HdrState {
    return {
      revision: this._hdrConfiguration.revision,
      requested: this._hdrConfiguration.getSnapshot(),
      status: this._hdrStatus(),
      activeRevision: this._activeHdrRevision,
      active: this._activeHdr,
      error: this._error === undefined ? undefined : String(this._error),
    };
  }
  cloudDiagnosticsSnapshot(): CloudGpuDiagnostics | undefined {
    return this._current?.hdr?.cloudDiagnosticsSnapshot();
  }
  requestCloudDiagnostics(): Promise<CloudDiagnosticCounterSample | undefined> {
    if (this._current?.hdr === undefined) {
      return Promise.resolve(undefined);
    }
    return this._current.hdr.requestCloudDiagnostics();
  }
  /** Capture a new AA request at the sole Worker configuration boundary.
   * @param value New supported Off/TAA controls.
   * @returns Requested/last accepted state,without waiting for GPU preparation.
   * @throws Original configuration or enabled-HDR admission error before mutation.
   */
  configureAntiAliasing(value: unknown): AntiAliasingState {
    if (this._destroyed) {
      throw new Error('Natural environment is destroyed.');
    }
    const previous = this._aaConfiguration.getSnapshot();
    const next = AntiAliasingConfiguration.normalize(value, previous);
    validateVolumePipeline(
      this._configuration.getSnapshot(),
      this._hdrConfiguration.getSnapshot().enabled,
      next.mode
    );
    validateCloudPipeline(
      this._configuration.getSnapshot(),
      this._hdrConfiguration.getSnapshot().enabled,
      next.mode
    );
    validateVolumetricFogPipeline(
      this._configuration.getSnapshot(),
      this._hdrConfiguration.getSnapshot().enabled
    );
    this._aaConfigured = true;
    const retry = this._aaError !== undefined;
    if (!this._aaConfiguration.adopt(next) && !retry) {
      this._refreshEffect();
      this._announceAntiAliasing();
      return this.antiAliasingSnapshot();
    }
    this._aaError = undefined;
    if (retry) {
      this._error = undefined;
    }
    if (next.mode === 'taa') {
      this._ensureTemporal();
    }
    if (previous.mode !== next.mode || retry) {
      this._epoch++;
      this._preparation?.controller.abort();
      this._resizeAbort?.abort();
      this._discardResizeReady();
      this._discardReady();
    }
    for (const record of [this._current, this._ready, this._resizeReady?.record]) {
      if (record !== undefined) {
        this._applyAntiAliasing(record, this._aaConfiguration.getSnapshot());
      }
    }
    this._refreshEffect();
    this._announceAntiAliasing();
    return this.antiAliasingSnapshot();
  }
  /**
   * @returns Explicit requested/accepted data,never a native resource or per-frame diagnostic.
   */
  antiAliasingSnapshot(): AntiAliasingState {
    return {
      revision: this._aaConfiguration.revision,
      requested: this._aaConfiguration.getSnapshot(),
      status: this._antiAliasingStatus(),
      activeRevision: this._activeAaRevision,
      active: this._activeAa,
      error: this._aaError === undefined ? undefined : String(this._aaError),
    };
  }
  /**
   * @returns No value;an explicit cut invalidates history without changing Camera or allocating storage.
   */
  resetAntiAliasingHistory(): void {
    const current = this._current?.temporal;
    if (current !== undefined) {
      current.geometry.history.invalidate('camera-cut');
      current.geometry.jitter.reset();
    }
    this._current?.hdr?.invalidateTemporalLayer('camera-cut');
  }
  /** Complete public replacement at Worker ingress. Numeric edits preserve prepared programs and physical generations.
   * @param value New environment data; normalization/derivation occurs here, outside frame execution.
   * @returns Current requested/active status; receipt is not proof of presented pixels.
   * @throws TypeError for invalid input before publication, or Error for a destroyed owner.
   */
  configure(value: unknown): EnvironmentSnapshot {
    return this._configureCaptured(
      EnvironmentConfiguration.normalize(value, this._configuration.getSnapshot())
    );
  }
  configureCaptured(value: EnvironmentConfigurationSnapshot): EnvironmentSnapshot {
    return this._configureCaptured(value);
  }
  triggerLightning(request: LightningStrikeRequest): WeatherLightningEventDetail {
    // A clock command can precede this RPC between two rendered frames.
    const time = this._scene.clock.currentTime;
    this.weather.advance(time.dayNumber * 86400 + time.secondsOfDay);
    return this.weather.triggerLightning(request, this._scene.camera.frameView.positionWC);
  }

  changeWeather(op: Exclude<WeatherOperation, { type: 'queryWeatherAt' | 'triggerLightning' }>): void {
    const weather = this.weather.requested(op);
    const transition = op.type === 'transitionWeather' ? op.options : undefined;
    const keep =
      op.type === 'setWeatherZones' ||
      op.type === 'upsertWeatherZone' ||
      op.type === 'removeWeatherZone' ||
      op.type === 'setWeatherQuality';
    const moving =
      transition !== undefined ? transition.durationSeconds > 0 : keep && this.weather.transitionProgress < 1;
    this._configureCaptured(
      withEnvironmentWeather(this._configuration.getSnapshot(), weather, moving),
      transition,
      keep
    );
  }
  weatherSnapshot(): WeatherSnapshot {
    const camera = this._scene.camera;
    const p = camera.positionCartographic;
    const status = this.weather.configuration.enabled
      ? this.weather.assetError !== undefined
        ? 'failed'
        : this.weather.loading
          ? 'preparing'
          : this._status()
      : 'disabled';
    const error =
      status === 'failed'
        ? this.weather.assetError === undefined
          ? this.snapshot().error
          : String(this.weather.assetError)
        : undefined;
    return this.weather.snapshot(
      status,
      error,
      ((p?.longitude ?? 0) * 180) / Math.PI,
      ((p?.latitude ?? 0) * 180) / Math.PI,
      p?.height ?? 0,
      camera.frameView.viewRevision,
      this._scene.timestamp
    );
  }
  private _configureCaptured(
    next: EnvironmentConfigurationSnapshot,
    transition?: WeatherTransitionOptions,
    keep = false
  ): EnvironmentSnapshot {
    if (this._destroyed) {
      throw new Error('Natural environment is destroyed.');
    }
    const previousConfiguration = this._configuration.getSnapshot();
    const previous = this._configuration.getResolved();
    const previousLayout = this._configuration.bodyLayoutKey;
    const previousBloom = this._configuration.bloomEnabled;
    const previousVolumes = this._configuration.getSnapshot().volumes.length > 0;
    const previousClouds = previousConfiguration.clouds;
    const previousVolumetricFog = previousConfiguration.volumetricFog;
    const changed = this._configuration.updateCaptured(next, this._admitEnvironmentExposure);
    if (!changed && transition === undefined) {
      return this.snapshot();
    }
    const configuration = this._configuration.getSnapshot();
    const weather = configuration.weather ?? disabledWeather;
    if (
      transition !== undefined ||
      JSON.stringify(previousConfiguration.weather) !== JSON.stringify(configuration.weather)
    ) {
      const time = this._scene.clock.currentTime;
      this.weather.advance(time.dayNumber * 86400 + time.secondsOfDay);
      this.weather.configure(weather, transition, keep, false);
    }
    const previousWeather = previousConfiguration.weather ?? disabledWeather;
    const weatherPipelineChanged =
      weather.enabled !== previousWeather.enabled ||
      (weather.enabled &&
        (weather.quality !== previousWeather.quality ||
          weather.assetBaseUrl !== previousWeather.assetBaseUrl));
    if (this._temporalInput !== undefined) {
      const atmosphere = configuration.atmosphere;
      const key = JSON.stringify(atmosphere);
      if (key !== this._temporalAtmosphereKey) {
        this._temporalInput.atmosphereConfiguration = atmosphere;
        this._temporalAtmosphereKey = key;
      }
      if (
        _celestialAppearanceChanged(previousConfiguration.sun, configuration.sun) ||
        _celestialAppearanceChanged(previousConfiguration.moon, configuration.moon)
      ) {
        this._temporalInput.celestialAppearanceRevision = this._configuration.revision;
      }
    }
    const resolved = this._configuration.getResolved();
    const clouds = configuration.clouds;
    const cloudsEnabledChanged = previousClouds.enabled !== clouds.enabled;
    const cloudsQualityChanged =
      clouds.enabled && previousClouds.enabled && previousClouds.quality !== clouds.quality;
    const volumetricFog = configuration.volumetricFog;
    const volumetricFogEnabledChanged = previousVolumetricFog.enabled !== volumetricFog.enabled;
    const volumetricFogQualityChanged =
      volumetricFog.enabled &&
      previousVolumetricFog.enabled &&
      previousVolumetricFog.quality !== volumetricFog.quality;
    const structural =
      weatherPipelineChanged ||
      cloudsEnabledChanged ||
      cloudsQualityChanged ||
      volumetricFogEnabledChanged ||
      volumetricFogQualityChanged ||
      previousVolumes !== this._configuration.getSnapshot().volumes.length > 0 ||
      previous.enabled !== resolved.enabled ||
      (resolved.enabled && previous.mediumKey !== resolved.mediumKey) ||
      previousLayout !== this._configuration.bodyLayoutKey ||
      previousBloom !== this._configuration.bloomEnabled;
    this._lightDirty = true;
    this._error = undefined;
    this._display.revision = this._configuration.revision;
    this._display.exposureMultiplier = this._configuration.exposureMultiplier;
    this._display.skyEnabled = configuration.sky;
    this._display.skyRadianceScale = resolved.color.skyRadianceScale;
    this._display.spaceBackgroundScale = resolved.color.spaceBackgroundScale;
    const { sun, moon } = configuration;
    this._display.solarHaloScale = sun === undefined ? 1 : sun.scale * sun.halo.scale;
    this._display.solarHaloIntensity = sun?.halo.intensity ?? 1;
    this._display.lunarHaloScale = moon === undefined ? 1 : moon.scale * moon.halo.scale;
    this._display.lunarHaloIntensity = moon?.halo.intensity ?? 1;
    this._configureLight();
    this._bodies.setPerspective(
      this._scene.camera.frameView.depthConvention === 'reverse-z-infinite-perspective'
    );
    this._bodies.configure(configuration, this._light);
    this._configureBloom(this._current?.bloom);
    this._configureBloom(this._ready?.bloom);
    this._configureBloom(this._resizeReady?.record.bloom);
    if (structural) {
      this._epoch++;
      this._preparation?.controller.abort();
      this._resizeAbort?.abort();
      this._discardResizeReady();
      this._discardReady();
    }
    if (!resolved.enabled) {
      this._medium?.destroy();
      this._medium = undefined;
      this._seenMediumGeneration = undefined;
    }
    const volumes = this._configuration.getSnapshot().volumes;
    const cloudContentChanged =
      !cloudsEnabledChanged &&
      !cloudsQualityChanged &&
      clouds.enabled &&
      JSON.stringify(previousClouds) !== JSON.stringify(clouds);
    const volumetricFogContentChanged =
      !volumetricFogEnabledChanged &&
      !volumetricFogQualityChanged &&
      volumetricFog.enabled &&
      JSON.stringify(previousVolumetricFog) !== JSON.stringify(volumetricFog);
    const physicalLightChanged =
      JSON.stringify(previousConfiguration.light) !== JSON.stringify(configuration.light) ||
      JSON.stringify(previousConfiguration.sun) !== JSON.stringify(configuration.sun) ||
      JSON.stringify(previousConfiguration.moon) !== JSON.stringify(configuration.moon) ||
      previousConfiguration.naturalLighting.moonEnabled !== configuration.naturalLighting.moonEnabled ||
      previousConfiguration.naturalLighting.moonIlluminanceLux !==
        configuration.naturalLighting.moonIlluminanceLux ||
      previousConfiguration.naturalLighting.moonColor.red !== configuration.naturalLighting.moonColor.red ||
      previousConfiguration.naturalLighting.moonColor.green !== configuration.naturalLighting.moonColor.green ||
      previousConfiguration.naturalLighting.moonColor.blue !== configuration.naturalLighting.moonColor.blue ||
      JSON.stringify(previousConfiguration.naturalLighting.moonDirectionWC) !==
        JSON.stringify(configuration.naturalLighting.moonDirectionWC);
    for (const record of [this._current, this._ready, this._resizeReady?.record]) {
      if (record !== undefined && record.volumes.length > 0 === volumes.length > 0) {
        record.volumes = volumes;
        record.hdr?.configureVolumes(volumes);
      }
      if (
        record !== undefined &&
        (record.cloudGeneration !== undefined) === clouds.enabled &&
        (!clouds.enabled || record.clouds.quality === clouds.quality)
      ) {
        record.clouds = clouds;
        record.cloudConfigBox.value = clouds;
        if (cloudContentChanged) {
          record.hdr?.invalidateTemporalLayer('cloud-content');
        } else if (physicalLightChanged) {
          record.hdr?.invalidateTemporalLayer('light-configuration');
        }
      }
      if (
        record !== undefined &&
        record.volumetricFog.enabled === volumetricFog.enabled &&
        (!volumetricFog.enabled || record.volumetricFog.quality === volumetricFog.quality)
      ) {
        record.volumetricFog = volumetricFog;
        record.volumetricFogBox.value = volumetricFog;
        if (volumetricFogContentChanged || physicalLightChanged) {
          record.hdr?.invalidateVolumetricFog();
        }
      }
    }
    this._syncRecordExposure();
    if (!this._requiresFrameEffect) {
      this._refreshEffect();
    } else {
      this._backend.setFrameEffect(this);
      if (resolved.enabled) {
        this._medium ??= new AtmosphereMedium(this._backend);
        this._medium.request(resolved);
      }
      // A disabled atmosphere has no medium consumer. Quality/style edits must publish requested metadata without waiting for an irrelevant LUT identity, including across a concurrent same-view resize.
      if (
        this._current?.resolved.enabled === resolved.enabled &&
        (!resolved.enabled || this._current.resolved.mediumKey === resolved.mediumKey)
      ) {
        this._current.resolved = resolved;
      }
      if (
        this._ready?.resolved.enabled === resolved.enabled &&
        (!resolved.enabled || this._ready.resolved.mediumKey === resolved.mediumKey)
      ) {
        this._ready.resolved = resolved;
      }
      this._requestPreparation();
    }
    this._announce();
    return this.snapshot();
  }
  /** Existing complete current target for the active frame; absent means Backend uses its unchanged direct path. */
  get surface(): SceneColorSnapshot | undefined {
    return this._frameRecord?.source;
  }
  /**
   * @returns Actual Scene background for a non-atmospheric surface; atmosphere keeps transparent coverage for its physical composite.
   */
  get surfaceClear(): GPUColorDict | undefined {
    const frame = this._frameRecord;
    if (frame?.view !== undefined || (frame?.volumes.length ?? 0) > 0) {
      return undefined;
    }
    if (frame?.hdr !== undefined || frame?.linearSdr) {
      this._updateClear(frame);
      return frame.clear;
    }
    return this._scene.backgroundColor;
  }
  /** Revoke or replace the actual opaque surface at the same Scene ownership boundary as geometry/input.
   * Modification: Codex, 2026-10-30 — a removed Globe must not remain a celestial ellipsoid occluder through a retained environment reference.
   * Modification: Codex,2026-11-02 — actual Globe removal also retires its raw-imagery floating-composition requirement.
   * @param globe Current Scene surface, or undefined before its real removal/destruction.
   * @returns No value; the next numeric update observes this actual owner identity change.
   */
  setGlobe(globe: GlobeSurface | undefined): void {
    this._globe = globe;
    const lighting = globe?.enableLighting ?? false;
    const composition = this._imageryComposition;
    if (globe === undefined) {
      this._imageryComposition = false;
    }
    if (lighting === this._lightingRequested && composition === this._imageryComposition) {
      return;
    }
    this._lightingRequested = lighting;
    this._epoch++;
    this._preparation?.controller.abort();
    this._resizeAbort?.abort();
    this._discardResizeReady();
    this._discardReady();
    this._error = undefined;
    this._refreshEffect();
  }
  /** Model factors are linear. Change storage only on the first add or last removal. */
  setModelPresence(present: boolean): void {
    if (this._hasModels === present) {
      return;
    }
    this._hasModels = present;
    if (!this._lightingRequested && !this._hdrSettings.getSnapshot().configuration.enabled) {
      this._invalidateColorSurface();
    }
  }
  /** Keep real imagery batches in floating storage until the existing final display conversion.
   * Modification: Codex,2026-11-02;fixed real texels differ11UNORM levels across101/15batches,so the imagery-owner boundary requires floating accumulation even with HDR disabled.
   * @returns No value;one structural preparation on attachment,not a frame-time layer scan or parameter check.
   * @throws Native preparation failures are reported through the existing environment error/state boundary.
   */
  requireImageryComposition(): void {
    if (this._imageryComposition) {
      return;
    }
    this._imageryComposition = true;
    this._invalidateColorSurface();
  }

  private _invalidateColorSurface(): void {
    this._epoch++;
    this._preparation?.controller.abort();
    this._resizeAbort?.abort();
    this._discardResizeReady();
    this._discardReady();
    this._error = undefined;
    this._refreshEffect();
  }
  /**
   * @returns Independent explicit requested/active metadata only; no per-frame diagnostic snapshot is created.
   */
  snapshot(): EnvironmentSnapshot {
    const error = this._error ?? this._bodies.error;
    return {
      revision: this._configuration.revision,
      requested: this._configuration.getSnapshot(),
      status: this._status(),
      error: error === undefined ? undefined : error instanceof Error ? error.message : String(error),
      mediumGeneration: this._current?.view?.outputs[0]?.generation,
      activeRevision: this._current?.activeRevision,
    };
  }
  /** Adopt complete surface/source/attachment contracts before the Scene collects its actual draw batches.
   * @returns No value; only ready retained state is adopted,and no native resource/program/binding is prepared here.
   * Modification: Codex,2026-10-30 — real linear source banks may change batch count,so adoption precedes packet collection.
   */
  prepareFrame(): void {
    if (this._finishWeather) {
      this._finishWeather = false;
      this._configureCaptured(
        withEnvironmentWeather(this._configuration.getSnapshot(), this.weather.configuration)
      );
    }
    if (this._ready !== undefined) {
      const next = this._ready;
      this._ready = undefined;
      next.target.publish(next.source);
      this._colors.adopt(next.color);
      this._temporal?.adopt(next.temporal);
      const previous = this._current;
      this._current = next;
      if (previous !== undefined) {
        this._releaseRecord(previous, previous.view !== next.view);
      }
      // Codex,2026-11-12:the new record has no depth reader;retire this environment's old borrow only after its consumers.
      if (next.depth === undefined) {
        this._backend.releaseIndexedDepth(this);
      }
      if (this._directColor !== undefined) {
        this._colors.release(this._directColor);
        this._directColor = undefined;
      }
    }
  }
  /** Begin real physical dependencies after the Scene has collected the newly adopted draw list.
   * @param encoder Sole original Scene encoder.
   * @param inputs Actual view/depth loan,consumed synchronously.
   * @returns No value; stable frames use prepared numeric storage and native bindings.
   * Modification: Codex,2026-11-02;raw imagery composition has no celestial consumer. Keep actual requested and still-retained environment/light/HDR dependencies live through structural replacement.
   */
  beginFrame(encoder: GPUCommandEncoder, inputs: SceneFrameInputs): void {
    if (this.weather.configuration.enabled) {
      const time = this._scene.clock.currentTime;
      const wasMoving = this.weather.transitionProgress < 1;
      this.weather.advance(time.dayNumber * 86400 + time.secondsOfDay);
      const camera = this._scene.camera;
      const geo = camera.positionCartographic;
      this.weather.advanceLightning(
        camera.frameView.positionWC,
        ((geo?.longitude ?? 0) * 180) / Math.PI,
        ((geo?.latitude ?? 0) * 180) / Math.PI
      );
      this._finishWeather =
        wasMoving &&
        this.weather.transitionProgress === 1 &&
        (this.weather.material.cloudCoverage * this.weather.material.cloudDensityScale === 0 ||
          this.weather.zones.length > 0);
    }
    this._frameStart = this._backend.frameSubmissionSerial;
    const windTimeSec = this._scene.timestamp * 0.001;
    this._windHub?.beginFrame(windTimeSec, encoder);
    if (this._windHub !== undefined && this._windHub.configuration.enabled) {
      const vis = this._windHub.configuration.visualization;
      if (vis.streamlinesEnabled) {
        this._windStreamlinePass ??= new WindStreamlinePass(this._backend, this._windHub);
        const dtSec =
          this._lastWindTimeSec === undefined
            ? 1 / 60
            : Math.min(0.05, Math.max(0.002, windTimeSec - this._lastWindTimeSec));
        this._windStreamlinePass.encodeStep(encoder, dtSec, vis);
      }
    }
    this._lastWindTimeSec = windTimeSec;
    this._frameRevision = this._configuration.revision;
    this._compositeEncoded = false;
    this._frameRecord = this._current;
    this._frameAa = this._frameRecord?.aaConfiguration ?? this._aaConfiguration.getSnapshot();
    this._frameAaRevision = this._frameRecord?.aaRevision ?? this._aaConfiguration.revision;
    this._frameHdr = this._frameRecord?.hdrSettings ?? this._hdrSettings.getSnapshot();
    this._frameHdrRevision = this._frameRecord?.hdrRevision ?? this._hdrConfiguration.revision;
    this._display.hdrProfile = this._frameRecord?.atmosphereProfile;
    this._display.surfaceExposureMultiplier =
      this._frameRecord?.hdr?.surfaceExposureMultiplier ??
      (this._frameRecord?.lighting === undefined
        ? undefined
        : this._configuration.exposureMultiplier / this._configuration.surfacePreExposure);
    const frame = this._frameRecord;
    // Dispatch actual consumers,not parameter validation: a raw replacement
    // may still be waiting while the previous lit/sky/body frame is drawable.
    // Pure raw FP16 accumulation must not trigger Sun/Moon or light work.
    if (
      this._configuration.effectEnabled ||
      this._lightingRequested ||
      this._frameHdr!.configuration.enabled ||
      frame?.view !== undefined ||
      frame?.lighting !== undefined ||
      (frame?.bodies.layout ?? 0) !== 0
    ) {
      if (this._celestial.update(this._scene.clock.currentTime) || this._lightDirty) {
        this._updateLight();
      }
      this._display.lightRevision = this._lightState.getSnapshot()!.revision;
      this._bodies.setPerspective(inputs.view!.depthConvention === 'reverse-z-infinite-perspective');
      this._bodies.updateFrame(
        inputs.view!,
        this._celestial,
        this._globe?.show ? this._scene.camera.ellipsoid : undefined
      );
    }
    this._display.sunExposureMultiplier = this._bodies.sunExposureMultiplier;
    this._display.moonExposureMultiplier = this._bodies.moonExposureMultiplier;
    this._medium?.beginFrame(this._acquire);
    this._medium?.encode(encoder);
    this._clouds.beginFrame(encoder);
    if (frame !== undefined) {
      const telemetry = frame.hdr?.beginTelemetryFrame();
      frame.bodies.beginFrame();
      if (frame.view !== undefined) {
        // 大气 LUT（SkyView / AP / Horizon / PhysicalColumn）为平滑低频查表，须使用未抖动相机，
        // 避免静止帧被 TAA 亚像素抖动逐帧击穿 AtmosphereViewState 缓存；深度重建的 positionEC.z 与 X/Y 抖动无关。
        frame.view.beginFrame(
          this._scene.camera.frameView,
          this._backend.width,
          this._backend.height,
          this._lightState.getSnapshot()!,
          frame.resolved
        );
        if (frame.view.encode(encoder, telemetry?.peekAtmoViewWrites())) {
          telemetry?.markAtmoViewEncoded();
        }
      }
      frame.lighting?.capture(
        this._lightState.getSnapshot()!,
        frame.view?.currentFrame,
        this.weather.configuration.enabled ? this.weather.surfaceWetness : 0,
        this.weather.configuration.enabled ? Math.min(1, this.weather.material.precipitationRateMmHr / 48) : 0
      );
      if (frame.temporal !== undefined) {
        this._captureTemporal(frame, inputs.view!);
      }
    }
  }
  /**
   * @param encoder Original encoder.
   * @param inputs Surface/depth have actually been encoded.
   * @param presentation Actual new canvas view.
   * @returns No value; one fused compatibility pass, no submit/wait.
   */
  encode(
    encoder: GPUCommandEncoder,
    inputs: SceneFrameInputs,
    presentation: GPURenderPassColorAttachment['view']
  ): void {
    const frame = this._frameRecord;
    if (frame !== undefined) {
      const telemetry = frame.hdr?.telemetry;
      frame.bodies.encode(encoder, this._bodies);
      const transScissor = this._computeSolarTransmissionScissor(frame, inputs.view);
      if (
        frame.transmission !== undefined &&
        frame.transmission.encode(
          encoder,
          frame.view!.currentFrame!,
          frame.bodies.frameEmpty,
          telemetry?.peekAtmoTransWrites(),
          transScissor
        )
      ) {
        telemetry?.markAtmoTransEncoded();
      }
      const useBloom = this._encodeBloom(encoder, frame, inputs.view!);
      // 无绘制天体时置零曝光乘数，使合成着色器直接跳过全屏 sunColor / moonColor 纹理读取（每帧省 59 MB 带宽）。
      this._display.sunExposureMultiplier =
        useBloom || !frame.bodies.frameSunEmpty ? this._bodies.sunExposureMultiplier : 0;
      this._display.moonExposureMultiplier = !frame.bodies.frameMoonEmpty
        ? this._bodies.moonExposureMultiplier
        : 0;
      if (frame.hdr !== undefined) {
        frame.hdr.encode(
          encoder,
          frame.view?.currentFrame,
          this._display,
          presentation,
          useBloom,
          inputs.view,
          this._lightState.getSnapshot(),
          this._scene.camera.frameView
        );
      } else {
        const target = frame.sdrCompositeTarget?.snapshot?.view ?? presentation;
        if (frame.view !== undefined) {
          frame.composite!.encode(encoder, frame.view.currentFrame!, target, this._display, useBloom);
        } else {
          frame.celestialComposite?.encode(encoder, target, this._display, useBloom);
        }
        frame.sdrTemporal?.encode(
          encoder,
          frame.temporal!.geometry.history.readIndex,
          inputs.view!,
          presentation
        );
      }
      this._compositeEncoded = true;
    }
    this._encodeWindVisualization(encoder, inputs, presentation);
  }
  /** Encode optional 2D diagnostic wind slice & 3D RK2 streamlines onto presentation after TAA/ToneMapping. */
  private _encodeWindVisualization(
    encoder: GPUCommandEncoder,
    inputs: SceneFrameInputs,
    presentation: GPURenderPassColorAttachment['view']
  ): void {
    if (this._windHub === undefined || !this._windHub.configuration.enabled) {
      return;
    }
    const vis = this._windHub.configuration.visualization;
    if (!vis.sliceEnabled && !vis.streamlinesEnabled) {
      return;
    }
    // Use unjittered base camera view so post-TAA wind overlays remain rock-steady with exact Reverse-Z occlusion.
    const camView = this._scene.camera.frameView;
    const anchor = this._windHub.configuration.anchorEcef;
    const basis = this._windHub.basis;
    const camPos = camView.positionWC;
    buildHubEnuRelativeViewProjection(
      camView.relativeViewProjection as unknown as readonly number[],
      camPos,
      anchor,
      basis,
      this._windViewProj
    );
    const rx = camPos.x - anchor[0];
    const ry = camPos.y - anchor[1];
    const rz = camPos.z - anchor[2];
    this._windCamEnu[0] = rx * basis.east[0] + ry * basis.east[1] + rz * basis.east[2];
    this._windCamEnu[1] = rx * basis.north[0] + ry * basis.north[1] + rz * basis.north[2];
    this._windCamEnu[2] = rx * basis.up[0] + ry * basis.up[1] + rz * basis.up[2];

    const depthFormat: GPUTextureFormat | undefined = inputs.depth === undefined ? undefined : 'depth32float';
    if (vis.sliceEnabled) {
      this._windSlicePass ??= new WindSlice2DPass(this._backend, this._windHub);
    }
    if (vis.streamlinesEnabled) {
      this._windStreamlinePass ??= new WindStreamlinePass(this._backend, this._windHub);
    }

    const pass = encoder.beginRenderPass({
      label: 'SceneWindVisualization.overlay',
      colorAttachments: [
        {
          view: presentation,
          loadOp: 'load',
          storeOp: 'store',
        },
      ],
      ...(inputs.depth === undefined
        ? {}
        : {
            depthStencilAttachment: {
              view: inputs.depth.view,
              depthReadOnly: true,
            },
          }),
    });
    if (vis.sliceEnabled) {
      this._windSlicePass?.encodeIntoPass(pass, vis, {
        viewProjEnuColMajor: this._windViewProj,
        colorFormat: this._backend.format,
        depthFormat,
      });
    }
    if (vis.streamlinesEnabled) {
      this._windStreamlinePass?.encodeRender(pass, vis, {
        viewProjEnuColMajor: this._windViewProj,
        cameraPosEnu: this._windCamEnu,
        colorFormat: this._backend.format,
        depthFormat,
      });
    }
    pass.end();
  }
  /** Settle view/medium against native serial and request preparation only on real medium transitions.
   * Modification: Codex,2026-10-31 — an obsolete candidate completes without changing active generation; its accepted retirement must restart the latest desired quality.
   * @returns No value; stable frames add no polling, preparation, allocation or parameter validation.
   */
  endFrame(): void {
    if (this._frameStart === undefined) {
      return;
    }
    const accepted = this._backend.frameSubmissionSerial !== this._frameStart;
    this._windHub?.settle(accepted);
    this._clouds.endFrame(accepted);
    const frame = this._frameRecord;
    this._frameStart = undefined;
    this._frameRecord = undefined;
    frame?.hdr?.endFrame(accepted);
    if (frame?.sdrTemporal !== undefined) {
      frame.temporal!.state.settleFrame(accepted && this._compositeEncoded);
    }
    let staleMedium = false;
    frame?.bodies.endFrame(accepted);
    frame?.transmission?.endFrame(accepted);
    try {
      frame?.view?.endFrame();
    } finally {
      staleMedium = this._medium?.endFrame() ?? false;
    }
    if (
      accepted &&
      this._compositeEncoded &&
      frame !== undefined &&
      this._bodies.ready &&
      frame.bodies.layout === this._configuration.bodyLayoutKey &&
      frame.bloomRequested === this._configuration.bloomEnabled &&
      frame.volumes === this._configuration.getSnapshot().volumes &&
      frame.clouds === this._configuration.getSnapshot().clouds &&
      frame.volumetricFog === this._configuration.getSnapshot().volumetricFog &&
      (frame.cloudGeneration !== undefined) === this._configuration.getSnapshot().clouds.enabled &&
      frame.resolved.enabled === this._configuration.getResolved().enabled &&
      frame.resolved.mediumKey === this._configuration.getResolved().mediumKey
    ) {
      frame.activeRevision = this._frameRevision;
    }
    if (
      this._hdrConfigured &&
      accepted &&
      (this._compositeEncoded ||
        (frame === undefined && !this._configuration.effectEnabled && !this._frameHdr!.configuration.enabled))
    ) {
      this._activeHdr = this._frameHdr!.configuration;
      this._activeHdrRevision = this._frameHdrRevision;
    }
    if (
      this._aaConfigured &&
      accepted &&
      (this._compositeEncoded ||
        (frame === undefined &&
          this._frameAa!.mode === 'off' &&
          !this._configuration.effectEnabled &&
          !this._frameHdr!.configuration.enabled))
    ) {
      this._activeAa = this._frameAa!;
      this._activeAaRevision = this._frameAaRevision;
    }
    this._frameAa = undefined;
    this._announceAntiAliasing();
    this._frameHdr = undefined;
    if (!this._requiresFrameEffect && this._current === undefined) {
      this._backend.setFrameEffect(undefined);
    }
    const generation = this._medium?.scheduler.active?.generation;
    if (staleMedium || generation !== this._seenMediumGeneration) {
      this._seenMediumGeneration = generation;
      this._requestPreparation();
    }
    this._announce();
    this._announceHdr();
  }
  /** Prepare all dependent color/program bindings before Backend publishes the exact new depth/canvas dimensions.
   * @param surface Actual unpublished Backend depth/surface token.
   * @returns Prepared same-view replacement, or undefined while the cold scene still uses the direct path.
   * @throws Actual cancellation/native failure; current scene remains drawable at its old extent.
   */
  prepareResize(surface: PreparedSurfaceResize): Promise<PreparedEnvironmentResize | undefined> {
    const previous = this._resizeWork;
    this._epoch++;
    this._preparation?.controller.abort();
    this._resizeAbort?.abort();
    this._discardResizeReady();
    this._discardReady();
    this._resizePreparing = true;
    this._resizeSurface = surface;
    const controller = new AbortController();
    this._resizeAbort = controller;
    const epoch = this._epoch;
    const work = this._buildResize(surface, epoch, controller, previous).finally(() => {
      if (this._resizeWork === work) {
        this._resizeWork = undefined;
      }
    });
    this._resizeWork = work;
    return work;
  }
  /**
   * @private Serialize actual native resize preparations so a rapid resize stream retains one current and at most one native candidate.
   */
  private async _buildResize(
    surface: PreparedSurfaceResize,
    epoch: number,
    controller: AbortController,
    previous: Promise<PreparedEnvironmentResize | undefined> | undefined
  ): Promise<PreparedEnvironmentResize | undefined> {
    try {
      // The previous operation's error is reported by its own command. This newest request waits for its resource cleanup, then uses its own native result.
      if (previous !== undefined) {
        try {
          await previous;
        } catch {}
      }
      await this._preparation?.promise;
      this._check(epoch, controller.signal);
      if (this._current === undefined) {
        return undefined;
      }
      const current = this._current;
      const retainedCloudGen = current.cloudGeneration;
      if (retainedCloudGen !== undefined) {
        this._clouds.retain(retainedCloudGen);
      }
      let record: Record;
      try {
        record = await this._buildRecord(
          current.resolved,
          current.view,
          surface.width,
          surface.height,
          surface.depth,
          current.bodies.layout,
          current.bloomRequested,
          retainedCloudGen,
          controller.signal
        );
      } catch (error) {
        if (retainedCloudGen !== undefined) {
          this._clouds.release(retainedCloudGen);
        }
        throw error;
      }
      try {
        this._check(epoch, controller.signal);
      } catch (error) {
        this._releaseRecord(record, false);
        throw error;
      }
      const result = { epoch, surface, record };
      this._resizeReady = result;
      return result;
    } catch (error) {
      if (this._resizeAbort === controller) {
        this._resizePreparing = false;
        this._resizeAbort = undefined;
        this._resizeSurface = undefined;
        this._requestPreparation();
      }
      throw error;
    }
  }
  /**
   * @param prepared Actual completed environment resize token, or undefined for the cold direct path.
   * @returns No value; called synchronously after Backend's matching publish.
   */
  publishResize(prepared: PreparedEnvironmentResize | undefined, surface: PreparedSurfaceResize): void {
    if (surface !== this._resizeSurface) {
      throw new Error('Environment resize preparation was superseded.');
    }
    if (prepared !== undefined) {
      if (prepared !== this._resizeReady || prepared.epoch !== this._epoch) {
        throw new Error('Environment resize preparation was superseded.');
      }
      this._resizeReady = undefined;
      const resolved = this._configuration.getResolved();
      if (
        prepared.record.resolved.enabled === resolved.enabled &&
        (!resolved.enabled || prepared.record.resolved.mediumKey === resolved.mediumKey)
      ) {
        prepared.record.resolved = resolved;
      }
      prepared.record.target.publish(prepared.record.source);
      this._colors.adopt(prepared.record.color);
      this._temporal?.adopt(prepared.record.temporal);
      const previous = this._current;
      this._current = prepared.record;
      if (previous !== undefined) {
        this._releaseRecord(previous, previous.view !== prepared.record.view);
      }
      if (prepared.record.depth === undefined) {
        this._backend.releaseIndexedDepth(this);
      }
    }
    this._resizePreparing = false;
    this._resizeAbort = undefined;
    this._resizeSurface = undefined;
    this._requestPreparation();
    this._announce();
  }
  /**
   * @param prepared Current pending environment resize, if any.
   * @returns No value; an obsolete cancellation cannot release a newer candidate.
   */
  discardResize(prepared: PreparedEnvironmentResize | undefined, surface: PreparedSurfaceResize): void {
    if (surface !== this._resizeSurface) {
      return;
    }
    if (prepared !== undefined && prepared === this._resizeReady) {
      this._resizeReady = undefined;
      this._releaseRecord(prepared.record, false);
    }
    this._resizeAbort?.abort();
    this._resizeAbort = undefined;
    this._resizeSurface = undefined;
    this._resizePreparing = false;
    this._requestPreparation();
  }
  /**
   * @returns No value; stop effects before retiring current resources and revoking late pending preparation.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    this._epoch++;
    this._backend.setFrameEffect(undefined);
    this._preparation?.controller.abort();
    this._resizeAbort?.abort();
    if (this._resizeReady !== undefined) {
      this._releaseRecord(this._resizeReady.record, false);
      this._resizeReady = undefined;
    }
    this._discardReady();
    this._retireCurrent();
    if (this._directColor !== undefined) {
      this._colors.release(this._directColor);
      this._directColor = undefined;
    }
    this._temporal?.destroy();
    this._bodies.destroy();
    this._clouds.destroy();
    this._windSlicePass?.destroy();
    this._windSlicePass = undefined;
    this._windStreamlinePass?.destroy();
    this._windStreamlinePass = undefined;
    this._medium?.destroy();
    this._medium = undefined;
    this._postProcess.destroy();
    this._backend.releaseIndexedDepth(this);
  }

  /**
   * @private Start at most one native preparation. Real config/medium/resize transitions request another latest-state turn, not every rAF.
   */
  private _requestPreparation(): void {
    this._needsPrepare = true;
    if (
      this._destroyed ||
      this._resizePreparing ||
      this._preparation !== undefined ||
      (!this._requiresFrameEffect && this._current === undefined)
    ) {
      return;
    }
    if (this._ready !== undefined) {
      this._needsPrepare = false;
      return;
    }
    this._needsPrepare = false;
    const pending: Preparation = {
      controller: new AbortController(),
      epoch: this._epoch,
      promise: undefined as unknown as Promise<void>,
    };
    this._preparation = pending;
    pending.promise = this._prepare(pending)
      .catch((error) => {
        if (!this._destroyed && pending.epoch === this._epoch && !pending.controller.signal.aborted) {
          if (this._aaConfigured && this._activeAaRevision !== this._aaConfiguration.revision) {
            this._aaError = error;
            if (
              this._activeHdrRevision !== this._hdrConfiguration.revision ||
              (this._configuration.effectEnabled &&
                this._current?.activeRevision !== this._configuration.revision)
            ) {
              this._error = error;
            }
          } else {
            this._error = error;
          }
          this._announce();
          this._announceHdr();
          this._announceAntiAliasing();
        }
      })
      .finally(() => {
        this._preparation = undefined;
        if (this._needsPrepare) {
          this._requestPreparation();
        }
      });
  }
  /**
   * @private Prepare cold medium first; only an actually completed matching generation may create the view/composite candidate.
   */
  private async _prepare(pending: Preparation): Promise<void> {
    // The old effect and its complete surface keep drawing through a cold raw preparation;this branch never builds a postprocess executor.
    if (!this._requiresFrameEffect) {
      let color: PreparedSurfaceColor | undefined;
      try {
        color = await this._colors.prepare('presentation', undefined, pending.controller.signal);
        this._check(pending.epoch, pending.controller.signal);
        this._colors.adopt(color);
        this._temporal?.adopt(undefined);
        const previous = this._directColor;
        this._directColor = color;
        color = undefined;
        this._retireCurrent();
        if (previous !== undefined) {
          this._colors.release(previous);
        }
        this._backend.releaseIndexedDepth(this);
      } finally {
        if (color !== undefined) {
          this._colors.release(color);
        }
      }
      return;
    }
    const medium = this._medium;
    const signal = pending.controller.signal;
    if (medium !== undefined) {
      await medium.prepare();
    }
    this._check(pending.epoch, signal);
    const resolved = this._configuration.getResolved();
    const active = medium?.scheduler.active;
    const layout = this._configuration.bodyLayoutKey;
    const bloomRequested = this._configuration.bloomEnabled;
    const cloudsConfig = this._configuration.getSnapshot().clouds;
    const cloudsRequested = cloudsConfig.enabled;
    const volumetricFogConfig = this._configuration.getSnapshot().volumetricFog;
    const volumetricFogRequested = volumetricFogConfig.enabled;
    if (resolved.enabled && (active === undefined || active.resolved.mediumKey !== resolved.mediumKey)) {
      return;
    }
    // A cancelled/failed first volume may have prepared depth without ever publishing a reader.
    if (
      !resolved.enabled &&
      layout === 0 &&
      this._configuration.getSnapshot().volumes.length === 0 &&
      this._current?.depth === undefined
    ) {
      this._backend.releaseIndexedDepth(this);
    }
    if (
      this._current !== undefined &&
      this._current.resolved.enabled === resolved.enabled &&
      this._current.volumes.length > 0 === this._configuration.getSnapshot().volumes.length > 0 &&
      this._current.linearSdr === this._linearSdrRequested &&
      this._current.hdrSettings.inputProfile === this._hdrSettings.getSnapshot().inputProfile &&
      (this._current.temporal !== undefined) === (this._aaConfiguration.getSnapshot().mode === 'taa') &&
      (this._current.lighting !== undefined) === this._lightingRequested &&
      this._current.source.format ===
        (this._lightingRequested ||
        this._hdrSettings.getSnapshot().configuration.enabled ||
        this._imageryComposition ||
        this._linearSdrRequested ||
        this._aaConfiguration.getSnapshot().mode === 'taa'
          ? 'rgba16float'
          : this._backend.format) &&
      (this._current.sdrTemporal === undefined ||
        (this._current.sdrCompositeTarget !== undefined) ===
          (resolved.enabled || layout !== 0 || (this._imageryComposition && !this._linearSdrRequested))) &&
      this._current.bodies.layout === layout &&
      this._current.bloomRequested === bloomRequested &&
      (this._current.cloudGeneration !== undefined) === cloudsRequested &&
      (!cloudsRequested ||
        (this._current.cloudGeneration?.atmosphereGeneration === active!.generation &&
          this._current.clouds.quality === cloudsConfig.quality)) &&
      this._current.volumetricFog.enabled === volumetricFogRequested &&
      (!volumetricFogRequested || this._current.volumetricFog.quality === volumetricFogConfig.quality) &&
      (!resolved.enabled || this._current.view?.outputs[0]?.generation === active!.generation) &&
      this._current.source.width === this._backend.width &&
      this._current.source.height === this._backend.height
    ) {
      return;
    }
    const depth =
      resolved.enabled ||
      layout !== 0 ||
      this._configuration.getSnapshot().volumes.length > 0 ||
      volumetricFogRequested
        ? this._backend.prepareIndexedDepth(this)
        : undefined;
    const view = resolved.enabled
      ? await AtmosphereViewRenderer.create({
          backend: this._backend,
          medium: medium!,
          ellipsoid: this._scene.camera.ellipsoid,
          signal,
        })
      : undefined;
    let cloudGeneration: CloudEnvironmentGeneration | undefined;
    let record: Record | undefined;
    try {
      this._check(pending.epoch, signal);
      if (cloudsRequested) {
        cloudGeneration = await this._clouds.prepare(medium!, signal);
        if (cloudGeneration === undefined) {
          return;
        }
        cloudGeneration.syncShellAtlases(cloudsConfig);
      }
      this._check(pending.epoch, signal);
      record = await this._buildRecord(
        resolved,
        view,
        this._backend.width,
        this._backend.height,
        depth,
        layout,
        bloomRequested,
        cloudGeneration,
        signal
      );
      this._check(pending.epoch, signal);
      record.resolved = this._configuration.getResolved();
      this._discardReady();
      this._ready = record;
      record = undefined;
    } finally {
      if (record !== undefined) {
        this._releaseRecord(record, true);
      } else {
        if (cloudGeneration !== undefined && this._ready?.cloudGeneration !== cloudGeneration) {
          this._clouds.release(cloudGeneration);
        }
        if (this._ready?.view !== view) {
          view?.destroy();
        }
      }
      // Failed/cancelled first preparation has no published depth reader to retain this borrow.
      if (this._ready === undefined && this._current?.depth === undefined) {
        this._backend.releaseIndexedDepth(this);
      }
    }
  }
  /**
   * @private Complete native color plus the four binding combinations, preserving a borrowed view during resize.
   */
  private async _buildRecord(
    resolved: ResolvedAtmosphere,
    view: AtmosphereViewRenderer | undefined,
    width: number,
    height: number,
    depth: SceneDepthSnapshot | undefined,
    layout: number,
    bloomRequested: boolean,
    cloudGeneration: CloudEnvironmentGeneration | undefined,
    signal: AbortSignal
  ): Promise<Record> {
    const target = new SceneColorTarget(this._backend);
    const settings = this._hdrSettings.getSnapshot();
    const hdrRevision = this._hdrConfiguration.revision;
    const physical = this._lightingRequested;
    const linearSdr = this._linearSdrRequested;
    const aaConfiguration = this._aaConfiguration.getSnapshot();
    const aaRevision = this._aaConfiguration.revision;
    // 当前只为真实 TAA 选策略；GI/SSR 等真实表面消费者到来时另分配表面信号，不通过强开 TAA 获取 motion。
    const temporalStrategy = aaConfiguration.mode === 'taa' ? sceneTaaStrategy : undefined;
    const volumes = this._configuration.getSnapshot().volumes;
    // A resize can finish while volume removal supersedes the old depth borrower.
    // The new record declares only depth that its actual consumers still need.
    if (!resolved.enabled && layout === 0 && volumes.length === 0 && aaConfiguration.mode === 'off') {
      depth = undefined;
    }
    let composite: AtmosphereComposite | undefined;
    let celestialComposite: CelestialComposite | undefined;
    let bodies: CelestialTargets | undefined;
    let transmission: AtmosphereCelestialTransmissionPass | undefined;
    let bloom: SunBloomRenderer | undefined;
    let color: PreparedSurfaceColor | undefined;
    let sdrTemporal: TemporalResolveRoles | undefined;
    let sdrCompositeTarget: SceneColorTarget | undefined;
    let hdr: HdrScenePasses | undefined;
    let lighting: GlobeLightingUniforms | undefined;
    let temporal: TemporalSceneHistoryEntry | undefined;
    try {
      if (physical) {
        lighting = await GlobeLightingUniforms.create(this._backend, {
          weatherSurface: this.weather.configuration.enabled,
          radii: [
            this._scene.camera.ellipsoid.radii.x,
            this._scene.camera.ellipsoid.radii.y,
            this._scene.camera.ellipsoid.radii.z,
          ],
          preExposure: this._configuration.surfacePreExposure,
          transmittance: view?.transmittance.view,
          signal,
        });
      }
      // SDR models and the UE profile share unit-linear FP16 storage. The globe and
      // imagery producers already decode sRGB for this storage; display is selected separately.
      color = await this._colors.prepare(
        physical
          ? 'physical'
          : settings.unreal || linearSdr
            ? 'unreal'
            : settings.enabled || this._imageryComposition || temporalStrategy !== undefined
              ? 'hdr'
              : 'presentation',
        settings.enabled && !physical ? settings.gamma : undefined,
        signal,
        lighting,
        1,
        physical && temporalStrategy !== undefined
      );
      // 按即将发布的颜色目标准备运动和深度输出，避免为过渡中的屏幕格式预热 TAA 变体。
      if (temporalStrategy !== undefined) {
        // 此 entry 暂耦合表面与 TAA 颜色历史；TSR/云须有各自 history 和 accepted 结算，不能复用本 entry 冒充兼容。
        temporal = await this._temporal!.acquire(width, height, temporalStrategy.surfaceRequirements, color);
      }
      const source = target.prepare({
        width,
        height,
        format:
          physical ||
          settings.configuration.enabled ||
          this._imageryComposition ||
          temporal !== undefined ||
          linearSdr
            ? 'rgba16float'
            : (this._backend.format as SceneColorFormat),
      });
      bodies = new CelestialTargets(this._backend, layout, width, height, depth);
      if (view !== undefined && layout !== 0) {
        transmission = new AtmosphereCelestialTransmissionPass({
          backend: this._backend,
          view,
          bodies,
          signal,
        });
        await transmission.prepare();
      }
      if (bloomRequested) {
        bloom = new SunBloomRenderer(this._backend, transmission?.sun ?? bodies.sun!, signal);
        await bloom.prepare();
      }
      const cloudConfigBox = { value: this._configuration.getSnapshot().clouds };
      const volumetricFogBox = { value: this._configuration.getSnapshot().volumetricFog };
      const froxelEnabled = volumetricFogBox.value.enabled && view !== undefined && depth !== undefined;
      const froxelProfile = froxelEnabled
        ? resolveVolumetricFroxelProfile(volumetricFogBox.value.quality)
        : undefined;
      if (settings.configuration.enabled || physical) {
        const temporalLayer =
          cloudGeneration !== undefined && view !== undefined
            ? new CloudTemporalPlugin({
                generation: cloudGeneration,
                atmosphereView: view,
                resolved,
                quality: cloudConfigBox.value.quality,
                cloudShadow:
                  froxelProfile !== undefined
                    ? {
                        size: froxelProfile.shadowMapSize,
                        nearSpanMetres: froxelProfile.shadowSpanMetres,
                        farSpanMetres: froxelProfile.farShadowSpanMetres,
                      }
                    : undefined,
                getConfiguration: () => cloudConfigBox.value,
                getSimTimeSec: () => this._scene.timestamp * 0.001,
              })
            : undefined;
        hdr = await HdrScenePasses.create({
          backend: this._backend,
          pipeline: this._postProcess,
          source,
          depth,
          resolved,
          view,
          bodies: transmission ?? bodies,
          bloom: bloom?.output,
          settings,
          unreal: this._unrealSettings?.snapshot,
          physical,
          signal,
          volumes,
          volumetricFog: froxelEnabled
            ? {
                quality: volumetricFogBox.value.quality,
                getConfiguration: () => volumetricFogBox.value,
                getSimTimeSec: () => this._scene.timestamp * 0.001,
              }
            : undefined,
          temporalLayer,
          temporal:
            temporal === undefined
              ? undefined
              : {
                  geometry: temporal.geometry,
                  state: temporal.state,
                  configuration: aaConfiguration,
                  strategy: temporalStrategy!,
                },
        });
      } else if (view !== undefined) {
        composite = await AtmosphereComposite.create({
          backend: this._backend,
          view,
          source,
          depth: depth!,
          resolved,
          bodies: transmission ?? bodies,
          bloom: bloom?.output,
          signal,
        });
      } else if (temporal === undefined || layout !== 0 || (this._imageryComposition && !linearSdr)) {
        celestialComposite = await CelestialComposite.create({
          backend: this._backend,
          source,
          bodies,
          bloom: bloom?.output,
          physical,
          linearSdr,
          signal,
        });
      }
      if (temporal !== undefined && hdr === undefined) {
        let input = source;
        if (composite !== undefined || celestialComposite !== undefined) {
          sdrCompositeTarget = new SceneColorTarget(this._backend);
          input = sdrCompositeTarget.prepare({
            width,
            height,
            format: this._backend.format as SceneColorFormat,
          });
          sdrCompositeTarget.publish(input);
        }
        sdrTemporal = await TemporalResolveRoles.create(
          this._backend,
          temporal.geometry,
          input,
          temporal.state,
          aaConfiguration,
          signal,
          this._backend.format,
          linearSdr && sdrCompositeTarget === undefined
        );
      }
      const latestVolumes = this._configuration.getSnapshot().volumes;
      const latestClouds = this._configuration.getSnapshot().clouds;
      const latestVolumetricFog = this._configuration.getSnapshot().volumetricFog;
      cloudConfigBox.value = latestClouds;
      volumetricFogBox.value = latestVolumetricFog;
      hdr?.configureVolumes(latestVolumes);
      const record: Record = {
        volumes: latestVolumes,
        clouds: latestClouds,
        cloudConfigBox,
        volumetricFog: latestVolumetricFog,
        volumetricFogBox,
        cloudGeneration,
        temporal,
        aaConfiguration,
        aaRevision,
        id: ++this._nextRecord,
        target,
        source,
        depth,
        view,
        composite,
        celestialComposite,
        bodies,
        transmission,
        bloom,
        bloomRequested,
        color,
        hdr,
        linearSdr,
        sdrTemporal,
        sdrCompositeTarget,
        lighting,
        hdrSettings: settings,
        hdrRevision,
        atmosphereProfile: undefined,
        clear: { r: 0, g: 0, b: 0, a: 0 },
        background: [NaN, NaN, NaN, NaN, NaN],
        resolved,
        activeRevision: undefined,
      };
      this._applyHdr(record, this._hdrSettings.getSnapshot());
      this._applyAntiAliasing(record, this._aaConfiguration.getSnapshot());
      this._setRecordExposure(record);
      this._configureBloom(bloom);
      return record;
    } catch (error) {
      sdrTemporal?.destroy();
      sdrCompositeTarget?.destroy();
      hdr?.destroy();
      composite?.destroy();
      celestialComposite?.destroy();
      bloom?.destroy();
      transmission?.destroy();
      bodies?.destroy();
      target.destroy();
      if (color !== undefined) {
        this._colors.release(color);
      }
      lighting?.destroy();
      if (temporal !== undefined) {
        this._temporal!.release(temporal);
      }
      throw error;
    }
  }
  private get _linearSdrRequested(): boolean {
    return (
      this._hasModels && !this._lightingRequested && !this._hdrSettings.getSnapshot().configuration.enabled
    );
  }

  private get _requiresFrameEffect(): boolean {
    return (
      this._configuration.effectEnabled ||
      this._lightingRequested ||
      this._hdrSettings.getSnapshot().configuration.enabled ||
      this._aaConfiguration.getSnapshot().mode === 'taa' ||
      this._imageryComposition ||
      this._hasModels ||
      this._windHub?.configuration.enabled === true
    );
  }
  /**
   * @private The requested effect may be only HDR, only environment, both, or the original direct surface.
   */
  private _refreshEffect(): void {
    const resolved = this._configuration.getResolved();
    if (!this._requiresFrameEffect) {
      if (this._current !== undefined) {
        this._backend.setFrameEffect(this);
        this._requestPreparation();
      } else {
        this._needsPrepare = false;
        this._backend.setFrameEffect(
          (this._hdrConfigured && this._activeHdrRevision !== this._hdrConfiguration.revision) ||
            (this._aaConfigured && this._activeAaRevision !== this._aaConfiguration.revision)
            ? this
            : undefined
        );
      }
      return;
    }
    this._backend.setFrameEffect(this);
    if (resolved.enabled) {
      this._medium ??= new AtmosphereMedium(this._backend);
      this._medium.request(resolved);
    }
    this._requestPreparation();
  }
  /**
   * @private Numeric edits affect matching published/prepared modes only; a still-preparing mode cannot change old pixels.
   */
  private _applyHdr(record: Record, settings: CesiumHdrSettingsSnapshot): void {
    if (record.hdrSettings.inputProfile !== settings.inputProfile) {
      return;
    }
    record.hdr?.configure(settings, this._unrealSettings?.snapshot);
    record.hdrSettings = settings;
    record.hdrRevision = this._hdrConfiguration.revision;
    if (settings.enabled && record.lighting === undefined) {
      if (record.color.gamma !== settings.gamma) {
        this._colors.setGamma(record.color, settings.gamma);
      }
      if (record.atmosphereProfile?.kind !== 'cesium' || record.atmosphereProfile.gamma !== settings.gamma) {
        record.atmosphereProfile = Object.freeze({ kind: 'cesium', gamma: settings.gamma, physical: false });
      }
    }
    this._setRecordExposure(record);
  }
  /**
   * @private Surface/background bypasses imagery's input decoder; transform it once when its actual numeric color or gamma changes.
   */
  private _updateClear(record: Record): void {
    const color = this._scene.backgroundColor;
    const old = record.background;
    const settings = record.hdrSettings;
    const gamma = settings.enabled ? settings.gamma : 0;
    if (
      old[0] === color.r &&
      old[1] === color.g &&
      old[2] === color.b &&
      old[3] === color.a &&
      old[4] === gamma
    ) {
      return;
    }
    if (settings.enabled) {
      record.clear.r = color.r ** gamma;
      record.clear.g = color.g ** gamma;
      record.clear.b = color.b ** gamma;
    } else {
      record.clear.r = decodeSceneSrgb(color.r) * color.a;
      record.clear.g = decodeSceneSrgb(color.g) * color.a;
      record.clear.b = decodeSceneSrgb(color.b) * color.a;
    }
    record.clear.a = color.a;
    old[0] = color.r;
    old[1] = color.g;
    old[2] = color.b;
    old[3] = color.a;
    old[4] = gamma;
  }
  /**
   * @private Transfer already derived compensation after an actual configuration/body-storage notification, never by EV polling in encode.
   */
  private _setRecordExposure(record: Record): void {
    record.temporal?.geometry.setExposure(this._configuration.getSnapshot().naturalLighting.exposureEV100);
    const pre = record.lighting === undefined ? undefined : this._configuration.surfacePreExposure;
    record.lighting?.configurePreExposure(pre!);
    record.hdr?.setPreparedExposure(
      this._configuration.exposureMultiplier,
      this._bodies.sunExposureMultiplier,
      this._bodies.moonExposureMultiplier,
      pre
    );
    const followSceneExposure =
      record.hdrSettings.unreal &&
      record.lighting !== undefined &&
      !(this._unrealSettings?.snapshot.usesPhysicalCamera ?? true);
    this._colors.setModelScale(
      record.color,
      record.hdrSettings.unreal && pre !== undefined
        ? followSceneExposure
          ? pre / this._configuration.exposureMultiplier
          : SCENE_COLOR_SCALE * pre
        : 1
    );
    if (record.hdrSettings.unreal) {
      const scale = followSceneExposure ? 1 : SCENE_COLOR_SCALE * this._configuration.exposureMultiplier;
      if (record.atmosphereProfile?.kind !== 'unreal' || record.atmosphereProfile.backgroundScale !== scale) {
        record.atmosphereProfile = Object.freeze({ kind: 'unreal', backgroundScale: scale });
      }
    } else if (record.linearSdr) {
      record.atmosphereProfile ??= Object.freeze({ kind: 'linear-sdr' });
    } else if (record.lighting !== undefined) {
      if (record.hdrSettings.enabled) {
        const gamma = record.hdrSettings.gamma;
        if (
          record.atmosphereProfile?.kind !== 'cesium' ||
          !record.atmosphereProfile.physical ||
          record.atmosphereProfile.gamma !== gamma
        ) {
          record.atmosphereProfile = Object.freeze({ kind: 'cesium', physical: true, gamma });
        }
      } else if (record.atmosphereProfile?.kind !== 'physical') {
        record.atmosphereProfile = Object.freeze({ kind: 'physical' });
      }
    }
  }
  /**
   * @private Reuse current/prepared records through real photometry events; no record is allocated by this update.
   */
  private _syncRecordExposure(): void {
    if (this._current !== undefined) {
      this._setRecordExposure(this._current);
    }
    if (this._ready !== undefined) {
      this._setRecordExposure(this._ready);
    }
    if (this._resizeReady !== undefined) {
      this._setRecordExposure(this._resizeReady.record);
    }
  }
  /**
   * @private Compute only scalar publication state. Stable frames do not allocate a public HDR snapshot.
   */
  private _hdrStatus(): HdrState['status'] {
    return this._error !== undefined
      ? 'failed'
      : this._activeHdrRevision === this._hdrConfiguration.revision
        ? this._activeHdr?.enabled
          ? 'ready'
          : 'disabled'
        : this._hdrConfiguration.getSnapshot().enabled || this._activeHdr?.enabled
          ? 'preparing'
          : 'disabled';
  }
  /**
   * @private Only actual request/adoption/error transitions cross to main; there is no per-frame HDR notification.
   */
  private _announceHdr(): void {
    if (!this._hdrConfigured) {
      return;
    }
    const status = this._hdrStatus();
    const revision = this._hdrConfiguration.revision;
    const active = this._activeHdrRevision;
    if (
      status === this._announcedHdrStatus &&
      revision === this._announcedHdrRevision &&
      active === this._announcedActiveHdr
    ) {
      return;
    }
    this._announcedHdrStatus = status;
    this._announcedHdrRevision = revision;
    this._announcedActiveHdr = active;
    this._onHdrState?.(this.hdrSnapshot());
  }
  private _configureBloom(bloom: SunBloomRenderer | undefined): void {
    if (bloom !== undefined) {
      bloom.configureExposure(this._bodies.sunExposureMultiplier);
      bloom.configureHalo(this._display.solarHaloScale ?? 1, this._display.solarHaloIntensity ?? 1);
    }
  }
  /**
   * @private Conservative screen-space scissor rect when only the solar disk is active (99.9% fewer transmission fragments).
   */
  private _computeSolarTransmissionScissor(
    frame: Record,
    view: FrameView | undefined
  ): readonly [number, number, number, number] | undefined {
    if (
      frame.bodies.frameEmpty ||
      frame.bodies.frameSunEmpty ||
      !frame.bodies.frameMoonEmpty ||
      view === undefined ||
      view.depthConvention !== 'reverse-z-infinite-perspective'
    ) {
      return undefined;
    }
    const solar = this._bodies.sunView;
    if (solar === undefined || !(solar.angularRadius > 0) || solar.angularRadius >= 0.35) {
      return undefined;
    }
    const dir = solar.values.directionCosRadius;
    const v = view.viewMatrix;
    const p = view.projection;
    const x = v[0]! * dir[0]! + v[4]! * dir[1]! + v[8]! * dir[2]!;
    const y = v[1]! * dir[0]! + v[5]! * dir[1]! + v[9]! * dir[2]!;
    const z = v[2]! * dir[0]! + v[6]! * dir[1]! + v[10]! * dir[2]!;
    if (z >= -0.15) {
      return undefined;
    }
    const w = frame.source.width;
    const h = frame.source.height;
    const invNegZ = 1 / -z;
    const cx = (((p[0]! * x * invNegZ - p[8]! + 1) * w) * 0.5);
    const cy = (((1 - (p[5]! * y * invNegZ - p[9]!)) * h) * 0.5);
    const offAxis = 1 + (x * x + y * y) * invNegZ * invNegZ;
    const radPx =
      Math.ceil(Math.tan(solar.angularRadius) * Math.max(Math.abs(p[0]!) * w, Math.abs(p[5]!) * h) * 0.5 * offAxis * 1.35) +
      16;
    const x0 = Math.max(0, Math.min(w, Math.floor(cx - radPx)));
    const y0 = Math.max(0, Math.min(h, Math.floor(cy - radPx)));
    const x1 = Math.max(0, Math.min(w, Math.ceil(cx + radPx)));
    const y1 = Math.max(0, Math.min(h, Math.ceil(cy + radPx)));
    if (x1 <= x0 || y1 <= y0) {
      return undefined;
    }
    this._transScissor[0] = x0;
    this._transScissor[1] = y0;
    this._transScissor[2] = x1 - x0;
    this._transScissor[3] = y1 - y0;
    return this._transScissor;
  }

  /**
   * @private Actual disk visibility and original camera-plane/radius condition select prepared direct/Bloom bindings. Geometry caches only numeric ids/revisions, never a retired record.
   */
  private _encodeBloom(encoder: GPUCommandEncoder, frame: Record, view: FrameView): boolean {
    const solar = this._bodies.sunView;
    if (
      frame.bloom === undefined ||
      !this._configuration.bloomEnabled ||
      frame.bodies.frameSunEmpty ||
      solar === undefined ||
      this._display.solarHaloIntensity === 0
    ) {
      return false;
    }
    if (
      this._bloomRecord !== frame.id ||
      this._bloomView !== view.viewRevision ||
      this._bloomProjection !== view.projectionRevision ||
      this._bloomCelestial !== this._celestial.revision ||
      this._bloomConfiguration !== this._configuration.revision
    ) {
      this._bloomRegion.update(
        view,
        solar,
        frame.source.width,
        frame.source.height,
        this._configuration.getSnapshot().sun?.halo.scale
      );
      this._bloomRecord = frame.id;
      this._bloomView = view.viewRevision;
      this._bloomProjection = view.projectionRevision;
      this._bloomCelestial = this._celestial.revision;
      this._bloomConfiguration = this._configuration.revision;
    }
    if (this._bloomRegion.radius === 0) {
      return false;
    }
    frame.bloom.encode(encoder, this._bloomRegion, frame.hdr?.telemetry?.claimAtmoBloomWrites());
    return true;
  }
  /**
   * @private Only actual light/celestial notifications capture physical values; frozen time performs no ephemeris/object snapshot work.
   */
  private _updateLight(): void {
    this._lightState.update({
      celestialState: this._celestial,
      light: this._light,
      moonOptions: this._configuration.getSnapshot().naturalLighting,
    });
    this._lightDirty = false;
  }
  /**
   * @private Copy the captured Scene source only when configuration changes; physical ephemeris updates reuse it.
   */
  private _configureLight(): void {
    const source = this._configuration.getSnapshot().light;
    if (source.kind === 'sun') {
      this._light.direction = undefined;
    } else {
      this._emission.x = source.direction![0];
      this._emission.y = source.direction![1];
      this._emission.z = source.direction![2];
      this._light.direction = this._emission;
    }
    this._light.color.red = source.color[0];
    this._light.color.green = source.color[1];
    this._light.color.blue = source.color[2];
    this._light.intensity = source.intensity;
    this._light.illuminanceLux = source.illuminanceLux;
  }
  /**
   * @private Differentiate actual requested state from an older still-drawable environment during preparation.
   */
  private _status(): EnvironmentSnapshot['status'] {
    if (
      !this._configuration.effectEnabled &&
      !this._lightingRequested &&
      (this._current?.volumes.length ?? 0) === 0
    ) {
      return 'disabled';
    }
    if (this._error !== undefined || this._bodies.error !== undefined) {
      return 'failed';
    }
    const resolved = this._configuration.getResolved();
    const current = this._current;
    return current !== undefined &&
      current.activeRevision === this._configuration.revision &&
      current.volumes === this._configuration.getSnapshot().volumes &&
      current.clouds === this._configuration.getSnapshot().clouds &&
      current.volumetricFog === this._configuration.getSnapshot().volumetricFog &&
      (current.cloudGeneration !== undefined) === this._configuration.getSnapshot().clouds.enabled &&
      current.bodies.layout === this._configuration.bodyLayoutKey &&
      current.bloomRequested === this._configuration.bloomEnabled &&
      current.resolved.enabled === resolved.enabled &&
      current.resolved.mediumKey === resolved.mediumKey &&
      (current.view === undefined || current.view.front !== undefined) &&
      this._bodies.ready
      ? 'ready'
      : 'preparing';
  }
  /**
   * @private Notify only real structural/configuration state transitions, never physical per-frame light or submission counters.
   */
  private _announce(): void {
    if (this.weather.revision > 0) {
      const weather = this.weatherSnapshot();
      if (weather !== this._lastWeather) {
        this._lastWeather = weather;
        this._onWeatherState?.(weather);
      }
    }
    const status = this._status();
    const generation = this._current?.view?.outputs[0]?.generation;
    const revision = this._configuration.revision;
    if (
      status === this._announcedStatus &&
      revision === this._announcedRevision &&
      generation === this._announcedGeneration
    ) {
      return;
    }
    this._announcedStatus = status;
    this._announcedRevision = revision;
    this._announcedGeneration = generation;
    this._onState(this.snapshot());
  }
  /**
   * @private Actual ready/error transitions may complete while frames are paused; no stale owner emits after destruction.
   */
  private readonly _onBodiesChanged = (): void => {
    if (!this._destroyed) {
      this._syncRecordExposure();
      this._announce();
      this._announceHdr();
    }
  };
  /**
   * @private Admit a newly requested UE camera against the already configured Scene exposure, before either requested/active HDR state changes.
   */
  private readonly _admitUnrealExposure = (
    globalExposure: number,
    usesPhysicalCamera = this._unrealSettings?.snapshot.usesPhysicalCamera ?? false
  ): void => {
    const followSceneExposure = this._configuration.getSnapshot().atmosphere.enabled && !usesPhysicalCamera;
    _requireJointExposure(globalExposure, this._configuration.exposureMultiplier, followSceneExposure);
  };
  /**
   * @private Scene exposure edits must remain representable for the requested and every still-drawable/prepared UE record, including a pending mode switch.
   */
  private readonly _admitEnvironmentExposure = (
    source: number,
    snapshot: EnvironmentConfigurationSnapshot
  ): void => {
    validateVolumePipeline(
      snapshot,
      this._hdrConfiguration.getSnapshot().enabled,
      this._aaConfiguration.getSnapshot().mode
    );
    validateCloudPipeline(
      snapshot,
      this._hdrConfiguration.getSnapshot().enabled,
      this._aaConfiguration.getSnapshot().mode
    );
    validateVolumetricFogPipeline(snapshot, this._hdrConfiguration.getSnapshot().enabled);
    const requestedSnap = this._hdrSettings.getSnapshot().unreal ? this._unrealSettings?.snapshot : undefined;
    if (requestedSnap !== undefined) {
      _requireJointExposure(requestedSnap.globalExposure, source, snapshot.atmosphere.enabled && !requestedSnap.usesPhysicalCamera);
    }
    for (const record of [this._current, this._ready, this._resizeReady?.record]) {
      const globalExposure = record?.hdr?.unrealGlobalExposure;
      if (globalExposure !== undefined) {
        _requireJointExposure(globalExposure, source, record?.hdr?.unrealFollowsSceneExposure ?? false);
      }
    }
  };
  /**
   * @private Actual TAA admission creates one coordinator and reusable metadata;ordinary Off allocates neither.
   */
  private _ensureTemporal(): void {
    if (this._temporal !== undefined) {
      return;
    }
    this._temporal = new TemporalSceneHistory(this._backend, this._scene.camera, this._colors);
    this._celestial.update(this._scene.clock.currentTime);
    this._updateLight();
    const atmosphere = this._configuration.getSnapshot().atmosphere;
    this._temporalAtmosphereKey = JSON.stringify(atmosphere);
    this._temporalInput = {
      timestamp: 0,
      configuration: this._aaConfiguration.getSnapshot(),
      exposureEV100: this._configuration.getSnapshot().naturalLighting.exposureEV100,
      inputProfile: 'cesium',
      inputGamma: 2.2,
      naturalLighting: false,
      lightSnapshot: this._lightState.getSnapshot()!,
      atmosphereConfiguration: atmosphere,
      celestialRevision: this._celestial.revision,
      celestialAppearanceRevision: this._configuration.revision,
      sunDirectionWC: this._celestial.sunDirectionWC,
      moonDirectionWC: this._celestial.moonDirectionWC,
      moonVisible: false,
    };
  }
  /**
   * @private Current metadata follows actual light update;the Camera loan is consumed synchronously and never retained as accepted state.
   */
  private _captureTemporal(record: Record, view: FrameView): void {
    const input = this._temporalInput!;
    input.timestamp = this._scene.timestamp;
    input.configuration = record.aaConfiguration;
    input.exposureEV100 = this._configuration.getSnapshot().naturalLighting.exposureEV100;
    input.inputProfile = record.sdrTemporal
      ? record.linearSdr && !record.sdrCompositeTarget
        ? 'linear-sdr'
        : 'sdr'
      : record.hdrSettings.inputProfile;
    input.inputGamma = record.hdrSettings.enabled ? record.hdrSettings.gamma : undefined;
    input.naturalLighting = record.lighting !== undefined;
    input.lightSnapshot = this._lightState.getSnapshot()!;
    input.celestialRevision = this._celestial.revision;
    input.moonVisible = this._bodies.moonDraw !== undefined;
    record.temporal!.state.capture(input, view);
  }
  /**
   * @private Numeric edits affect matching actual modes only;older drawable modes retain their own revisions during preparation.
   */
  private _applyAntiAliasing(record: Record, configuration: AntiAliasingSnapshot): void {
    if ((record.temporal !== undefined) !== (configuration.mode === 'taa')) {
      return;
    }
    record.aaConfiguration = configuration;
    record.aaRevision = this._aaConfiguration.revision;
    record.hdr?.configureTemporal(configuration);
    record.sdrTemporal?.configure(configuration);
  }
  /**
   * @private Only actual request/accepted/failure scalars are consumed by frame settlement.
   */
  private _antiAliasingStatus(): AntiAliasingState['status'] {
    return !this._aaConfigured
      ? 'disabled'
      : this._aaError !== undefined
        ? 'failed'
        : this._activeAaRevision === this._aaConfiguration.revision
          ? this._activeAa?.mode === 'taa'
            ? 'ready'
            : 'disabled'
          : 'preparing';
  }
  /**
   * @private Notify real AA transitions only;stable frames create no public snapshot or RPC.
   */
  private _announceAntiAliasing(): void {
    if (!this._aaConfigured) {
      return;
    }
    const status = this._antiAliasingStatus();
    const revision = this._aaConfiguration.revision;
    const active = this._activeAaRevision;
    if (
      status === this._announcedAaStatus &&
      revision === this._announcedAaRevision &&
      active === this._announcedActiveAa
    ) {
      return;
    }
    this._announcedAaStatus = status;
    this._announcedAaRevision = revision;
    this._announcedActiveAa = active;
    this._onAntiAliasingState?.(this.antiAliasingSnapshot());
  }
  /**
   * @private Actual asynchronous cancellation/owner generation boundaries; no repeated schema or numeric validation.
   */
  private _check(epoch: number, signal: AbortSignal): void {
    if (this._destroyed || epoch !== this._epoch || signal.aborted) {
      throw new DOMException('Environment preparation superseded.', 'AbortError');
    }
  }
  /**
   * @private Retire only an unpublished resize binding/color set; its view remains borrowed from current.
   */
  private _discardResizeReady(): void {
    const pending = this._resizeReady;
    this._resizeReady = undefined;
    if (pending !== undefined) {
      this._releaseRecord(pending.record, false);
    }
  }
  /**
   * @private Drop only the unpublished latest candidate.
   */
  private _discardReady(): void {
    const record = this._ready;
    this._ready = undefined;
    if (record !== undefined) {
      this._releaseRecord(record, true);
    }
  }
  /**
   * @private Retire current only at a legal non-encoding boundary.
   */
  private _retireCurrent(): void {
    const record = this._current;
    this._current = undefined;
    if (record !== undefined) {
      this._releaseRecord(record, true);
    }
  }
  /**
   * @private Bindings retire before their borrowed parents; resize may deliberately retain the same view owner.
   */
  private _releaseRecord(record: Record, releaseView: boolean): void {
    record.sdrTemporal?.destroy();
    record.sdrCompositeTarget?.destroy();
    record.hdr?.destroy();
    if (record.cloudGeneration !== undefined) {
      this._clouds.release(record.cloudGeneration);
    }
    record.composite?.destroy();
    record.celestialComposite?.destroy();
    record.bloom?.destroy();
    record.transmission?.destroy();
    record.bodies.destroy();
    record.target.destroy();
    this._colors.release(record.color);
    record.lighting?.destroy();
    if (releaseView) {
      record.view?.destroy();
    }
    if (record.temporal !== undefined) {
      this._temporal!.release(record.temporal);
    }
  }
}

function _celestialAppearanceChanged(
  previous: Pick<SunConfiguration, 'scale' | 'halo'> | undefined,
  next: Pick<SunConfiguration, 'scale' | 'halo'> | undefined
): boolean {
  return (
    (previous?.scale ?? 1) !== (next?.scale ?? 1) ||
    (previous?.halo.scale ?? 1) !== (next?.halo.scale ?? 1) ||
    (previous?.halo.intensity ?? 1) !== (next?.halo.intensity ?? 1)
  );
}

/** Check the actual composed f32 source/output quantities at their joint configuration receiving boundary.
 * @param globalExposure Already derived UE camera multiplier, not raw camera fields.
 * @param sceneExposure Already derived Scene exposure/storage compensation.
 * @returns No value; consumers subsequently use these admitted values without revalidation.
 * @throws RangeError before authoritative configuration changes when either GPU quantity cannot be represented.
 * @private
 */
function _requireJointExposure(
  globalExposure: number,
  sceneExposure: number,
  followSceneExposure = false
): void {
  const source = SCENE_COLOR_SCALE * sceneExposure;
  const output = followSceneExposure ? globalExposure : globalExposure / source;
  if (
    !Number.isFinite(Math.fround(source)) ||
    Math.fround(source) <= 0 ||
    !Number.isFinite(Math.fround(output)) ||
    Math.fround(output) <= 0
  ) {
    throw new RangeError('UE source/output exposure must be positive finite f32.');
  }
}
