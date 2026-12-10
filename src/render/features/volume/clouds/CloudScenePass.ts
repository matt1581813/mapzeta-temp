import type { WeatherVolumeLoader } from '../../weather/WeatherVolumeLoader.js';
import { WeatherGpuResources } from '../../weather/WeatherGpuResources.js';
import type { WeatherSystem } from '../../weather/WeatherSystem.js';
import type { WeatherQualityMode } from '../../../../shared/weather/WeatherTypes.js';
import type { Cartesian3 } from '@cesium/core';
import type {
  CloudCycloneConfiguration,
  CloudGlobalMapConfiguration,
  CloudMotionConfiguration,
  CloudRegionalSeaConfiguration,
} from '../../../../shared/volume/Clouds.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../../pipeline/contracts/FrameView.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { CloudParameters } from './CloudParameters.js';
import type { CloudRadianceParameters } from './CloudRadianceParameters.js';
import type { CloudTextureSet } from './CloudTextureSet.js';
import type { CloudAtmosphereInputs } from './CloudAtmosphereInputs.js';
import { CloudFrameCoordinates } from './CloudFrameCoordinates.js';
import {
  CloudShadowCoordinates,
  captureCloudShadowConfiguration,
  type CloudShadowOptions,
} from './CloudShadowCoordinates.js';
import { CloudShadowPass } from './CloudShadowPass.js';
import { CloudViewPass, type CloudViewOptions } from './CloudViewPass.js';
import { releaseCloudBindings, type CloudPassResources } from './CloudPassResources.js';
import {
  captureCloudGlobalMapParameters,
  CLOUD_GLOBAL_LOCAL_SHADOW_MAX_HEIGHT,
  CLOUD_GLOBAL_MAP_UNIFORM_BYTES,
  GLOBAL_CLOUD_DEFAULT_SHADOW_TOP,
  globalCloudShell,
  type CloudShellBounds,
} from './CloudGlobalMapParameters.js';

import { CLOUD_CYCLONE_UNIFORM_BYTES, packCloudCycloneParameters } from './CloudCycloneVolume.js';
import {
  CLOUD_REGIONAL_SEA_UNIFORM_BYTES,
  packCloudRegionalSeaParameters,
} from './CloudRegionalSeaVolume.js';
import { CloudSeaLightingPass } from './CloudSeaLightingPass.js';

export interface CloudScenePassOptions {
  /** 正式场景每代只编译选定云型。独立调用方省略此项时，保留同步切换所需的两套管线。 */
  readonly planetOnly?: boolean;
  readonly weather?: WeatherSystem;
  readonly weatherVolumes?: WeatherVolumeLoader;
  readonly weatherQuality?: WeatherQualityMode;
  readonly weatherCache?: WeatherGpuResources;
  readonly solarWeights?: ArrayBuffer;
  readonly localWeights?: ArrayBuffer;
  readonly backend: WebGPUBackend;
  readonly textures: CloudTextureSet;
  readonly atmosphere: CloudAtmosphereInputs;
  readonly ellipsoidRadii: Readonly<Cartesian3>;
  readonly parameters: CloudParameters;
  readonly radiance: CloudRadianceParameters;
  readonly globalMap?: CloudGlobalMapConfiguration;
  readonly defaultLayers?: boolean;
  readonly cyclones?: readonly CloudCycloneConfiguration[];
  readonly motion?: CloudMotionConfiguration;
  readonly regionalSea?: CloudRegionalSeaConfiguration;
  readonly shadow?: CloudShadowOptions;
  readonly signal?: AbortSignal;
}
/** Prepared binding addresses are stable for this instance. They may be bound
 * during preparation;actual sampling additionally requires the frame loan
 * returned by currentShadowSampling after encodeShadows or an accepted cache.
 */
export interface CloudShadowSampling {
  readonly texture: GPUTexture;
  readonly view: GPUTextureView;
  readonly parameters: GPUBuffer;
  readonly surfaceParameters: GPUBuffer;
  readonly coordinates: GPUBuffer;
  readonly shadow: GPUBuffer;
  readonly globalMapParameters: GPUBuffer;
  readonly globalMapView: GPUTextureView;
  readonly globalMapSampler: GPUSampler;
  readonly cycloneParameters: GPUBuffer;
  readonly cycloneVolumeView: GPUTextureView;
  readonly hasCycloneVolume: boolean;
  readonly resolution: number;
  readonly cascadeCount: number;
}
/** Scene component;the existing Backend owns its only encoder/submit/rAF.
 * Inputs are borrowed,instance GPU resources survive View resize,and each
 * View owns separate source/depth/photometry bindings.
 */
export class CloudScenePass {
  readonly coordinates = new CloudFrameCoordinates();
  readonly shadowCoordinates: CloudShadowCoordinates;
  readonly statistics = {
    shadowPasses: 0,
    seaLightingDispatches: 0,
    cloudPasses: 0,
    acceptedShadowFrames: 0,
    discardedShadowFrames: 0,
  };
  private readonly _generation: number;
  private _destroyed = false;
  weatherGpu: WeatherGpuResources | undefined;
  private _resources: CloudPassResources | undefined;
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _views = new Set<CloudViewPass>();
  private _shadowPass: CloudShadowPass | undefined;
  private _shadowSampling: CloudShadowSampling | undefined;
  private _start: number | undefined;
  private _view: FrameView | undefined;
  private _dirtyMask = 0;
  private _dirtyCascades = 0;
  private _encodedMask = 0;
  private _validMask = 0;
  private _coordinateRevision = -1;
  private _weatherShadowPending = false;
  private _shadowRevision = -1;
  private _weatherShadowUpload: GPUBuffer | undefined;
  private _submittedShadowRevision = -1;
  private _copiedShadowRevision = -1;
  private _useLocalShadows = true;
  private _parameters: CloudParameters;
  private _radiance: CloudRadianceParameters;
  private _globalMap: CloudGlobalMapConfiguration | undefined;
  private _defaultLayers: boolean;
  private _globalMapUniform: GPUBuffer | undefined;
  private _globalMapValues: Float32Array<ArrayBuffer> | undefined;
  private _cyclones: readonly CloudCycloneConfiguration[] | undefined;
  private _motion: CloudMotionConfiguration | undefined;
  private _motionOriginMs: number | undefined;
  private _motionElapsed = 0;
  private _cycloneUniform!: GPUBuffer;
  private readonly _cycloneValues = new Float32Array(CLOUD_CYCLONE_UNIFORM_BYTES / 4);
  private _regionalSea: CloudRegionalSeaConfiguration | undefined;
  private _regionalSeaUniform!: GPUBuffer;
  private _seaLightingPass: CloudSeaLightingPass | undefined;
  private readonly _regionalSeaValues = new Float32Array(CLOUD_REGIONAL_SEA_UNIFORM_BYTES / 4);
  private readonly _localSun = this._regionalSeaValues.subarray(32, 35);
  private readonly _mappedSun = new Float64Array(3);
  private readonly _previousSun = new Float64Array([NaN, NaN, NaN]);
  private _seaPositionRevision = -1;
  private _seaSettings: CloudRegionalSeaConfiguration | undefined;
  private _seaDriftMetres = NaN;
  private _shell: CloudShellBounds;
  private _legacyShell: CloudShellBounds;
  private _surfaceParameters: GPUBuffer | undefined;
  private constructor(readonly options: CloudScenePassOptions) {
    this._parameters = options.parameters;
    this._radiance = options.radiance;
    this._globalMap = options.globalMap;
    this._defaultLayers = options.defaultLayers ?? false;
    this._cyclones = options.cyclones;
    this._motion = options.motion;
    this._regionalSea = options.regionalSea;
    this._shell = this._legacyShell = options.parameters;
    this._generation = options.backend.deviceGeneration;
    const radius = options.parameters.packed[75]!;
    this.coordinates.configure(options.ellipsoidRadii, radius, options.parameters);
    this.shadowCoordinates = new CloudShadowCoordinates(
      captureCloudShadowConfiguration(
        options.shadow ?? (options.weather === undefined ? undefined : { resolution: 256, cascadeCount: 2 })
      ),
      radius,
      options.ellipsoidRadii,
      options.parameters.packed[74]!
    );
  }
  /** Admit same-owner complete inputs and prepare fixed programs/resources.
   * Outer Scene records keep input owners alive until this consumer retires.
   */
  static async create(options: CloudScenePassOptions): Promise<CloudScenePass> {
    if (
      options.textures.backend !== options.backend ||
      options.atmosphere.backend !== options.backend ||
      options.atmosphere.current === undefined
    ) {
      throw new Error('Cloud Scene requires same-Backend textures and fully accepted atmosphere/sky.');
    }
    if (options.parameters.packed[75] !== options.atmosphere.lease.resolved.parameters.bottomRadius) {
      throw new Error('Cloud mapped radius must equal the accepted atmosphere bottom radius in metres.');
    }
    const owner = new CloudScenePass(options);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Publish admitted values at record adoption, retaining every native reader.
   * @param parameters Captured density values for this accepted medium.
   * @param radiance Captured radiance controls.
   * @param globalMap Captured map controls for the already prepared image.
   * @param defaultLayers Whether the global map supplies the default vertical profile.
   * @param cyclones Placements borrowing the already prepared 3D volume.
   * @param motion Admitted drift and spin controls.
   * @param regionalSea Controls for the borrowed periodic cloud volume.
   * @returns Whether numerical dependencies changed; no native capacity is recreated.
   * @throws Error for an active transaction or a different medium radius.
   */
  configure(
    parameters: CloudParameters,
    radiance: CloudRadianceParameters,
    globalMap = this._globalMap,
    defaultLayers = this._defaultLayers,
    cyclones = this._cyclones,
    motion = this._motion,
    regionalSea = this._regionalSea
  ): boolean {
    this._check();
    if (this._start !== undefined) {
      throw new Error('Cloud configuration must be published between Scene transactions.');
    }
    if (parameters.packed[75] !== this.options.atmosphere.lease.resolved.parameters.bottomRadius) {
      throw new Error('Cloud configuration cannot change its accepted medium radius.');
    }
    const densityChanged = parameters !== this._parameters;
    const radianceChanged = radiance !== this._radiance;
    const globalMapChanged = globalMap !== this._globalMap || defaultLayers !== this._defaultLayers;
    const cyclonesChanged = cyclones !== this._cyclones;
    const motionChanged = motion !== this._motion;
    const regionalSeaChanged = regionalSea !== this._regionalSea;
    if (
      !densityChanged &&
      !radianceChanged &&
      !globalMapChanged &&
      !cyclonesChanged &&
      !motionChanged &&
      !regionalSeaChanged
    ) {
      return false;
    }
    const b = this.options.backend;
    if (densityChanged) {
      const values = new Float32Array(parameters.packed);
      b.device.queue.writeBuffer(this._resources!.cloud, 0, values);
      values[90] = 1;
      b.device.queue.writeBuffer(this._buffers[1]!, 0, values);
      this.coordinates.configure(this.options.ellipsoidRadii, parameters.packed[75]!, parameters);
      this._invalidateShadowField();
      this._parameters = parameters;
    }
    if (radianceChanged) {
      for (let index = 24; index <= 30; index++) {
        if (radiance.packed[index] !== this._radiance.packed[index]) {
          this._invalidateShadowField();
          break;
        }
      }
      b.device.queue.writeBuffer(this._resources!.radiance, 0, new Float32Array(radiance.packed));
      this._radiance = radiance;
    }
    this._globalMap = globalMap;
    this._defaultLayers = defaultLayers;
    if (cyclonesChanged || motionChanged) {
      const hadMotion = this._motion?.enabled === true;
      this._cyclones = cyclones;
      this._motion = motion;
      if (motion?.enabled !== true || motion.speed === 0) {
        this._motionOriginMs = undefined;
        this._motionElapsed = 0;
      }
      if (cyclonesChanged || hadMotion || motion?.enabled === true) {
        this._writeCycloneParameters();
      }
    }
    if (regionalSeaChanged) {
      this._regionalSea = regionalSea;
      if (this._seaLightingPass !== undefined) {
        this._invalidateShadowField();
      }
    }
    if (densityChanged || globalMapChanged || cyclonesChanged || regionalSeaChanged) {
      this._writeGlobalMapParameters();
      this._configureShadowEnvelope();
    }
    if (densityChanged || radianceChanged) {
      this._writeSurfaceParameters();
    }
    return true;
  }
  /** Asynchronously prepare one real input generation without replacing any
   * live View or changing its scale. The caller owns source/coverage/depth.
   */
  async prepareView(options: CloudViewOptions): Promise<CloudViewPass> {
    this._check(options.signal);
    const token = await CloudViewPass.create(
      this._resources!,
      options,
      this._shadowPass!.view,
      () => this.options.backend.frameActive
    );
    try {
      this._check(options.signal);
      this._views.add(token);
      return token;
    } catch (error) {
      token.destroy();
      throw error;
    }
  }
  /** Borrow raster rays separately from stable shadow coverage; standalone callers retain their original single-view behavior. */
  beginFrame(
    rasterView: FrameView,
    light: NaturalLightSnapshot,
    shadowView: FrameView = rasterView,
    timestampMs?: number,
    hasSurfaceDraws = true
  ): void {
    this._check();
    const b = this.options.backend;
    if (this._start !== undefined || !b.frameActive) {
      throw new Error('Cloud Scene needs one original active Backend transaction.');
    }
    this._start = b.frameSubmissionSerial;
    this._view = rasterView;
    this._encodedMask = 0;
    if (this._motion?.enabled === true && this._motion.speed > 0 && timestampMs !== undefined) {
      this._motionOriginMs ??= timestampMs;
      const elapsed = Math.max(0, (timestampMs - this._motionOriginMs) * 0.001);
      if (this._motionElapsed !== elapsed) {
        this._motionElapsed = elapsed;
        this._writeCycloneParameters();
      }
    }
    this.coordinates.update(rasterView);
    this.options.atmosphere.capture(this.coordinates, light);
    if (this._coordinateRevision !== this.coordinates.positionRevision) {
      b.device.queue.writeBuffer(this._resources!.coordinates, 0, this.coordinates.packed);
      this._coordinateRevision = this.coordinates.positionRevision;
    }
    if (this.weatherGpu !== undefined) {
      if (this.weatherGpu.capture(this.coordinates, light, this._globalMap, this._cycloneValues)) {
        this._weatherShadowPending = true;
      }
    } else {
      this._captureRegionalSea(light);
    }
    // Planet-cloud self lighting uses the density field directly. Only a collected
    // surface draw in local shadow range can read this atlas in that rendering path.
    const surfaceOnly = this._globalMapValues![10] === 2 && this.weatherGpu === undefined;
    this._useLocalShadows =
      (!surfaceOnly || hasSurfaceDraws) &&
      (this._globalMapValues![0] === 0 ||
        this.coordinates.packed[7]! < CLOUD_GLOBAL_LOCAL_SHADOW_MAX_HEIGHT);
    if (!this._useLocalShadows) {
      return;
    }
    if (this.weatherGpu?.quality === 'realtime') {
      if (this.weatherGpu.schedule.densityDirty) {
        if (this._shadowRevision < 0) {
          // The fresh BSM has zero optical depth. Give terrain real projection coordinates for this identity
          // atlas until the first accepted density field can supply the shadow producer on the next frame.
          this.shadowCoordinates.update(shadowView, light, this.coordinates);
          b.device.queue.writeBuffer(this._resources!.shadow, 0, this.shadowCoordinates.shadowWriter.bytes);
          this._shadowRevision = this._submittedShadowRevision = this.shadowCoordinates.revision;
          this._weatherShadowPending = true;
        }
        this._useLocalShadows = false;
        return;
      }
      if (
        this._validMask !== 0 &&
        !this._weatherShadowPending &&
        !this._dirtyMask &&
        b.frameSubmissionSerial % 8 !== 0
      ) {
        return;
      }
    }
    if (this._weatherShadowPending) {
      this._invalidateShadowField();
      this._weatherShadowPending = false;
    }
    this._dirtyMask =
      (this._dirtyMask | this.shadowCoordinates.update(shadowView, light, this.coordinates, surfaceOnly)) &
      this.shadowCoordinates.activeMask;
    if (this._shadowRevision !== this.shadowCoordinates.revision) {
      b.device.queue.writeBuffer(
        this._weatherShadowUpload ?? this._resources!.shadow,
        0,
        this.shadowCoordinates.shadowWriter.bytes
      );
      this._shadowRevision = this.shadowCoordinates.revision;
    }
    if (this._dirtyMask) {
      this._dirtyCascades |= this.shadowCoordinates.dirtyCascades;
      this._shadowPass!.capture(this._dirtyMask, this._dirtyCascades);
    }
  }
  /** Density or material changes affect every active light-space slice. */
  private _invalidateShadowField(): void {
    this._dirtyMask |= 3;
    this._dirtyCascades = 0xff;
  }
  /** Before surface direct-light consumers;unchanged geometry opens no pass. */
  encodeShadows(encoder: GPUCommandEncoder): void {
    if (this._start === undefined) {
      throw new Error('Cloud shadow encode needs the current Scene frame.');
    }
    this.weatherGpu?.encode(encoder, this._useLocalShadows && this._dirtyMask !== 0);
    if (
      this._weatherShadowUpload &&
      this._useLocalShadows &&
      this._submittedShadowRevision !== this._shadowRevision &&
      this._copiedShadowRevision !== this._shadowRevision
    ) {
      // Submit the matrices with the matching atlas. A discarded encoder leaves both prior inputs readable.
      encoder.copyBufferToBuffer(this._weatherShadowUpload, 0, this._resources!.shadow, 0, 640);
      this._copiedShadowRevision = this._shadowRevision;
    }
    const lighting = this._seaLightingPass;
    if (this._regionalSeaValues[0] !== 0 && lighting?.isDirty && this.coordinates.packed[7]! < 25000) {
      lighting.encode(encoder);
      this.statistics.seaLightingDispatches = lighting.statistics.dispatches;
    }
    if (!this._useLocalShadows || this._dirtyMask === 0 || this._encodedMask === this._dirtyMask) {
      return;
    }
    this._shadowPass!.encode(encoder);
    this._encodedMask = this._dirtyMask;
    this.statistics.shadowPasses++;
  }
  /** Stable native addresses for preparing readers;not a pixel readiness claim. */
  get preparedShadowResources(): CloudShadowSampling {
    return this._shadowSampling!;
  }
  /** Current admitted density values, including shell bounds; private temporal readers borrow this immutable configuration. */
  get currentParameters(): CloudParameters {
    return this._parameters;
  }
  get currentShell(): CloudShellBounds {
    return this._regionalSeaValues[0] === 1 ? this._shell : this._legacyShell;
  }
  /** Current-frame sampling loan;dirty/uninitialized slices are never exposed. */
  get currentShadowSampling(): CloudShadowSampling | undefined {
    if (this._start === undefined) {
      return undefined;
    }
    if (!this._useLocalShadows) {
      return this._shadowSampling;
    }
    const active = this.shadowCoordinates.activeMask;
    return (this._dirtyMask & ~this._encodedMask) === 0 &&
      ((this._validMask | this._encodedMask) & active) === active
      ? this._shadowSampling
      : undefined;
  }
  /** One cloud physical pass after opaque depth/commonHDR are complete.
   * 修改信息：Codex，2026-11-13 — forward the optional caller-owned front target for a prepared layer token.
   * @param encoder Original active Backend encoder.
   * @param token Live View prepared as composite or independent layer.
   * @param output Same-extent rgba32float output owned by the caller.
   * @param front Same-extent r32float representative mapped-metre front for layer mode; absent for the default mode.
   * @param guide Low-resolution truncation limit or the full-resolution repair validity target.
   * @param moments Variance history cleared at partial pixels by realtime weather repair.
   * @returns No value. The token releases its attachment views after encoding.
   * @throws Error for an absent Scene transaction,retired View,uninitialized shadows or native encoding failure.
   */
  encode(
    encoder: GPUCommandEncoder,
    token: CloudViewPass,
    output: GPUTextureView,
    front?: GPUTextureView,
    guide?: GPUTextureView,
    moments?: GPUTextureView
  ): void {
    if (this._start === undefined || !this._views.has(token) || this.currentShadowSampling === undefined) {
      throw new Error('Cloud encode requires a live View and current initialized shadow slices.');
    }
    token.encode(encoder, output, this._view!, front, guide, moments);
    this.statistics.cloudPasses++;
  }
  /** Actual accepted serial wins even when an observer throws after submit. */
  endFrame(): void {
    if (this._start === undefined) {
      return;
    }
    const accepted = this.options.backend.frameSubmissionSerial !== this._start;
    if (accepted && this._copiedShadowRevision !== -1) {
      this._submittedShadowRevision = this._copiedShadowRevision;
    }
    this._copiedShadowRevision = -1;
    this.weatherGpu?.schedule.settle(accepted);
    this._seaLightingPass?.settle(accepted);
    if (this._encodedMask) {
      if (accepted) {
        this._validMask |= this._encodedMask;
        this._dirtyMask &= ~this._encodedMask;
        this._dirtyCascades = 0;
        this.statistics.acceptedShadowFrames++;
      } else {
        this.statistics.discardedShadowFrames++;
      }
    }
    this._start = undefined;
    this._view = undefined;
    this._encodedMask = 0;
  }
  /** Retire View readers before caller-owned resize input attachments. */
  releaseView(token: CloudViewPass): void {
    if (this._views.delete(token)) {
      token.destroy();
    }
  }
  /** Retire every native reader before buffers/atlas and external input owners. */
  destroy(): void {
    this._destroyed = true;
    this._view = undefined;
    this._start = undefined;
    for (const view of this._views) {
      view.destroy();
    }
    this._views.clear();
    this._shadowPass?.destroy();
    this._shadowPass = undefined;
    this.weatherGpu?.release();
    this.weatherGpu = undefined;
    this._seaLightingPass?.destroy();
    this._seaLightingPass = undefined;
    const b = this.options.backend;
    releaseCloudBindings(b, this._groups);
    if (!b.destroyed) {
      for (const buffer of this._buffers) {
        b.releaseBufferResource(buffer);
      }
    }
    this._buffers.length = 0;
    this._shadowSampling = undefined;
    this._resources = undefined;
  }
  private _check = (signal?: AbortSignal): void => {
    if (
      this._destroyed ||
      this.options.backend.destroyed ||
      this.options.backend.deviceGeneration !== this._generation
    ) {
      throw new Error('Cloud Scene owner/device retired.');
    }
    if (this.options.signal?.aborted) {
      throw this.options.signal.reason;
    }
    if (signal?.aborted) {
      throw signal.reason;
    }
  };
  private _buffer(label: string, bytes: number): GPUBuffer {
    const buffer = this.options.backend.createBufferResource({
      label,
      size: bytes,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.push(buffer);
    return buffer;
  }
  private async _prepare(): Promise<void> {
    this._check();
    const o = this.options;
    const b = o.backend;
    const cloud = this._buffer('Cloud Scene density', 384);
    const shadowCloud = this._buffer('Cloud Scene shadow density', 384);
    const radiance = this._buffer('Cloud Scene radiance controls', 144);
    const coordinates = this._buffer('Cloud Scene fixed world', 144);
    const shadow = this._buffer('Cloud Scene shadow sampling', 640);
    const globalMap = this._buffer('Cloud global map controls', CLOUD_GLOBAL_MAP_UNIFORM_BYTES);
    this._globalMapUniform = globalMap;
    const cyclones = this._buffer('Cloud cyclone controls', CLOUD_CYCLONE_UNIFORM_BYTES);
    this._cycloneUniform = cyclones;
    const regionalSea = this._buffer('Cloud regional sea controls', CLOUD_REGIONAL_SEA_UNIFORM_BYTES);
    this._regionalSeaUniform = regionalSea;
    // WebGPU initializes new buffers to zero, which is the inactive shader state.
    if (o.textures.hasCycloneVolume || this._motion?.enabled === true) {
      this._writeCycloneParameters();
    }
    this._writeGlobalMapParameters();
    this._configureShadowEnvelope();
    const normal = new Float32Array(o.parameters.packed);
    const shadowParameters = new Float32Array(normal);
    shadowParameters[90] = 1;
    b.device.queue.writeBuffer(cloud, 0, normal);
    b.device.queue.writeBuffer(shadowCloud, 0, shadowParameters);
    b.device.queue.writeBuffer(radiance, 0, new Float32Array(o.radiance.packed));
    if (o.weatherCache) {
      this.weatherGpu = o.weatherCache.retain();
    } else if (o.weather !== undefined) {
      this.weatherGpu = new WeatherGpuResources(
        b,
        o.textures,
        o.weather,
        o.weatherQuality!,
        o.weatherVolumes!
      );
      await this.weatherGpu.prepare(o.solarWeights!, o.localWeights!, o.signal);
      this._check();
    } else if (o.textures.hasRegionalSea) {
      this._seaLightingPass = await CloudSeaLightingPass.create(
        b,
        o.textures.regionalSeaModelingView,
        o.textures.regionalSeaSampler,
        o.signal
      );
      this._check();
    }
    if (this.weatherGpu?.quality === 'realtime') {
      this._weatherShadowUpload = b.createBufferResource({
        label: 'Weather shadow projection upload',
        size: 640,
        usage: GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
      });
      this._buffers.push(this._weatherShadowUpload);
    }
    const numbersLayout = await b.bindGroupLayouts.getOrCreate({
      entries: [
        384,
        512,
        144,
        CLOUD_GLOBAL_MAP_UNIFORM_BYTES,
        CLOUD_CYCLONE_UNIFORM_BYTES,
        CLOUD_REGIONAL_SEA_UNIFORM_BYTES,
      ].map((minBindingSize, binding) => ({
        binding,
        visibility: 6,
        buffer: { type: 'uniform', minBindingSize },
      })),
    });
    this._check();
    const atmosphere = o.atmosphere.current!;
    this._groups.push(
      await b.bindGroups.getOrCreate({
        layout: numbersLayout,
        bindings: [cloud, atmosphere.uniform, radiance, globalMap, cyclones, regionalSea].map(
          (buffer, binding) => ({
            binding,
            resource: b.resources.get(buffer),
          })
        ),
      })
    );
    this._check();
    this._groups.push(
      await b.bindGroups.getOrCreate({
        layout: numbersLayout,
        bindings: [shadowCloud, atmosphere.uniform, radiance, globalMap, cyclones, regionalSea].map(
          (buffer, binding) => ({
            binding,
            resource: b.resources.get(buffer),
          })
        ),
      })
    );
    this._check();
    this._resources = {
      planetOnly: o.planetOnly,
      weather: this.weatherGpu,
      backend: b,
      textures: o.textures,
      atmosphere,
      numbersLayout,
      normalNumbers: this._groups[0]!,
      shadowNumbers: this._groups[1]!,
      cloud,
      radiance,
      coordinates,
      shadow,
      regionalSeaLightingView: this._seaLightingPass?.view ?? o.textures.views[2]!,
      isPlanetCloudActive: () => this._globalMapValues![10] === 2,
      isRegionalSeaViewActive: () => this._globalMapValues![0] === 1 && this._regionalSeaValues[0] === 1,
      check: this._check,
    };
    this._shadowPass = await CloudShadowPass.create(this._resources, this.shadowCoordinates, o.signal);
    this._check();
    this._surfaceParameters = this._buffer('Cloud surface shadow controls', 16);
    this._writeSurfaceParameters();
    this._shadowSampling = Object.freeze({
      texture: this._shadowPass.texture,
      view: this._shadowPass.view,
      parameters: cloud,
      surfaceParameters: this._surfaceParameters,
      coordinates,
      shadow,
      resolution: this.shadowCoordinates.configuration.resolution,
      cascadeCount: this.shadowCoordinates.configuration.cascadeCount,
      globalMapParameters: globalMap,
      globalMapView: o.textures.globalMapView,
      globalMapSampler: o.textures.globalMapSampler,
      cycloneParameters: cyclones,
      cycloneVolumeView: o.textures.cycloneVolumeView,
      hasCycloneVolume: o.textures.hasCycloneVolume,
    });
  }
  /** Update camera-relative sampling separately from the cached optical volume. */
  private _captureRegionalSea(light: NaturalLightSnapshot): void {
    const lighting = this._seaLightingPass;
    if (lighting === undefined) {
      return;
    }
    const values = this._regionalSeaValues;
    const b = this.options.backend;
    const settings = this._regionalSea;
    if (
      this._globalMapValues![0] === 0 ||
      settings?.enabled === false ||
      this.coordinates.packed[7]! >= 22000
    ) {
      if (values[0] !== 0) {
        values[0] = 0;
        b.device.queue.writeBuffer(this._regionalSeaUniform, 0, values);
        this._invalidateShadowField();
      }
      return;
    }
    const motion = this._motion;
    const drift = motion?.enabled
      ? (motion.timeOffsetSeconds + this._motionElapsed * motion.speed) * 18 * motion.detailAdvectionSpeed
      : 0;
    const sun = light.direction;
    const previousSun = this._previousSun;
    const sunChanged = previousSun[0] !== sun[0] || previousSun[1] !== sun[1] || previousSun[2] !== sun[2];
    const positionRevision = this.coordinates.positionRevision;
    if (
      values[0] === 1 &&
      !sunChanged &&
      this._seaPositionRevision === positionRevision &&
      this._seaSettings === settings &&
      this._seaDriftMetres === drift
    ) {
      return;
    }
    const radius = this._parameters.packed[75]!;
    if (sunChanged) {
      const radii = this.options.ellipsoidRadii;
      const x = (sun[0]! * radius) / radii.x;
      const y = (sun[1]! * radius) / radii.y;
      const z = (sun[2]! * radius) / radii.z;
      const valid = Math.hypot(x, y, z) > 1e-8;
      this._mappedSun[0] = valid ? x : 0;
      this._mappedSun[1] = valid ? y : 0;
      this._mappedSun[2] = valid ? z : 1;
      previousSun.set(sun);
    }
    const shadowChanged =
      values[0] === 0 ||
      this._seaPositionRevision !== positionRevision ||
      this._seaSettings !== settings ||
      this._seaDriftMetres !== drift;
    const meta = this.options.textures.regionalSeaMeta!;
    packCloudRegionalSeaParameters(
      settings,
      motion,
      this._motionElapsed,
      radius,
      this.coordinates.mappedObserver,
      this._mappedSun,
      true,
      values,
      meta.tileSizeMetres
    );
    b.device.queue.writeBuffer(this._regionalSeaUniform, 0, values);
    this._seaPositionRevision = positionRevision;
    this._seaSettings = settings;
    this._seaDriftMetres = drift;
    if (shadowChanged) {
      this._invalidateShadowField();
    }
    lighting.capture(
      this._localSun,
      values[23]!,
      values[35]!,
      (settings?.topAltitudeMetres ?? meta.topAltitudeMetres) -
        (settings?.baseAltitudeMetres ?? meta.baseAltitudeMetres),
      values[2]!,
      meta.sdfMinMetres,
      meta.sdfMaxMetres,
      meta.modelingDims
    );
  }
  /** @private The local atlas and all volume/surface readers share the same motion phase. */
  private _writeCycloneParameters(): void {
    const texture = this.options.textures.cycloneVolumeMeta;
    packCloudCycloneParameters(
      this._cyclones,
      this._motion,
      this._motionElapsed,
      this._parameters.packed[75]!,
      texture?.sdfMinNorm ?? 0,
      texture?.sdfMaxNorm ?? 0,
      texture !== undefined,
      this._cycloneValues
    );
    this.options.backend.device.queue.writeBuffer(this._cycloneUniform, 0, this._cycloneValues);
    this._invalidateShadowField();
  }
  /** @private Update the existing address. Lighting-only controls leave cached atlas texels valid. */
  private _writeGlobalMapParameters(): void {
    const values = captureCloudGlobalMapParameters(
      this._globalMap,
      this._defaultLayers,
      this.options.textures.globalMapWidth,
      this._parameters,
      this._cyclones,
      this._regionalSea,
      this.options.textures.hasRegionalSea,
      !this.options.weather && !this.options.weatherCache
    );
    const previous = this._globalMapValues;
    if (previous !== undefined && (values[0] !== 0 || previous[0] !== 0)) {
      for (let i = 0; i < values.length; i++) {
        const shapesShadow = i < 8 || (i >= 24 && values[10] === 2);
        if (shapesShadow && values[i] !== previous[i]) {
          this._invalidateShadowField();
          break;
        }
      }
    }
    this.options.backend.device.queue.writeBuffer(this._globalMapUniform!, 0, values);
    this._globalMapValues = values;
    this._legacyShell = globalCloudShell(
      this._globalMap,
      this._defaultLayers,
      this.options.textures.globalMapWidth,
      this._parameters,
      this._cyclones,
      undefined,
      false,
      values[10] === 2
    );
    this._shell = { minimumHeight: values[22]!, maximumHeight: values[23]! };
  }
  /** @private Fit the atlas plane to both fields so switching modes keeps its geometry stable. */
  private _configureShadowEnvelope(): void {
    const legacyTop = this._parameters.packed[74]!;
    const globalTop =
      this._defaultLayers && this.options.textures.globalMapWidth > 0
        ? GLOBAL_CLOUD_DEFAULT_SHADOW_TOP
        : legacyTop;
    const cycloneTop = this._cyclones?.length ? this._shell.maximumHeight : 0;
    const seaTop =
      this._globalMapValues![0] === 1 &&
      this.options.textures.hasRegionalSea &&
      this._regionalSea?.enabled !== false
        ? (this._regionalSea?.topAltitudeMetres ?? 2250)
        : 0;
    this.shadowCoordinates.configure(Math.max(legacyTop, globalTop, cycloneTop, seaTop));
  }
  /**
   * @private Surface readers need only radius,top,filter radius and PCF tap count.
   */
  private _writeSurfaceParameters(): void {
    this.options.backend.device.queue.writeBuffer(
      this._surfaceParameters!,
      0,
      new Float32Array([
        this._parameters.packed[75]!,
        this._parameters.packed[74]!,
        this._radiance.packed[22]!,
        this._radiance.packed[23]!,
      ])
    );
  }
}
