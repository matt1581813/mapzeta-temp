import type { CloudShadowSampling } from '../../volume/clouds/CloudScenePass.js';
import { cloudCycloneSurfaceShader, cloudSurfaceShader } from '../../volume/clouds/CloudSurfaceShader.js';
import { CLOUD_GLOBAL_MAP_UNIFORM_BYTES } from '../../volume/clouds/CloudGlobalMapParameters.js';
import { CLOUD_CYCLONE_UNIFORM_BYTES } from '../../volume/clouds/CloudCycloneVolume.js';
import wetLandResponse from './shaders/globeWeatherSurface.wgsl';
import lightingCode from './shaders/globeLighting.wgsl';
import atmosphereCode from './shaders/globeLightingAtmosphere.wgsl';
// Actual solar/lunar surface ABI adapted from accepted Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { UniformValueHistory } from '../../../gpu/UniformValueHistory.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type { PreparedGroupCommand } from '../../../gpu/shaders/DrawBindingCompiler.js';
import type { NaturalLightSnapshot } from './NaturalLightingState.js';
import type { AtmosphereViewFrame } from '../atmosphere/AtmosphereViewRenderer.js';

export interface GlobeLightingOptions {
  /** Borrowed initialized-in-frame BSM addresses; the cloud generation outlives this reader. */
  readonly cloudShadow?: CloudShadowSampling | undefined;
  /** Actual Globe radii in ECEF metres; already admitted by the geometry receiving owner. */
  readonly radii: readonly [number, number, number];
  /** Positive pre-exposure derived once from admitted Scene EV and physical material/light bounds. */
  readonly preExposure: number;
  readonly weatherSurface?: boolean;
  /** Borrowed real current-medium T; absent compiles the original no-atmosphere material variant. */
  readonly transmittance?: GPUTextureView | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** One prepared Scene/record light binding shared by all actual surface tiles and imagery batches. */
export class GlobeLightingUniforms {
  readonly shaderCode: string;
  readonly shaderArguments: string;
  readonly variantKey: string;
  layout!: BindGroupLayoutRecord;
  command!: PreparedGroupCommand;
  private _pages: UniformPageSet | undefined;
  private _placeholder: UniformPageSlot | undefined;
  private _history: UniformValueHistory | undefined;
  private _group: BindGroupRecord | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private readonly _offsets = [0];
  private readonly _generation: number;
  private readonly _atmosphere: boolean;
  private _closed = false;
  private _preExposure: number;
  private _capturedPre = NaN;
  private _snapshot: NaturalLightSnapshot | undefined;
  private _view: AtmosphereViewFrame['view'] | undefined;
  private readonly _values = {
    sunDirectionLux: [0, 0, 0, 0],
    sunColor: [0, 0, 0, 0],
    moonPositionLux: [0, 0, 0, 0],
    moonColor: [0, 0, 0, 0],
    normalScale: [0, 0, 0, 1],
    atmosphereObserver: [0, 0, 0, 0],
    atmosphereMapScale: [0, 0, 0, 0],
    atmosphereRadii: [0, 0, 0, 0],
    weatherSurface: [0, 0, 0, 0],
    weatherReserved0: [0, 0, 0, 0],
    weatherReserved1: [0, 0, 0, 0],
    weatherReserved2: [0, 0, 0, 0],
  };
  /**
   * @private Retain admitted owner/options and private fixed vectors. Derived inverse radii are validated by the existing packer at preparation.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _options: GlobeLightingOptions
  ) {
    this.variantKey =
      Number(_options.transmittance !== undefined) +
      '.' +
      Number(_options.cloudShadow !== undefined) +
      (_options.cloudShadow?.hasCycloneVolume ? '.cyclone' : '') +
      (_options.weatherSurface ? '.wet-land' : '');
    this.shaderArguments =
      _options.transmittance === undefined
        ? ''
        : _options.cloudShadow === undefined
          ? ',input.positionRelativeWC'
          : ',input.positionRelativeWC,input.position.xy';
    let code = _options.transmittance === undefined ? lightingCode : atmosphereCode;
    if (_options.weatherSurface) {
      code = code
        .replace(
          '// WEATHER_SURFACE_MEMBERS',
          'weatherSurface:vec4f,weatherReserved0:vec4f,weatherReserved1:vec4f,weatherReserved2:vec4f,'
        )
        .replace('// WEATHER_SURFACE_RESPONSE', wetLandResponse);
    }
    if (_options.cloudShadow !== undefined) {
      code =
        (_options.cloudShadow.hasCycloneVolume ? cloudCycloneSurfaceShader : cloudSurfaceShader) +
        code
          .replace('positionRelativeWC: vec3f)', 'positionRelativeWC: vec3f, screenCoordinate:vec2f)')
          .replace(
            ' * select(vec3f(1.0)',
            ' * cloudSurfaceTransmission(positionRelativeWC, naturalLighting.sunDirectionLux.xyz,screenCoordinate) * select(vec3f(1.0)'
          );
    }
    this.shaderCode = code;
    this._generation = _backend.deviceGeneration;
    this._atmosphere = _options.transmittance !== undefined;
    this._preExposure = _options.preExposure;
    const v = this._values.normalScale;
    const r = _options.radii;
    v[0] = 1 / (r[0] * r[0]);
    v[1] = 1 / (r[1] * r[1]);
    v[2] = 1 / (r[2] * r[2]);
    v[3] = _options.preExposure;
  }
  /** Prepare native uniform/material dependencies on the existing Backend, outside frame execution.
   * @param backend This Scene's sole GPU/registry/transaction owner.
   * @param options Actual radii,derived pre-exposure,optional borrowed T and pending-record cancellation.
   * @returns Complete light owner; no draw,frame driver,submit or resource-worker request is created.
   * @throws Actual native/derived-ABI or cancellation error after complete partial/late cleanup.
   */
  static async create(backend: WebGPUBackend, options: GlobeLightingOptions): Promise<GlobeLightingUniforms> {
    const owner = new GlobeLightingUniforms(backend, options);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /**
   * @returns Whether this immutable pipeline/binding contract includes actual ground-atmosphere transmission.
   */
  get atmosphere(): boolean {
    return this._atmosphere;
  }
  /**
   * @param value Already admitted physical storage scale,changed at the Scene configuration boundary.
   * @returns No value; next capture updates numeric bytes without new resources.
   */
  configurePreExposure(value: number): void {
    this._preExposure = value;
  }
  /** Capture physical values once before this Scene's surface pass, retaining distinct same-frame values.
   * @param snapshot Validated immutable Scene physical light state; colors/lux are independent of display exposure.
   * @param frame Actual same-medium encoded View loan,required by the prepared atmospheric variant.
   * @returns Stable prepared pass command; only its native dynamic address changes for a distinct in-frame value.
   * @throws Existing uniform transaction/lifetime error; input normalization and shape validation never run here.
   */
  capture(
    snapshot: NaturalLightSnapshot,
    frame?: AtmosphereViewFrame,
    wetness = 0,
    rainShadowScale = 0
  ): PreparedGroupCommand {
    const view = this.atmosphere ? frame!.view : undefined;
    let slot: UniformPageSlot;
    if (
      this._snapshot === snapshot &&
      this._capturedPre === this._preExposure &&
      this._view === view &&
      this._values.weatherSurface[0] === wetness &&
      this._values.weatherSurface[1] === rainShadowScale
    ) {
      slot = this._history!.reuse();
    } else {
      const v = this._values;
      v.weatherSurface[0] = wetness;
      v.weatherSurface[1] = rainShadowScale;
      _vector(v.sunDirectionLux, snapshot.direction, snapshot.illuminanceLux);
      _vector(v.sunColor, snapshot.color, 0);
      _vector(
        v.moonPositionLux,
        snapshot.moonDirectional ? snapshot.moonDirection : snapshot.moonPosition,
        snapshot.moonIlluminanceLux
      );
      _vector(v.moonColor, snapshot.moonColor, snapshot.moonDirectional ? 1 : 0);
      v.normalScale[3] = this._preExposure;
      if (this.atmosphere) {
        const source = frame!.values;
        for (let index = 0; index < 4; index++) {
          v.atmosphereObserver[index] = source.observer[index]!;
          v.atmosphereMapScale[index] = source.mapScale[index]!;
          v.atmosphereRadii[index] = source.radii[index]!;
        }
        v.atmosphereMapScale[3] = snapshot.solar ? 1 : 0;
      }
      this._writer!.write();
      slot = this._history!.acquire(this._writer!.bytes);
      this._snapshot = snapshot;
      this._capturedPre = this._preExposure;
      this._view = view;
    }
    // One Scene captures once per record/frame; the original same-frame A/B/A
    // comparison uses two additional values on the retained sixteen-slot page.
    this._offsets[0] = slot.offset;
    return this.command;
  }
  /** Retire the binding reader before uniform/history storage and its borrowed T parent.
   * @returns No value; the caller retains ownership of T and the Backend device.
   */
  destroy(): void {
    if (this._closed) {
      return;
    }
    this._closed = true;
    if (this._group !== undefined) {
      this._backend.bindGroups.release(this._group);
    }
    this._history?.destroy();
    if (this._pages !== undefined) {
      if (this._placeholder !== undefined) {
        this._pages.release(this._placeholder);
      }
      this._backend.releaseUniformPageSet(this._pages);
    }
    this._group = undefined;
    this._pages = undefined;
    this._history = undefined;
    this._snapshot = undefined;
    this._view = undefined;
  }
  /**
   * @private Prepare the original80/128-byte ABI and complete material group once; actual awaits can cross pending-record cancellation.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const atmosphere = this.atmosphere;
    const members = [
      { name: 'sunDirectionLux', type: 'vec4<f32>' },
      { name: 'sunColor', type: 'vec4<f32>' },
      { name: 'moonPositionLux', type: 'vec4<f32>' },
      { name: 'moonColor', type: 'vec4<f32>' },
      { name: 'normalScale', type: 'vec4<f32>' },
    ];
    if (atmosphere) {
      members.push(
        { name: 'atmosphereObserver', type: 'vec4<f32>' },
        { name: 'atmosphereMapScale', type: 'vec4<f32>' },
        { name: 'atmosphereRadii', type: 'vec4<f32>' }
      );
    }
    if (this._options.weatherSurface) {
      for (const name of ['weatherSurface', 'weatherReserved0', 'weatherReserved1', 'weatherReserved2']) {
        members.push({ name, type: 'vec4<f32>' });
      }
    }
    const packer = new UniformPacker({ members });
    const size = this._options.weatherSurface ? 192 : atmosphere ? 128 : 80;
    const entries: GPUBindGroupLayoutEntry[] = [
      {
        binding: 0,
        visibility: 3,
        buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: size },
      },
    ];
    if (atmosphere) {
      entries.push({
        binding: 1,
        visibility: 2,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      });
    }
    const clouds = this._options.cloudShadow;
    if (clouds !== undefined) {
      entries.push(
        { binding: 2, visibility: 2, buffer: { type: 'uniform', minBindingSize: 16 } },
        { binding: 3, visibility: 2, buffer: { type: 'uniform', minBindingSize: 144 } },
        { binding: 4, visibility: 2, buffer: { type: 'uniform', minBindingSize: 640 } },
        { binding: 5, visibility: 2, texture: { sampleType: 'unfilterable-float', viewDimension: '3d' } },
        {
          binding: 6,
          visibility: 2,
          buffer: { type: 'uniform', minBindingSize: CLOUD_GLOBAL_MAP_UNIFORM_BYTES },
        },
        { binding: 7, visibility: 2, texture: { sampleType: 'float', viewDimension: '2d' } },
        { binding: 8, visibility: 2, sampler: { type: 'filtering' } },
        {
          binding: 9,
          visibility: 2,
          buffer: { type: 'uniform', minBindingSize: CLOUD_CYCLONE_UNIFORM_BYTES },
        },
        { binding: 10, visibility: 2, texture: { sampleType: 'float', viewDimension: '3d' } }
      );
    }
    this.layout = await backend.bindGroupLayouts.getOrCreate({ entries });
    this._check();
    this._pages = backend.createUniformPageSet({
      blockSize: size,
      pageSlots: 16,
      label: 'Shared Globe physical lighting',
    });
    this._placeholder = this._pages.allocate();
    this._history = new UniformValueHistory(this._pages);
    this._writer = packer.createPreparedWriter(this._values);
    const bindings = [
      {
        binding: 0,
        resource: backend.resources.get(this._placeholder.buffer),
        staticOffset: 0,
        staticSize: size,
      },
    ];
    if (atmosphere) {
      bindings.push({
        binding: 1,
        resource: backend.resources.get(this._options.transmittance!),
      } as (typeof bindings)[number]);
    }
    if (clouds !== undefined) {
      for (const [binding, resource] of [
        [2, clouds.surfaceParameters],
        [3, clouds.coordinates],
        [4, clouds.shadow],
        [5, clouds.view],
        [6, clouds.globalMapParameters],
        [7, clouds.globalMapView],
        [8, clouds.globalMapSampler],
        [9, clouds.cycloneParameters],
        [10, clouds.cycloneVolumeView],
      ] as const) {
        bindings.push({ binding, resource: backend.resources.get(resource) } as (typeof bindings)[number]);
      }
    }
    this._group = await backend.bindGroups.getOrCreate({ layout: this.layout, bindings });
    this._check();
    this.command = { index: 1, record: this._group, dynamicOffsets: this._offsets };
  }
  /**
   * @private Only asynchronous preparation has cancellation/owner-generation uncertainty; stable capture consumes owned prepared resources.
   */
  private _check(): void {
    if (this._closed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Globe lighting owner is retired.');
    }
    if (this._options.signal?.aborted) {
      throw new DOMException('Globe lighting preparation superseded.', 'AbortError');
    }
  }
}

/**
 * @private Copy an admitted physical triple into an existing vec4,without temporary arrays or repeated validation.
 */
function _vector(target: number[], source: readonly number[], w: number): void {
  target[0] = source[0]!;
  target[1] = source[1]!;
  target[2] = source[2]!;
  target[3] = w;
}
