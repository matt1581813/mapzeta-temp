import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import type {
  AtmosphereMedium,
  AtmosphereMediumLease,
} from '../../environment/atmosphere/AtmosphereMedium.js';
import {
  createAtmosphereUniformValues,
  vectorMembers,
} from '../../environment/atmosphere/AtmosphereUniformValues.js';
import type { NaturalLightSnapshot } from '../../environment/lighting/NaturalLightingState.js';
import type { CloudFrameCoordinates } from './CloudFrameCoordinates.js';
import { atmosphereMediumCode } from '../../environment/atmosphere/AtmosphereShaderSource.js';
import airCode from './shaders/cloudAtmosphere.wgsl';
import skyCode from './shaders/cloudSkyIrradiance.wgsl';
import samplingCode from './shaders/cloudSkySampling.wgsl';

/** Actual shared numerical code for same-Backend physical consumers. */
export const cloudAtmosphereCode = atmosphereMediumCode + '\n' + airCode;
/** Only bind this full consumer code after current exposes accepted sky pixels. */
export const cloudAtmosphereSamplingCode = cloudAtmosphereCode + '\n' + samplingCode;
/** Borrowed resource identities; owning feature must outlive all consumers. */
export interface CloudAtmosphereSampling {
  readonly generation: number;
  readonly uniform: GPUBuffer;
  readonly transmittance: GPUTextureView;
  readonly multipleScattering: GPUTextureView;
  readonly skyIrradiance: GPUTextureView;
}

/** Physical input producer; no Scene,Camera,encoder,submission or frame driver.
 * One accepted atmosphere lease and one 32x16 RGBA16 irradiance texture. Only
 * original accepted frame submissions advance its one-row preparation cursor.
 */
export class CloudAtmosphereInputs {
  readonly statistics = { rowsEncoded: 0, rowsAccepted: 0, uniformWrites: 0 };
  private _module: ShaderModuleHandle | undefined;
  private _pipeline: PipelineHandle<GPUComputePipeline> | undefined;
  private readonly _groups: BindGroupRecord[] = [];
  private _empty: GPUBindGroup | undefined;
  private _texture: GPUTexture | undefined;
  private _view: GPUTextureView | undefined;
  private _uniform: GPUBuffer | undefined;
  private _sampling: CloudAtmosphereSampling | undefined;
  private _lease: AtmosphereMediumLease | undefined;
  private readonly _data = new Float32Array(128);
  private readonly _direction = new Float64Array(4);
  private _row = 0;
  private _uploadedRow = -1;
  private _start: number | undefined;
  private _encoded = false;
  private _planned = false;
  private _destroyed = false;
  private readonly _generation: number;
  private _light: NaturalLightSnapshot | undefined;
  private _coordinates: CloudFrameCoordinates | undefined;
  private _positionRevision = -1;
  private constructor(
    readonly backend: WebGPUBackend,
    private readonly _medium: AtmosphereMedium,
    lease: AtmosphereMediumLease
  ) {
    this._generation = backend.deviceGeneration;
    this._lease = lease;
    const values = createAtmosphereUniformValues(lease.resolved);
    // Air in front of a cloud scatters with the same medium as the adjacent unobstructed ray.
    values.displayOptions[3] = (lease.resolved.weatherAirScale ?? 1) - 1;
    let offset = 0;
    for (const name of vectorMembers) {
      this._data.set(values[name], offset);
      offset += 4;
    }
    this._data.set(values.inverseProjection, 96);
    this._data.set(values.inverseViewRotation, 112);
  }
  /** Acquire only complete accepted T/MS and prepare bounded native work.
   * @param backend Existing sole Scene GPU owner.
   * @param medium Actual same-owner completed atmosphere producer.
   * @param signal Pending-record cancellation, checked at real native awaits.
   * @returns Unpublished sky producer; current remains undefined until 16 accepted rows.
   * @throws Actual ownership,cancellation,native or missing accepted-medium error.
   */
  static async prepare(
    backend: WebGPUBackend,
    medium: AtmosphereMedium,
    signal?: AbortSignal
  ): Promise<CloudAtmosphereInputs> {
    if (backend !== medium.backend) {
      throw new Error('Cloud atmosphere requires the same Backend.');
    }
    const lease = medium.retainCurrent();
    if (lease === undefined) {
      throw new Error('Cloud atmosphere requires complete accepted T/MS.');
    }
    const owner = new CloudAtmosphereInputs(backend, medium, lease);
    try {
      await owner._prepare(signal);
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Complete accepted physical inputs, never a partially baked LUT. */
  get current(): CloudAtmosphereSampling | undefined {
    return this._row === 16 ? this._sampling : undefined;
  }
  /** Actual retained source generation; remains valid after producer retirement. */
  get lease(): AtmosphereMediumLease {
    return this._lease!;
  }
  /** Number of committed rows, for preparation scheduling. */
  get acceptedRows(): number {
    return this._row;
  }
  /** Borrow accepted sky parent only after publication, for explicit readback/work. */
  get skyTexture(): GPUTexture | undefined {
    return this._row === 16 ? this._texture : undefined;
  }
  /** Capture real light/position changes without exposure, allocation or LUT rebake.
   * @param coordinates Prepared globally fixed P-space workspace.
   * @param light Admitted immutable toward-source lux/tint state including moon.
   * @returns Whether numerical bytes changed.
   */
  capture(coordinates: CloudFrameCoordinates, light: NaturalLightSnapshot): boolean {
    // Independent Scene consumers can have equal local revision counters at
    // different observers. This input still has one Camera/light address per
    // Scene transaction;the identity key does not provide in-frame versions.
    if (
      this._light === light &&
      this._coordinates === coordinates &&
      this._positionRevision === coordinates.positionRevision
    ) {
      return false;
    }
    const data = this._data;
    const mapped = coordinates.mappedObserver;
    data[28] = mapped[0]! / 1000;
    data[29] = mapped[1]! / 1000;
    data[30] = mapped[2]! / 1000;
    data[31] = coordinates.packed[7]! / 1000;
    coordinates.mapDirection(light.direction, this._direction);
    for (let i = 0; i < 3; i++) {
      data[48 + i] = this._direction[i]!;
      data[52 + i] = light.color[i]!;
    }
    data[51] = light.illuminanceLux;
    data[55] = light.solar ? 1 : 0;
    // NaturalLightingState's disabled moon intentionally carries a zero vector.
    // Its zero-lux branch has no direction to normalize or physical contribution.
    if (light.moonIlluminanceLux > 0) {
      coordinates.mapDirection(light.moonDirection, this._direction);
    } else {
      this._direction[0] = 0;
      this._direction[1] = 0;
      this._direction[2] = 1;
    }
    for (let i = 0; i < 3; i++) {
      data[56 + i] = this._direction[i]!;
      data[60 + i] = light.moonColor[i]!;
    }
    data[59] = light.moonIlluminanceLux;
    data[63] = 1;
    this._write();
    this._light = light;
    this._coordinates = coordinates;
    this._positionRevision = coordinates.positionRevision;
    return true;
  }
  /** Plan exactly one bounded row inside the Backend's current transaction. */
  beginFrame(admit: () => boolean): void {
    this._active();
    if (this._start !== undefined || !this.backend.frameActive) {
      throw new Error('Cloud atmosphere requires one original active frame.');
    }
    this._start = this.backend.frameSubmissionSerial;
    this._encoded = false;
    this._planned = this._row < 16 && admit();
  }
  /** Encode one pending row; stable complete generations open no empty pass.
   * @param encoder Existing Scene encoder, never finished or submitted here.
   */
  encode(encoder: GPUCommandEncoder): void {
    if (this._start === undefined || this._encoded) {
      throw new Error('Cloud atmosphere frame missing or already encoded.');
    }
    this._encoded = true;
    if (!this._planned) {
      return;
    }
    if (this._uploadedRow !== this._row) {
      this._data[68] = this._row;
      this._write();
      this._uploadedRow = this._row;
    }
    const pass = encoder.beginComputePass({ label: 'Cloud sky irradiance one row' });
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, this._groups[0]!.bindGroup!);
      pass.setBindGroup(2, this._groups[1]!.bindGroup!);
      pass.setBindGroup(3, this._empty!);
      pass.dispatchWorkgroups(4);
    } finally {
      pass.end();
    }
    this.statistics.rowsEncoded++;
  }
  /** Settle original acceptance only; failed/unencoded submissions never publish. */
  endFrame(): void {
    if (this._start === undefined) {
      return;
    }
    if (this._encoded && this._planned && this.backend.frameSubmissionSerial !== this._start) {
      this._row++;
      this.statistics.rowsAccepted++;
    }
    this._start = undefined;
    this._encoded = false;
    this._planned = false;
  }
  /** Retire all native readers before releasing their parents and explicit lease. */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const group of this._groups) {
      this.backend.bindGroups.release(group);
      if (this.backend.bindGroups.getReferenceCount(group.key) === 0) {
        this.backend.bindGroups.invalidate(group.key);
      }
    }
    this._groups.length = 0;
    if (this._pipeline) {
      this.backend.pipelineCompiler.release(this._pipeline);
    }
    if (this._module) {
      this.backend.shaderCompiler.release(this._module);
    }
    if (!this.backend.destroyed) {
      if (this._uniform) {
        this.backend.releaseBufferResource(this._uniform);
      }
      if (this._texture) {
        this.backend.releaseTextureResource(this._texture);
      }
    }
    if (this._lease) {
      this._medium.releaseLease(this._lease);
    }
    this._lease = undefined;
    this._sampling = undefined;
    this._texture = undefined;
    this._view = undefined;
    this._uniform = undefined;
    this._pipeline = undefined;
    this._module = undefined;
  }
  private _write(): void {
    this.backend.device.queue.writeBuffer(this._uniform!, 0, this._data);
    this.statistics.uniformWrites++;
  }
  private async _prepare(signal?: AbortSignal): Promise<void> {
    this._active(signal);
    const b = this.backend;
    const source = await createShaderSource({
      id: 'mapzeta/cloud/skyIrradiance',
      stage: 'compute',
      code: cloudAtmosphereCode + '\n' + skyCode,
      entryPoints: ['cloudSkyIrradianceMain'],
    });
    this._active(signal);
    this._module = await b.shaderCompiler.acquireModule({ source });
    this._active(signal);
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    this._active(signal);
    const uniform = await b.bindGroupLayouts.getOrCreate({
      entries: [{ binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: 512 } }],
    });
    this._active(signal);
    const images = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
        { binding: 1, visibility: 4, texture: { sampleType: 'unfilterable-float', viewDimension: '2d' } },
        {
          binding: 2,
          visibility: 4,
          storageTexture: { access: 'write-only', format: 'rgba16float', viewDimension: '2d' },
        },
      ],
    });
    this._active(signal);
    const layout = await b.pipelineLayouts.getOrCreate([empty, uniform, images, empty]);
    this._active(signal);
    this._empty = await b.createBindGroup({ layout: empty.layout, entries: [] });
    this._active(signal);
    this._pipeline = await b.pipelineCompiler.acquireCompute({
      layout,
      compute: { module: this._module, entryPoint: 'cloudSkyIrradianceMain' },
    });
    this._active(signal);
    this._uniform = b.createBufferResource({
      label: 'Cloud atmosphere physical uniforms',
      size: 512,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._write();
    this._texture = b.createTextureResource({
      label: 'Cloud sky irradiance unit lux',
      size: [32, 16],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
    });
    this._view = b.createTextureView(this._texture);
    this._groups.push(
      await b.bindGroups.getOrCreate({
        layout: uniform,
        bindings: [{ binding: 0, resource: b.resources.get(this._uniform) }],
      })
    );
    this._active(signal);
    const lease = this._lease!;
    this._groups.push(
      await b.bindGroups.getOrCreate({
        layout: images,
        bindings: [
          { binding: 0, resource: b.resources.get(lease.transmittance.view) },
          { binding: 1, resource: b.resources.get(lease.multipleScattering.view) },
          { binding: 2, resource: b.resources.get(this._view) },
        ],
      })
    );
    this._active(signal);
    this._sampling = {
      generation: lease.generation,
      uniform: this._uniform,
      transmittance: lease.transmittance.view,
      multipleScattering: lease.multipleScattering.view,
      skyIrradiance: this._view,
    };
  }
  /** Native await/owner transitions are actual lifetime boundaries, not data checks. */
  private _active(signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw signal.reason ?? new DOMException('Cloud atmosphere cancelled', 'AbortError');
    }
    if (this._destroyed || this.backend.destroyed || this.backend.deviceGeneration !== this._generation) {
      throw new Error('Cloud atmosphere owner/device retired.');
    }
  }
}
