import type { WeatherVolumeLoader } from './WeatherVolumeLoader.js';
import { weatherPresets } from '../../../shared/weather/WeatherPresets.js';
import { weatherVolumeStyles } from '../../../shared/weather/WeatherVolume.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { NaturalLightSnapshot } from '../environment/lighting/NaturalLightingState.js';
import type { WeatherSystem } from './WeatherSystem.js';
import type { WeatherQualityMode } from '../../../shared/weather/WeatherTypes.js';
import { packWeatherZones } from '../../../shared/weather/WeatherZoneMath.js';
import { weatherPipelineConfig } from '../../../shared/weather/WeatherPipelineConfig.js';
import {
  WeatherCacheSchedule,
  WeatherLightingCachePass,
  weatherLightingShader,
} from './WeatherLightingCachePass.js';
import { WeatherDensityContextPass, weatherDensityShader } from './WeatherDensityContextPass.js';
import { releaseWeatherBindings, type WeatherBindings } from './WeatherComputePass.js';

export interface WeatherAtmosphereSampling {
  readonly transmittance: GPUTextureView;
  readonly multipleScattering: GPUTextureView;
  readonly skyIrradiance: GPUTextureView;
}
export interface WeatherCloudTextureSet {
  readonly views: readonly GPUTextureView[];
  readonly samplers: readonly GPUSampler[];
  readonly cycloneVolumeView: GPUTextureView;
  readonly hasCycloneVolume: boolean;
  readonly globalMapView: GPUTextureView;
  readonly globalMapWidth: number;
}
export interface WeatherFrameCoordinates {
  readonly mappedObserver: Float64Array;
  readonly packed: Float32Array;
  mapDirection(direction: readonly number[], output: Float64Array): Float64Array;
}
export interface WeatherGlobalMapConfiguration {
  readonly enabled: boolean;
  readonly longitudeOffsetDegrees: number;
  readonly threshold: number;
  readonly contrast: number;
  readonly channel: 'r' | 'g' | 'b' | 'alpha' | 'luminance';
  readonly polarFadeStartDegrees: number;
  readonly polarFadeStrength: number;
}
type TextureResource = GPUTextureView | GPUSampler;
interface ImageSlot {
  binding: number;
  value: TextureResource;
  entry: GPUBindGroupLayoutEntry;
}
const cosThreshold = Math.cos((weatherPipelineConfig('realtime').lightingDirtySunAngleDeg * Math.PI) / 180);

/** Material-space fields shared by compatible atmosphere generations. Only the adopted Scene pass advances them. */
export class WeatherGpuResources {
  readonly pipeline;
  readonly schedule: WeatherCacheSchedule;
  state!: WeatherBindings;
  private _density!: WeatherDensityContextPass;
  private _lighting: WeatherLightingCachePass | undefined;
  private _context!: GPUTextureView;
  private _sun: GPUTextureView | undefined;
  private _sky: GPUTextureView | undefined;
  private _sampler: GPUSampler | undefined;
  private readonly _textures: GPUTexture[] = [];
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _styles = new Float32Array(48);
  private _volumeRevision = -1;
  private readonly _values = new Float32Array(64);
  private readonly _zones = new Float32Array(128);
  private readonly _anchor = new Float64Array([NaN, NaN, NaN]);
  private readonly _mappedSun = new Float64Array(4);
  private readonly _lastSun = new Float64Array([NaN, NaN, NaN]);
  private _lastDensity = -Infinity;
  private _field = -1;
  private _viewField = -1;
  private _driftX = 0;
  private _driftY = 0;
  private _driftTime = 0;
  private _slice = -1;
  private _lightRevision = -1;
  private _map: WeatherGlobalMapConfiguration | undefined;
  private readonly _groups: WeatherBindings[] = [];
  private _references = 1;
  densityDispatches = 0;
  lightingDispatches = 0;
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _clouds: WeatherCloudTextureSet,
    readonly system: WeatherSystem,
    readonly quality: WeatherQualityMode,
    readonly volumes: WeatherVolumeLoader
  ) {
    this.pipeline = weatherPipelineConfig(quality);
    const dims = this.pipeline.densityContextDims;
    this.schedule = new WeatherCacheSchedule(
      dims[2],
      this.pipeline.lightingCacheSliceFrames === 0 ? 0 : dims[2] / this.pipeline.lightingCacheSliceFrames
    );
  }
  get anchorState(): Float32Array {
    return this._values;
  }
  get stateBuffer(): GPUBuffer {
    return this._buffers[0]!;
  }
  localWeights!: GPUBuffer;
  async prepare(weights: ArrayBuffer, localWeights: ArrayBuffer, signal?: AbortSignal): Promise<void> {
    const b = this._backend;
    const values = this._values;
    values[31] = 19200;
    // Reserve more near-field texels for sunlit flanks and the underside visible from the camera.
    // Both coordinate maps still reach 625 km along each horizontal axis.
    values[43] = this.quality === 'realtime' ? 4800 : 12500;
    values[47] = this.pipeline.maxOccupiedSteps;
    values[48] = this.pipeline.earlyStopT;
    values[49] = this.pipeline.microShadowStepMetres;
    const stateEntries: GPUBindGroupLayoutEntry[] = [];
    const bindings = [];
    for (const [binding, size, label] of [
      [0, 256, 'WeatherStateUniform'],
      [1, 512, 'WeatherZoneTable'],
      [3, 17312, 'NeuralSolarWeights'],
      [2, 192, 'Weather style slots'],
    ] as const) {
      const storage = binding === 3;
      const buffer = b.createBufferResource({
        label,
        size,
        usage: (storage ? GPUBufferUsage.STORAGE : GPUBufferUsage.UNIFORM) | GPUBufferUsage.COPY_DST,
      });
      this._buffers.push(buffer);
      stateEntries.push({
        binding,
        visibility: 6,
        buffer: { type: storage ? 'read-only-storage' : 'uniform', minBindingSize: size },
      });
      bindings.push({ binding, resource: b.resources.get(buffer) });
      if (binding === 3) {
        b.device.queue.writeBuffer(buffer, 0, weights);
      }
    }
    this.localWeights = b.createBufferResource({
      label: 'NeuralLocalLightWeights',
      size: 2000,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.push(this.localWeights);
    b.device.queue.writeBuffer(this.localWeights, 0, localWeights);
    const layout = await b.bindGroupLayouts.getOrCreate({ entries: stateEntries });
    this.state = { layout, group: await b.bindGroups.getOrCreate({ layout, bindings }) };
    this._groups.push(this.state);
    signal?.throwIfAborted();
    this._sampler = b.createSamplerResource({
      label: 'Weather trilinear context',
      minFilter: 'linear',
      magFilter: 'linear',
    });
    this._context = this._texture('WeatherDensityContext');
    const emptyLayout = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const empty = await b.createBindGroup({ layout: emptyLayout.layout, entries: [] });
    const density = await this.bindImages(4, [], [this._context]);
    this._density = new WeatherDensityContextPass(b, 'WeatherDensityContextPass', this.state, density, empty);
    await this._density.prepare(weatherDensityShader, 'buildWeatherDensity', signal);
    if (this.quality === 'realtime') {
      this._sun = this._texture('Weather solar orders');
      this._sky = this._texture('Weather sky visibility');
      const images = await this.bindImages(
        4,
        [{ binding: 4, value: this._context, dim: '3d' }],
        [this._sun, this._sky]
      );
      this._lighting = new WeatherLightingCachePass(b, 'WeatherLightingCachePass', this.state, images, empty);
      await this._lighting.prepare(weatherLightingShader, 'buildWeatherLighting', signal);
    }
  }
  private _texture(label: string): GPUTextureView {
    const dims = this.pipeline.densityContextDims;
    const b = this._backend;
    const texture = b.createTextureResource({
      label,
      dimension: '3d',
      size: [dims[0], dims[1], dims[2]],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING,
    });
    this._textures.push(texture);
    return b.createTextureView(texture, { dimension: '3d' });
  }
  get densityView(): GPUTextureView {
    return this._context;
  }
  get linearSampler(): GPUSampler {
    return this._sampler!;
  }
  viewImages(
    source: GPUTextureView,
    coverage: GPUTextureView,
    depth: GPUTextureView,
    air: WeatherAtmosphereSampling,
    distant?: GPUTextureView
  ): Promise<WeatherBindings> {
    const slots: WeatherSampledSlot[] = [
      { binding: 4, value: this._context, dim: '3d' },
      { binding: 10, value: this._clouds.views[4]!, dim: '3d' },
      { binding: 16, value: air.multipleScattering, dim: '2d', type: 'unfilterable-float' },
      { binding: 14, value: air.transmittance, dim: '2d', type: 'unfilterable-float' },
      { binding: 15, value: air.skyIrradiance, dim: '2d' },
      { binding: 11, value: source, dim: '2d', type: 'unfilterable-float' },
      { binding: 12, value: coverage, dim: '2d', type: 'unfilterable-float' },
      { binding: 13, value: depth, dim: '2d', type: 'depth' },
    ];
    if (this._sun !== undefined) {
      slots.push({ binding: 18, value: this._sun, dim: '3d' }, { binding: 6, value: this._sky!, dim: '3d' });
    }
    if (distant) {
      slots.push({ binding: 19, value: distant, dim: '2d-array' });
    }
    return this.bindImages(2, slots, []);
  }
  async bindImages(
    visibility: number,
    extra: readonly WeatherSampledSlot[],
    outputs: readonly GPUTextureView[]
  ): Promise<WeatherBindings> {
    const c = this._clouds;
    const b = this._backend;
    const images: ImageSlot[] = [];
    for (const [binding, value] of [
      [0, c.samplers[0]!],
      [1, this._sampler!],
    ] as const) {
      images.push({ binding, value, entry: { binding, visibility, sampler: { type: 'filtering' } } });
    }
    const base: WeatherSampledSlot[] = [
      { binding: 2, value: this.volumes.slots[0]!.view, dim: '3d' },
      { binding: 3, value: this.volumes.slots[1]!.view, dim: '3d' },
      { binding: 5, value: this.volumes.noiseView, dim: '3d' },
      { binding: 17, value: c.cycloneVolumeView, dim: '3d' },
      { binding: 7, value: c.globalMapView, dim: '2d' },
    ];
    for (const { binding, value, dim, type } of [...base, ...extra]) {
      images.push({
        binding,
        value,
        entry: { binding, visibility, texture: { sampleType: type ?? 'float', viewDimension: dim } },
      });
    }
    for (let i = 0; i < outputs.length; i++) {
      const binding = 20 + i;
      images.push({
        binding,
        value: outputs[i]!,
        entry: {
          binding,
          visibility,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '3d' },
        },
      });
    }
    const layout = await b.bindGroupLayouts.getOrCreate({ entries: images.map((slot) => slot.entry) });
    return {
      layout,
      group: await b.bindGroups.getOrCreate({
        layout,
        bindings: images.map((s) => ({ binding: s.binding, resource: b.resources.get(s.value) })),
      }),
    };
  }
  /** Snap density only after a voxel displacement. Exact camera high/low coordinates continue to move inside a cell. */
  capture(
    c: WeatherFrameCoordinates,
    light: NaturalLightSnapshot,
    map: WeatherGlobalMapConfiguration | undefined,
    cyclones: Float32Array
  ): boolean {
    const v = this._values;
    const m = this.system.material;
    const obs = c.mappedObserver;
    const cell = (2 * v[43]!) / this.pipeline.densityContextDims[0];
    const anchorThreshold = Math.max(cell * 4, 750);
    const canRefresh =
      this.quality === 'reference' ||
      this._backend.frameSubmissionSerial - this._lastDensity >= 8 ||
      this._volumeRevision !== this.volumes.revision;
    const anchored =
      canRefresh &&
      (Number.isNaN(this._anchor[0]!) ||
        Math.hypot(obs[0]! - this._anchor[0]!, obs[1]! - this._anchor[1]!, obs[2]! - this._anchor[2]!) >=
          anchorThreshold);
    if (anchored) {
      this._anchor.set(obs);
      const packed = c.packed;
      const lon = Math.atan2(obs[1]!, obs[0]!);
      const lat = Math.atan2(obs[2]!, Math.hypot(obs[0]!, obs[1]!));
      const sin = Math.sin(lon);
      const cos = Math.cos(lon);
      v[16] = -sin;
      v[17] = cos;
      v[18] = 0;
      v[20] = -cos * Math.sin(lat);
      v[21] = -sin * Math.sin(lat);
      v[22] = Math.cos(lat);
      const R = packed[3]! + packed[35]!;
      v[27] = R;
      for (let i = 0; i < 3; i++) {
        const scale = packed[i]! + packed[32 + i]!;
        const normal = obs[i]! / Math.hypot(obs[0]!, obs[1]!, obs[2]!);
        v[24 + i] = normal;
        v[36 + i] = scale;
        const fixed = (normal * R) / scale;
        v[28 + i] = Math.fround(fixed);
        v[32 + i] = fixed - v[28 + i]!;
      }
      v[19] = ((lon * R) / v[31]!) % 1;
      v[23] = ((lat * R) / v[31]!) % 1;
    }
    const seconds = this.system.elapsedSeconds;
    const dx = this.system.eastDisplacementMetres;
    const dy = this.system.northDisplacementMetres;
    const advected = v[12] !== Math.fround(dx) || v[13] !== Math.fround(dy);
    let density =
      canRefresh &&
      (this._volumeRevision !== this.volumes.revision ||
        anchored ||
        this._field !== this.system.fieldRevision ||
        map !== this._map ||
        Math.hypot(dx - this._driftX, dy - this._driftY) >= cell);
    if (canRefresh && !density && this.system.drifting) {
      for (const zone of this.system.zones) {
        const velocity = zone.options.driftVelocityEnu;
        if (velocity && Math.abs(seconds - this._driftTime) * Math.hypot(velocity[0], velocity[1]) >= cell) {
          density = true;
          break;
        }
      }
    }
    const slots = this.volumes.slots;
    const styles = this._styles;
    const volumeChanged = this._volumeRevision !== this.volumes.revision;
    const viewChanged = density || this._viewField !== this.system.fieldRevision;
    if (volumeChanged) {
      for (let i = 0; i < 2; i++) {
        const meta = slots[i]!.meta;
        if (meta === undefined) {
          styles[i * 12 + 3] = -1;
          continue;
        }
        const k = i * 12;
        const preset = weatherPresets[weatherVolumeStyles[meta.style]!];
        styles.set(
          [
            meta.floor,
            meta.ceiling,
            meta.extent,
            meta.style,
            meta.offsetX,
            meta.offsetY,
            meta.sdfMax,
            preset.cloudCoverage,
            preset.extinction,
            preset.wetness,
            preset.precipitationRateMmHr,
            preset.albedo,
          ],
          k
        );
      }
      this._volumeRevision = this.volumes.revision;
    }
    if (viewChanged) {
      this._viewField = this.system.fieldRevision;
      const sourceSlot = slots[1]!.meta?.style === this.system.fromStyle ? 1 : 0;
      const targetSlot = slots[1]!.meta?.style === this.system.toStyle ? 1 : 0;
      const weight = this.system.atlasWeight;
      styles[24] = sourceSlot + (targetSlot - sourceSlot) * weight;
      styles[25] = m.rainCurtainScale;
      styles[26] = m.wetMistScale;
      styles[27] = m.altitudeShear;
      styles[28] = this._clouds.hasCycloneVolume ? 1 : 0;
      const angle = (m.windDirectionDegrees * Math.PI) / 180;
      styles[29] = Math.sin(angle);
      styles[30] = Math.cos(angle);
      for (let k = 0; k < 16; k++) {
        styles[32 + k] = cyclones[8 + k]!;
      }
      styles[31] = this.quality === 'reference' ? 1 : 0;
      this._backend.device.queue.writeBuffer(this._buffers[3]!, 0, styles);

      v[0] = m.cloudBaseAltitudeMetres;
      v[1] = m.cloudTopAltitudeMetres;
      v[2] = styles[targetSlot * 12 + 2] || 19200;
      v[51] = m.cloudCoverage;
      v[3] = m.styleIndex;
      v[7] = m.extinction;
      v[8] = m.aerosol;
      v[9] = m.albedo;
      v[10] = m.cloudDensityScale;
      v[11] = m.wetness;
      v[14] = this.system.zones.length;
      v[15] = m.precipitationRateMmHr;
    }
    if (density) {
      // Grid coordinates are published with the density sweep. The optical mix advances on every simulation frame.
      this._lastDensity = this._backend.frameSubmissionSerial;
      this._field = this.system.fieldRevision;
      this._map = map;
      this._driftTime = seconds;
      this._driftX = dx;
      this._driftY = dy;
      v[40] = Math.max(0, m.cloudBaseAltitudeMetres - 430);
      v[41] =
        m.cloudTopAltitudeMetres +
        (m.cloudTopAltitudeMetres - m.cloudBaseAltitudeMetres) *
          (0.08 + 0.335 * (m.styleIndex < 3 ? 1 : 0.22)) +
        310;
      for (const z of this.system.zones) {
        v[40] = Math.max(0, Math.min(v[40]!, z.material.cloudBaseAltitudeMetres - 430));
        v[41] = Math.max(
          v[41]!,
          z.material.cloudTopAltitudeMetres +
            (z.material.cloudTopAltitudeMetres - z.material.cloudBaseAltitudeMetres) * 0.415 +
            310
        );
      }
      v[50] = map?.enabled && this._clouds.globalMapWidth > 0 ? 1 : 0;
      if (map) {
        v[52] = map.longitudeOffsetDegrees / 360;
        v[53] = map.threshold;
        v[54] = map.contrast;
        v[55] =
          map.channel === 'luminance'
            ? 4
            : map.channel === 'alpha'
              ? 3
              : map.channel === 'g'
                ? 1
                : map.channel === 'b'
                  ? 2
                  : 0;
        v[56] = (map.polarFadeStartDegrees * Math.PI) / 180;
        v[57] = map.polarFadeStrength;
      }
      if (this.system.zones.length > 0) {
        packWeatherZones(this.system.zones, seconds, this._zones);
        this._backend.device.queue.writeBuffer(this._buffers[1]!, 0, this._zones);
      }
    }
    const s = c.mapDirection(light.direction, this._mappedSun);
    const previous = this._lastSun;
    const sunChange =
      anchored ||
      !Number.isFinite(previous[0]!) ||
      s[0]! * previous[0]! + s[1]! * previous[1]! + s[2]! * previous[2]! < cosThreshold;
    if (density || sunChange) {
      this.schedule.invalidate(density);
    }
    if (sunChange) {
      previous[0] = s[0]!;
      previous[1] = s[1]!;
      previous[2] = s[2]!;
      for (let i = 0; i < 3; i++) {
        const k = 16 + 4 * i;
        v[4 + i] = s[0]! * v[k]! + s[1]! * v[k + 1]! + s[2]! * v[k + 2]!;
      }
    }
    if (
      advected ||
      viewChanged ||
      sunChange ||
      this._lightRevision !== light.revision ||
      this._slice !== this.schedule.firstSlice
    ) {
      this._lightRevision = light.revision;
      v[12] = dx;
      v[13] = dy;
      const moon = c.mapDirection(light.moonDirection, this._mappedSun);
      for (let i = 0; i < 3; i++) {
        const k = 16 + 4 * i;
        v[60 + i] = moon[0]! * v[k]! + moon[1]! * v[k + 1]! + moon[2]! * v[k + 2]!;
      }
      this._slice = this.schedule.firstSlice;
      v[42] = this._slice;
      for (let i = 0; i < 3; i++) {
        v[44 + i] = light.color[i]! * light.illuminanceLux;
      }
      this._backend.device.queue.writeBuffer(this._buffers[0]!, 0, v);
    }
    return density;
  }
  encode(encoder: GPUCommandEncoder, shadow = false): void {
    const s = this.schedule;
    const density = s.densityDirty;
    const lighting = s.slicesRemaining > 0 && !density && !shadow;
    const count = s.nextSlices(this.system.transitionProgress < 1);
    if (density) {
      this._density.dispatchColumns(encoder, this.pipeline.densityContextDims);
      this.densityDispatches++;
    }
    if (lighting) {
      this._lighting!.dispatchSlices(encoder, this.pipeline.densityContextDims, count);
      this.lightingDispatches++;
    }
    s.encoded(density, lighting, count);
  }
  retain(): WeatherGpuResources {
    this._references++;
    return this;
  }
  release(): void {
    if (--this._references > 0) {
      return;
    }
    this._lighting?.destroy();
    this._density?.destroy();
    releaseWeatherBindings(
      this._backend,
      this._groups.map((g) => g.group)
    );
    if (!this._backend.destroyed) {
      for (const t of this._textures) {
        this._backend.releaseTextureResource(t);
      }
      for (const b of this._buffers) {
        this._backend.releaseBufferResource(b);
      }
      if (this._sampler) {
        this._backend.releaseSamplerResource(this._sampler);
      }
    }
  }
}
interface WeatherSampledSlot {
  readonly binding: number;
  readonly value: GPUTextureView;
  readonly dim: GPUTextureViewDimension;
  readonly type?: GPUTextureSampleType;
}
