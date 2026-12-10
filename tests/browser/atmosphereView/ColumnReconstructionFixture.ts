import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import columnCode from '../../../src/render/features/environment/atmosphere/shaders/groundBoundarySampling.wgsl';
import horizonMapping from '../../../src/render/gpu/shaderLibrary/atmosphereHorizonMapping.wgsl';

const size = 16;
interface Query {
  u: number;
  v: number;
  node: boolean;
}
interface Case {
  warp: boolean;
  affine: boolean;
  pixels: Float32Array;
}

/** Native tests of the actual product sampler against analytic ramps, constants,
 * sample identities and bounds. Fixture coordinates are deterministic physical
 * screen grids, not a replacement renderer or a copied interpolation algorithm.
 */
export class ColumnReconstructionFixture {
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _textures: GPUTexture[] = [];
  private readonly _groups: GPUBindGroup[] = [];
  private readonly _cases: Case[] = [];
  private readonly _queries: Query[] = [];
  private _pipeline: GPUComputePipeline | undefined;
  private _output: GPUBuffer | undefined;
  private _readback: GPUBuffer | undefined;
  private readonly _joins: number[] = [];
  /**
   * @param _backend The existing native Scene backend; this owner never submits.
   */
  constructor(private readonly _backend: WebGPUBackend) {}
  /** Prepare four small real textures and one sampler pipeline outside frames.
   * @returns No value; buffers, texture data and analytic queries are retained.
   * @throws Native compilation/allocation failure; caller must destroy the fixture.
   */
  async prepare(): Promise<void> {
    const backend = this._backend;
    const device = backend.device;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        this._queries.push({ u: x / (size - 1), v: y / (size - 1), node: true });
      }
    }
    for (let y = 0; y < 25; y++) {
      for (let x = 0; x < 25; x++) {
        this._queries.push({ u: (x + 0.37) / 25, v: (y + 0.61) / 25, node: false });
      }
    }
    for (let x = 1; x < size - 1; x++) {
      this._joins.push(this._queries.length);
      for (const offset of [-0.0001, 0, 0.0001]) {
        this._queries.push({ u: x / (size - 1) + offset, v: 0.4, node: false });
      }
    }
    const inputs = new Float32Array(this._queries.length * 4);
    for (let i = 0; i < this._queries.length; i++) {
      const q = this._queries[i]!;
      inputs.set([q.u, q.v, q.node ? 1 : 0, 0], i * 4);
    }
    const input = this._buffer(inputs.byteLength, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(input, 0, inputs);
    const bytes = this._queries.length * 16;
    this._output = this._buffer(bytes * 4, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    this._readback = this._buffer(bytes * 4, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    const functions = columnCode.slice(0, columnCode.indexOf('// Integrate only'));
    const code = `struct Params{aerialPerspective:vec4f};@group(0)@binding(0)var<uniform> atmosphere:Params;
      @group(0)@binding(1)var physicalColumnTexture:texture_2d<f32>;
      @group(0)@binding(2)var<storage,read> queries:array<vec4f>;
      @group(0)@binding(3)var<storage,read_write> values:array<vec4f>;
      fn atm_horizonInfo(u:f32)->vec2f{return vec2f(.2+.6*u,1.0);}
      ${horizonMapping}\n${functions}
      @compute @workgroup_size(64)fn main(@builtin(global_invocation_id)id:vec3u){if(id.x>=arrayLength(&queries)){return;}
        let q=queries[id.x];var uv=q.xy;
        if(q.z>0.0&&atmosphere.aerialPerspective.y>0.5){uv.y=atm_horizonScreenYFromInfo(atm_horizonInfo(uv.x),uv.y);}
        values[u32(atmosphere.aerialPerspective.x)*arrayLength(&queries)+id.x]=atm_physicalColumnSample(uv);
      }`;
    const module = device.createShaderModule({ code });
    this._pipeline = await device.createComputePipelineAsync({
      layout: 'auto',
      compute: { module, entryPoint: 'main' },
    });
    for (const affine of [true, false]) {
      for (const warp of [false, true]) {
        const index = this._cases.length;
        const pixels = new Float32Array(size * size * 4);
        for (let y = 0; y < size; y++) {
          for (let x = 0; x < size; x++) {
            const u = x / (size - 1);
            const v = warp ? _screenY(0.2 + 0.6 * u, y / (size - 1)) : y / (size - 1);
            pixels.set(
              affine
                ? [0.01 + 0.2 * u + 0.3 * v, 0.25, 1e-8 * (1 + u + v), 1 - 0.2 * u - 0.3 * v]
                : [u >= 0.5 ? 1 : 0, Math.exp(4 * u - 4) * (0.1 + 0.9 * v), 0, u >= 0.5 ? 0 : 1],
              (y * size + x) * 4
            );
          }
        }
        const texture = backend.createTextureResource({
          size: [size, 2 * size],
          format: 'rgba32float',
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
        });
        this._textures.push(texture);
        device.queue.writeTexture({ texture }, pixels, { bytesPerRow: size * 16 }, [size, size]);
        const params = this._buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
        device.queue.writeBuffer(params, 0, new Float32Array([index, warp ? 1 : 0, 0, 0]));
        this._groups.push(
          device.createBindGroup({
            layout: this._pipeline.getBindGroupLayout(0),
            entries: [
              { binding: 0, resource: { buffer: params } },
              { binding: 1, resource: backend.createTextureView(texture) },
              { binding: 2, resource: { buffer: input } },
              { binding: 3, resource: { buffer: this._output } },
            ],
          })
        );
        this._cases.push({ warp, affine, pixels });
      }
    }
  }
  /**
   * @param encoder Original active Scene encoder.
   * @returns One bounded compute pass and copy, no submit or wait.
   */
  encode(encoder: GPUCommandEncoder): void {
    const pass = encoder.beginComputePass({ label: 'Physical column sampler numeric contracts' });
    pass.setPipeline(this._pipeline!);
    for (const group of this._groups) {
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(this._queries.length / 64));
    }
    pass.end();
    encoder.copyBufferToBuffer(this._output!, 0, this._readback!, 0, this._queries.length * 16 * 4);
  }
  /** Read the completed native results and evaluate independent analytic/boundary properties.
   * @returns Counts and maxima for finite/range, affine, knot identity and X-derivative continuity.
   * @throws Native mapping failure; the buffer is always unmapped.
   */
  async read() {
    await this._readback!.mapAsync(GPUMapMode.READ);
    try {
      const values = new Float32Array(this._readback!.getMappedRange());
      let nonfinite = 0;
      let outOfBounds = 0;
      let affineMaxError = 0;
      let nodeMaxError = 0;
      let maxSlopeJump = 0;
      for (let c = 0; c < this._cases.length; c++) {
        const item = this._cases[c]!;
        for (let i = 0; i < this._queries.length; i++) {
          const q = this._queries[i]!;
          const v = q.node && item.warp ? _screenY(0.2 + 0.6 * q.u, q.v) : q.v;
          const offset = (c * this._queries.length + i) * 4;
          const expected = [0.01 + 0.2 * q.u + 0.3 * v, 0.25, 1e-8 * (1 + q.u + v), 1 - 0.2 * q.u - 0.3 * v];
          for (let k = 0; k < 4; k++) {
            const value = values[offset + k]!;
            if (!Number.isFinite(value)) {
              nonfinite++;
            }
            if (value < 0 || value > 1) {
              outOfBounds++;
            }
            if (item.affine) {
              affineMaxError = Math.max(affineMaxError, Math.abs(value - expected[k]!));
            }
            if (q.node) {
              nodeMaxError = Math.max(
                nodeMaxError,
                Math.abs(value - item.pixels[(Math.round(q.v * 15) * size + Math.round(q.u * 15)) * 4 + k]!)
              );
            }
          }
        }
        for (const i of this._joins) {
          const offset = (c * this._queries.length + i) * 4;
          for (let k = 0; k < 4; k++) {
            maxSlopeJump = Math.max(
              maxSlopeJump,
              Math.abs(values[offset + 8 + k]! - 2 * values[offset + 4 + k]! + values[offset + k]!) / 0.0001
            );
          }
        }
      }
      return {
        queries: this._queries.length,
        cases: this._cases.length,
        nonfinite,
        outOfBounds,
        affineMaxError,
        nodeMaxError,
        maxSlopeJump,
      };
    } finally {
      this._readback!.unmap();
    }
  }
  /**
   * @returns No value; retire test-only owners on completion or preparation failure.
   */
  destroy(): void {
    this._groups.length = 0;
    this._pipeline = undefined;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    for (const buffer of this._buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    this._textures.length = 0;
    this._buffers.length = 0;
  }
  /**
   * @private Register every native buffer before later awaits can fail.
   */
  private _buffer(size: number, usage: GPUBufferUsageFlags): GPUBuffer {
    const buffer = this._backend.createBufferResource({ size, usage });
    this._buffers.push(buffer);
    return buffer;
  }
}
/**
 * @private Analytic producer grid, independently expressed without the sampler.
 */
function _screenY(center: number, v: number): number {
  const distance = 2 * v - 1;
  return distance < 0 ? center * (1 - distance * distance) : center + (1 - center) * distance * distance;
}
