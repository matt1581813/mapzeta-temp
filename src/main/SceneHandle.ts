import { WeatherHandle } from './WeatherHandle.js';
import { WindHandle } from './WindHandle.js';
import { validateCloudPipeline } from '../shared/volume/Clouds.js';
import { validateVolumetricFogPipeline } from '../shared/volume/VolumetricFog.js';
import type { EnvironmentConfigurationSnapshot } from '../shared/environment/EnvironmentConfiguration.js';
import type { SceneSnapshot } from '../shared/protocol/SceneProtocol.js';
import type { FrameTaskOperation } from '../shared/protocol/FrameTaskProtocol.js';
import { FrameTaskBinding } from './tasks/FrameTaskBinding.js';
import type { MainFrameClock, MainTaskHost } from './tasks/FrameTaskBinding.js';
import type { SceneWorkerClient } from './bridge/SceneWorkerClient.js';
import { SceneAssetLoader } from './SceneAssetLoader.js';
import {
  defaultAssetLoaderGroup,
  readAssetLoaderSlots,
  type AssetLoaderOptions,
} from '../shared/assets/AssetLoaderOptions.js';
import { ModelCollectionHandle } from './ModelCollectionHandle.js';
import { DestructionWorldHandle } from './destruction/DestructionWorldHandle.js';
import { MaterialPhysicsRegistryHandle } from './physics/MaterialPhysicsRegistryHandle.js';
import { GlobeHandle } from './GlobeHandle.js';
import { ImageryLayerCollectionHandle } from './ImageryLayerCollectionHandle.js';
import { ResourceCacheHandle } from './ResourceCacheHandle.js';
import {
  EnvironmentConfiguration,
  environmentRequest,
} from '../shared/environment/EnvironmentConfiguration.js';
import type {
  EnvironmentOptions,
  EnvironmentSnapshot,
} from '../shared/environment/EnvironmentConfiguration.js';
import { HdrConfiguration } from '../shared/postProcess/HdrConfiguration.js';
import type { HdrOptions } from '../shared/postProcess/HdrTypes.js';
import type { HdrState } from '../shared/postProcess/HdrState.js';
import { prepareEarthOrientationConfiguration } from './astronomy/prepareEarthOrientationConfiguration.js';
import type {
  EarthOrientationOptions,
  EarthOrientationSnapshot,
} from '../shared/astronomy/EarthOrientationConfiguration.js';
import { AntiAliasingBinding } from './AntiAliasingBinding.js';
import { AntiAliasingConfiguration } from '../shared/postProcess/AntiAliasingConfiguration.js';
import type {
  AntiAliasingOptions,
  AntiAliasingSnapshot,
} from '../shared/postProcess/AntiAliasingConfiguration.js';
import type { AntiAliasingState } from '../shared/postProcess/AntiAliasingState.js';

/** Stable main-thread Scene identity; authoritative Scene and GPU state remain in the Worker. */
export class SceneHandle {
  readonly defaultLoader: SceneAssetLoader;
  private _nextLoaderId = 1;

  createAssetLoader(options: AssetLoaderOptions = {}): SceneAssetLoader {
    const readSlots = readAssetLoaderSlots(options.readSlots ?? defaultAssetLoaderGroup.readSlots);
    return new SceneAssetLoader(
      { id: this._nextLoaderId++, readSlots },
      this.models.addToGroup.bind(this.models)
    );
  }
  readonly frameTasks: FrameTaskBinding<SceneHandle>;
  /** Global multi-domain physical material manager (presets, custom registration, and class defaults). */
  readonly materialPhysics: MaterialPhysicsRegistryHandle;
  readonly models: ModelCollectionHandle;
  readonly destruction: DestructionWorldHandle;
  readonly globe: GlobeHandle;
  readonly weather: WeatherHandle;
  readonly wind: WindHandle;
  readonly imageryLayers: ImageryLayerCollectionHandle;
  readonly resourceCache: ResourceCacheHandle;
  private readonly _bridge: SceneWorkerClient;
  private _environmentRequest: EnvironmentConfigurationSnapshot | undefined;
  private readonly _hdr = new HdrConfiguration();
  private readonly _antiAliasing: AntiAliasingBinding;

  /**
   * @internal
   * @param bridge One Viewer-owned transport.
   * @param clock Native main-thread frame API.
   */
  constructor(
    bridge: SceneWorkerClient,
    clock: MainFrameClock,
    private readonly _canvas?: HTMLCanvasElement
  ) {
    this._bridge = bridge;
    this._environmentRequest = bridge.snapshot.environment?.requested;
    if (bridge.snapshot.hdr !== undefined) {
      this._hdr.adopt(bridge.snapshot.hdr.requested);
    }
    this._antiAliasing = new AntiAliasingBinding(bridge, bridge.snapshot.antiAliasing);
    bridge.addEventListener('antiAliasingState', this._onAntiAliasingState);
    this.resourceCache = new ResourceCacheHandle(bridge);
    this.materialPhysics = new MaterialPhysicsRegistryHandle(bridge);
    this.models = new ModelCollectionHandle(bridge, this.resourceCache, this.materialPhysics);
    this.destruction = new DestructionWorldHandle(bridge, this.models, this.materialPhysics);
    this.defaultLoader = new SceneAssetLoader(
      defaultAssetLoaderGroup,
      this.models.addToGroup.bind(this.models)
    );
    this.globe = new GlobeHandle(bridge);
    this.weather = new WeatherHandle(bridge);
    this.wind = new WindHandle(bridge);
    this.imageryLayers = new ImageryLayerCollectionHandle(bridge, this.resourceCache);
    this.frameTasks = new FrameTaskBinding(new SceneTaskHost(this, bridge), clock);
  }

  /**
   * Pick the nearest visible model surface at canvas-local CSS coordinates. Empty space returns undefined.
   * @throws Error for a closed/faulted handle.
   */
  async pick(position: {
    readonly x: number;
    readonly y: number;
  }): Promise<import('../shared/data/ScenePick.js').ScenePickResult | undefined> {
    this._bridge.requireLive();
    if (!Number.isFinite(position.x) || !Number.isFinite(position.y)) {
      throw new TypeError('Expected finite canvas-local CSS coordinates.');
    }
    const rect = this._canvas!.getBoundingClientRect();
    if (position.x < 0 || position.y < 0 || position.x >= rect.width || position.y >= rect.height) {
      return undefined;
    }
    return this._bridge.pick(position.x / rect.width, position.y / rect.height);
  }

  /** Most recent explicit or subscribed snapshot. */
  getSnapshot(): SceneSnapshot {
    this._bridge.requireLive();
    return this._bridge.snapshot;
  }
  /** Replace Scene-owned Earth reference data; preparation does not block the API or reset the scene.
   * @param configuration Complete mode/EOP/XYS/leap policy; omission restores the original approximation.
   * @returns Actual requested/active data state; readiness and observed coverage remain distinct from presentation and satellite propagation.
   * @throws Entry,transport or Worker owner error; asynchronous data failures use earthOrientationerror and retain usable active data.
   */
  async configureEarthOrientation(configuration: EarthOrientationOptions): Promise<EarthOrientationSnapshot> {
    this._bridge.requireLive();
    const captured = prepareEarthOrientationConfiguration(configuration);
    return (await this._bridge.request({ type: 'configureEarthOrientation', configuration: captured }))
      .earthOrientation!;
  }
  /** Replace environment settings through the actual Worker owner.
   * @param configuration Complete atmosphere/sky/light/natural-light configuration; omission restores native defaults.
   * @returns Requested/active state after receipt. Ready requires a real later native submission, reported in Scene snapshots/events.
   * @throws TypeError for invalid external input, or the actual Worker command/lifetime error.
   */
  async configureEnvironment(configuration: EnvironmentOptions): Promise<EnvironmentSnapshot> {
    const previous = this._environmentRequest;
    const captured = EnvironmentConfiguration.normalize(configuration, previous);
    validateCloudPipeline(captured, this._hdr.getSnapshot().enabled, this._antiAliasing.configuration.mode);
    validateVolumetricFogPipeline(captured, this._hdr.getSnapshot().enabled);
    const pending = this._bridge.request({
      type: 'configureEnvironment',
      configuration: environmentRequest(captured),
    });
    this._environmentRequest = captured;
    try {
      return (await pending).environment!;
    } catch (error) {
      if (this._environmentRequest === captured) {
        this._environmentRequest = previous;
      }
      throw error;
    }
  }
  /** Patch HDR data at the main-thread entry; issue-order staging preserves consecutive updates before their replies arrive.
   * @param configuration Partial native Cesium/UE parameters. Omitted groups retain their previous requested values; enabled must select a migrated real consumer.
   * @returns Requested/active Worker state after receipt; later ready/failed is observable through hdrState/hdrerror and inspect.
   * @throws Original validation, unavailable consumer, transport capacity or Worker ownership error, without changing the previous applied frame.
   */
  async updateHdrConfiguration(configuration: HdrOptions): Promise<HdrState> {
    this._bridge.requireLive();
    const previous = this._hdr.getSnapshot();
    const next = HdrConfiguration.normalize(configuration, previous);
    if (this._environmentRequest !== undefined) {
      validateCloudPipeline(this._environmentRequest, next.enabled, this._antiAliasing.configuration.mode);
      validateVolumetricFogPipeline(this._environmentRequest, next.enabled);
    }
    const request = this._bridge.request({ type: 'configureHdr', configuration: next });
    this._hdr.adopt(next);
    const staged = this._hdr.getSnapshot();
    try {
      return (await request).hdr!;
    } catch (error) {
      if (this._hdr.getSnapshot() === staged) {
        this._hdr.adopt(previous);
      }
      throw error;
    }
  }
  /** Last immutable main-side AA request;GPU state remains in the Worker.
   * @throws Closed/faulted Scene error.
   */
  get antiAliasingConfiguration(): AntiAliasingSnapshot {
    this._bridge.requireLive();
    return this._antiAliasing.configuration;
  }
  /**
   * @returns Immutable main request/last accepted native AA status without a remote query;newer issued requests cannot be overwritten by older receipts.
   * @throws Closed/faulted Scene error.
   */
  getAntiAliasingState(): AntiAliasingState {
    this._bridge.requireLive();
    return this._antiAliasing.state;
  }
  /**
   * @param configuration Supported Off/TAA patch for the active SDR or HDR color path.
   * @returns This command's received state;ready/failed arrives through change-only events or inspect.
   * @throws Validation,profile,transport or native owner error.
   */
  updateAntiAliasingConfiguration(configuration: AntiAliasingOptions): Promise<AntiAliasingState> {
    const next = AntiAliasingConfiguration.normalize(configuration, this._antiAliasing.configuration);
    if (this._environmentRequest !== undefined) {
      validateCloudPipeline(this._environmentRequest, this._hdr.getSnapshot().enabled, next.mode);
    }
    return this._antiAliasing.update(configuration);
  }
  /**
   * @returns Explicit cut-reset acknowledgement;the next actual frame initializes history without a new allocation.
   * @throws Actual Scene/transport error.
   */
  resetAntiAliasingHistory(): Promise<void> {
    return this._antiAliasing.resetHistory();
  }
  /**
   * @private The bridge already decoded state;ignore superseded publications before forwarding user events/errors.
   */
  private readonly _onAntiAliasingState = (event: Event): void => {
    if (!this._antiAliasing.applyFeedback((event as CustomEvent<AntiAliasingState>).detail)) {
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  };

  /**
   * @internal Release main-local tasks before remote Scene destruction.
   */
  destroy(): void {
    this._bridge.removeEventListener('antiAliasingState', this._onAntiAliasingState);
    this.frameTasks.destroy();
    this.weather.destroy();
    this.wind.destroy();
    this.destruction.destroy();
    this.materialPhysics.destroy();
    this.models.destroy();
    this.imageryLayers.destroy();
  }
}

/**
 * @private Adapt the concrete Scene/transport owner to the local task queue, once per Viewer.
 */
class SceneTaskHost implements MainTaskHost<SceneHandle> {
  readonly scene: SceneHandle;
  readonly signals: EventTarget;
  private readonly _bridge: SceneWorkerClient;

  /**
   * @param scene Stable public handle.
   * @param bridge Its dedicated transport and signal source.
   */
  constructor(scene: SceneHandle, bridge: SceneWorkerClient) {
    this.scene = scene;
    this._bridge = bridge;
    this.signals = bridge;
  }
  /** Enforce the existing dedicated-channel lifetime at public task admission. */
  requireLive(): void {
    this._bridge.requireLive();
  }
  /**
   * @param operation Task registration/configuration.
   * @returns Remote acknowledgement after synchronous native cloning.
   */
  async sendTaskOperation(operation: FrameTaskOperation): Promise<void> {
    await this._bridge.request(operation);
  }
  /** Report a local callback/subscription failure without claiming the Scene transport has failed.
   * Modification: Codex,2026-10-31;native input and pending content promises must survive a main-local user exception.
   * @param error Actual local error,forwarded unchanged to the Viewer's existing public error event.
   */
  reportError(error: Error): void {
    this._bridge.dispatchEvent(new ErrorEvent('taskerror', { message: error.message, error }));
  }
}
