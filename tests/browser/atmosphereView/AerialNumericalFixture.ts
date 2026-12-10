// Constant-ray/black-MS fixture adapted from the frozen accepted Cesium hardware test (Apache-2.0).
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { UniformPageSet, UniformPageSlot } from '../../../src/render/gpu/UniformPageSet.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import type { PipelineHandle } from '../../../src/render/gpu/shaders/PipelineHandle.js';
import type { BindGroupLayoutRecord } from '../../../src/render/gpu/shaders/BindGroupLayoutCache.js';
import type { BindGroupRecord } from '../../../src/render/gpu/shaders/BindGroupCache.js';
import type { AtmosphereViewRenderer } from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { AtmosphereMediumLease } from '../../../src/render/features/environment/atmosphere/AtmosphereMedium.js';
import {
  createAtmosphereUniformValues,
  vectorMembers,
} from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';

export interface AerialSample {
  readonly heightMeters: number;
  readonly cosViewZenith: number;
  readonly distanceMeters: number;
  readonly cosLightZenith: number;
  readonly lux: number;
  readonly retainedNightSunLux?: number;
}
interface FixtureAccess {
  readonly _lease: AtmosphereMediumLease;
  readonly _pages: UniformPageSet;
  readonly _empty: GPUBindGroup;
  readonly _kernels: {
    readonly aerialPerspective: {
      readonly material: BindGroupLayoutRecord;
      readonly pipeline: PipelineHandle<GPUComputePipeline>;
    };
  };
}
interface Command {
  readonly sample: AerialSample;
  readonly slot: UniformPageSlot;
  readonly bytes: Uint8Array;
  readonly group: BindGroupRecord;
  readonly texture: GPUTexture;
  readonly scale: number;
}

/** Test-only borrower of the actual AP kernel/pages. No product black-MS option or alternate implementation is introduced. */
export class AerialNumericalFixture {
  private readonly _access: FixtureAccess;
  private readonly _textures: GPUTexture[] = [];
  private readonly _slots: UniformPageSlot[] = [];
  private readonly _groups: BindGroupRecord[] = [];
  private readonly _commands: Command[] = [];
  private _readback: GPUBuffer | undefined;
  /**
   * @private The cast exposes only the exact original fixture's preparation dependencies; no product behavior is replaced.
   */
  private constructor(
    private readonly _backend: WebGPUBackend,
    renderer: AtmosphereViewRenderer
  ) {
    this._access = renderer as unknown as FixtureAccess;
  }
  /** Prepare six independent output/parameter addresses using the production AP pipeline and retained real transmittance.
   * @param backend Existing native Scene GPU owner.
   * @param renderer Actual prepared view renderer with the original AP kernel.
   * @param samples Frozen physical samples, including the derived retained-night-sun case.
   * @returns Test fixture ready for one original frame's encoding/copy.
   * @throws Error for native preparation failure; partial acquisitions are retired.
   */
  static async create(
    backend: WebGPUBackend,
    renderer: AtmosphereViewRenderer,
    samples: readonly AerialSample[]
  ): Promise<AerialNumericalFixture> {
    const fixture = new AerialNumericalFixture(backend, renderer);
    try {
      await fixture._prepare(samples);
      return fixture;
    } catch (error) {
      fixture.destroy();
      throw error;
    }
  }
  /** Encode the actual kernel, fixed slots and native texture copies in the existing Scene command encoder.
   * @param encoder Same encoder that generated the ordinary view in this frame.
   * @returns No value; submission remains exclusively with Backend.endFrame.
   */
  encode(encoder: GPUCommandEncoder): void {
    const access = this._access;
    for (const item of this._commands) {
      access._pages.write(item.slot, item.bytes);
      access._pages.markUsed(item.slot);
    }
    const pass = encoder.beginComputePass({ label: 'Original AP single-scattering numerical fixtures' });
    pass.setBindGroup(0, access._empty);
    pass.setBindGroup(3, access._empty);
    pass.setPipeline(access._kernels.aerialPerspective.pipeline.pipeline!);
    for (const item of this._commands) {
      pass.setBindGroup(1, item.slot.bindGroup!, [item.slot.offset]);
      pass.setBindGroup(2, item.group.bindGroup!);
      pass.dispatchWorkgroups(1);
    }
    pass.end();
    const depth = access._lease.resolved.quality.aerialPerspective[2];
    for (let index = 0; index < this._commands.length; index++) {
      encoder.copyTextureToBuffer(
        { texture: this._commands[index]!.texture, origin: { x: 0, y: 0, z: depth - 1 } },
        { buffer: this._readback!, offset: index * 512, bytesPerRow: 256, rowsPerImage: 2 },
        { width: 2, height: 2, depthOrArrayLayers: 1 }
      );
    }
  }
  /** Read the four actual endpoint texels, preserving raw FP16 channels and their physical lux scaling.
   * @returns Original km parameters plus all per-sample native radiance/transmittance values.
   * @throws Error for actual mapping/readback failure; no queue-idle wait occurs.
   */
  async read() {
    await this._readback!.mapAsync(GPUMapMode.READ);
    try {
      const data = new DataView(this._readback!.getMappedRange());
      return {
        parameters: this._access._lease.resolved.km,
        samples: this._commands.map((item, index) => {
          const texels: number[][] = [];
          for (let y = 0; y < 2; y++) {
            for (let x = 0; x < 2; x++) {
              const channels: number[] = [];
              for (let channel = 0; channel < 4; channel++) {
                channels.push(_half(data.getUint16(index * 512 + y * 256 + x * 8 + channel * 2, true)));
              }
              texels.push(channels);
            }
          }
          const value = [0, 0, 0, 0];
          for (const texel of texels) {
            for (let channel = 0; channel < 4; channel++) {
              value[channel] = value[channel]! + texel[channel]! / 4;
            }
          }
          return {
            sample: item.sample,
            texels,
            storageScale: item.scale,
            radiance: value.slice(0, 3).map((channel) => channel * item.scale),
            greyTransmittance: value[3]!,
          };
        }),
      };
    } finally {
      this._readback!.unmap();
    }
  }
  /**
   * @returns No value; release test borrows/parents after the real transaction settles, leaving production slots intact.
   */
  destroy(): void {
    for (const slot of this._slots) {
      this._access._pages.release(slot);
    }
    for (const group of this._groups) {
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    if (this._readback !== undefined) {
      this._backend.releaseBufferResource(this._readback);
    }
    this._slots.length = 0;
    this._groups.length = 0;
    this._textures.length = 0;
    this._commands.length = 0;
    this._readback = undefined;
  }
  /**
   * @private Retain the frozen constant-ray fixture and exact endpoint depth; numerical expectations stay in the independent Node CPU oracle.
   * Modification: Codex,2026-10-31 — bind the production AP kernel's physical-column destination; the original numerical samples/assertions are unchanged.
   */
  private async _prepare(samples: readonly AerialSample[]): Promise<void> {
    const backend = this._backend;
    const access = this._access;
    const resolved = access._lease.resolved;
    const kernel = access._kernels.aerialPerspective;
    const black = backend.createTextureResource({
      label: 'Numerical single-scattering black MS',
      size: [2, 2],
      format: 'rgba16float',
      usage: GPUTextureUsage.TEXTURE_BINDING,
    });
    this._textures.push(black);
    const blackView = backend.createTextureView(black, { dimension: '2d' });
    const packer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    });
    this._readback = backend.createBufferResource({
      size: samples.length * 512,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
    });
    for (const sample of samples) {
      const texture = backend.createTextureResource({
        label: 'Numerical AP endpoint',
        size: [2, 2, resolved.quality.aerialPerspective[2]],
        dimension: '3d',
        format: 'rgba16float',
        usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this._textures.push(texture);
      const physical = backend.createTextureResource({
        label: 'Numerical AP physical column',
        size: [2, 4],
        format: 'rgba32float',
        usage: GPUTextureUsage.STORAGE_BINDING,
      });
      this._textures.push(physical);
      const physicalView = backend.createTextureView(physical, { dimension: '2d' });
      const output = backend.createTextureView(texture, { dimension: '3d' });
      const slot = access._pages.allocate();
      this._slots.push(slot);
      const group = await backend.bindGroups.getOrCreate({
        layout: kernel.material,
        bindings: [
          { binding: 0, resource: backend.resources.get(access._lease.transmittance.view) },
          { binding: 1, resource: backend.resources.get(blackView) },
          { binding: 2, resource: backend.resources.get(output) },
          { binding: 3, resource: backend.resources.get(physicalView) },
        ],
      });
      this._groups.push(group);
      const mu = sample.cosViewZenith;
      const s = Math.sqrt(1 - mu * mu);
      const height = sample.heightMeters / 1000;
      const lightMu = sample.cosLightZenith;
      const direction = [Math.sqrt(1 - lightMu * lightMu), 0, lightMu];
      const lunar = sample.lux === 0.25;
      const values = createAtmosphereUniformValues(
        resolved,
        {
          observer: [0, 0, resolved.km.bottomRadius + height],
          height,
          mapScale: [0.001, 0.001, 0.001],
          up: [0, 0, 1],
          tangentX: [1, 0, 0],
          tangentY: [0, 1, 0],
          viewport: [0, 0, 2, 2],
          orthographic: true,
          inverseProjection: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, 1],
          inverseViewRotation: [-mu, 0, s, 0, 0, 1, 0, 0, -s, 0, -mu, 0, 0, 0, 0, 1],
        },
        {
          solar: true,
          direction: lunar ? [0, 0, -1] : direction,
          illuminanceLux: lunar ? (sample.retainedNightSunLux ?? 0) : sample.lux,
          color: [1, 1, 1],
          moonDirection: direction,
          moonIlluminanceLux: lunar ? sample.lux : 0,
          moonColor: [1, 1, 1],
        }
      );
      values.aerialPerspective[0] = Math.max(sample.distanceMeters, 0.0001);
      values.dispatch[0] = 0;
      values.dispatch[1] = 0;
      values.dispatch[2] = resolved.quality.aerialPerspective[3];
      values.dispatch[3] = 0;
      const bytes = new Uint8Array(512);
      packer.pack(values, bytes);
      this._commands.push({ sample, slot, bytes, group, texture, scale: values.aerialPerspective[3]! });
    }
  }
}
/**
 * @private Decode native IEEE half-float readback without an atmosphere or sampling algorithm.
 */
function _half(value: number): number {
  const sign = (value & 0x8000) === 0 ? 1 : -1;
  const exponent = (value >>> 10) & 31;
  const fraction = value & 1023;
  return exponent === 0
    ? sign * 2 ** -14 * (fraction / 1024)
    : exponent === 31
      ? fraction === 0
        ? sign * Infinity
        : NaN
      : sign * 2 ** (exponent - 15) * (1 + fraction / 1024);
}
