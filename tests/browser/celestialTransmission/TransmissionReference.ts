/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import { UniformPacker } from '../../../src/render/gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../src/render/gpu/uniforms/createPreparedUniformWriter.js';
import { vectorMembers } from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
import type { AtmosphereUniformValues } from '../../../src/render/features/environment/atmosphere/AtmosphereUniformValues.js';
import code from './fixtures/originalSingleTransmission.wgsl';

interface Readback {
  readonly texture: GPUTexture;
  readonly buffer: GPUBuffer;
  readonly width: number;
  readonly height: number;
  readonly stride: number;
}
/** Independent original single-output WGSL, twice, plus full actual FP16 readback in the same real Scene submission. */
export class TransmissionReference {
  private _pipeline: GPURenderPipeline | undefined;
  private _uniform: GPUBuffer | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private _uniformGroup: GPUBindGroup | undefined;
  private _empty: GPUBindGroup | undefined;
  private readonly _groups: GPUBindGroup[] = [];
  private readonly _textures: GPUTexture[] = [];
  private readonly _outputs: GPUTextureView[] = [];
  private readonly _readbacks: Readback[] = [];
  private readonly _attachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _pass: GPURenderPassDescriptor = {
    label: 'Original independent single-body transmission',
    colorAttachments: [this._attachment],
  };
  /**
   * @param backend Actual production Backend. No second device/submit owner is created.
   */
  private constructor(private readonly _backend: WebGPUBackend) {}
  /**
   * @param backend Actual Scene native owner.
   * @param raw Two actual raw body layers.
   * @param output Two actual candidate FP16 outputs.
   * @param transmittance Retained actual medium T view.
   * @param values Authoritative stable current-view numeric containers.
   * @returns Prepared independent original oracle/readback.
   * @throws Native or creation failure, releasing partial test-owned resources.
   */
  static async create(
    backend: WebGPUBackend,
    raw: readonly SceneColorSnapshot[],
    output: readonly SceneColorSnapshot[],
    transmittance: GPUTextureView,
    values: AtmosphereUniformValues
  ): Promise<TransmissionReference> {
    const owner = new TransmissionReference(backend);
    try {
      await owner._prepare(raw, output, transmittance, values);
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /**
   * @param encoder Original active Scene encoder after actual transmission/composite.
   * @returns No value; two independent reference draws and raw/candidate/reference copies, without any submit.
   */
  encode(encoder: GPUCommandEncoder): void {
    this._writer!.write();
    this._backend.device.queue.writeBuffer(this._uniform!, 0, this._writer!.bytes);
    for (let index = 0; index < 2; index++) {
      this._attachment.view = this._outputs[index]!;
      const pass = encoder.beginRenderPass(this._pass);
      try {
        pass.setPipeline(this._pipeline!);
        pass.setBindGroup(0, this._empty!);
        pass.setBindGroup(1, this._uniformGroup!);
        pass.setBindGroup(2, this._groups[index]!);
        pass.draw(3);
      } finally {
        pass.end();
      }
    }
    for (const item of this._readbacks) {
      encoder.copyTextureToBuffer(
        { texture: item.texture },
        { buffer: item.buffer, bytesPerRow: item.stride },
        { width: item.width, height: item.height }
      );
    }
  }
  /**
   * @returns Full unpadded FP16 words, hashes, coverage, bit equality and actual attenuated RGB count.
   * @throws Mapping error or any original pair/alpha preservation mismatch.
   */
  async read() {
    const arrays: Uint16Array[] = [];
    const textures = [];
    for (const item of this._readbacks) {
      await item.buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(item.buffer.getMappedRange());
      const packed = new Uint8Array(item.width * item.height * 8);
      for (let row = 0; row < item.height; row++) {
        packed.set(
          bytes.subarray(row * item.stride, row * item.stride + item.width * 8),
          row * item.width * 8
        );
      }
      item.buffer.unmap();
      const words = new Uint16Array(packed.buffer);
      arrays.push(words);
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', packed));
      let hash = '';
      let covered = 0;
      for (const byte of digest) {
        hash += byte.toString(16).padStart(2, '0');
      }
      for (let word = 3; word < words.length; word += 4) {
        if (words[word] !== 0) {
          covered++;
        }
      }
      textures.push({ sha256: hash, covered, width: item.width, height: item.height });
    }
    let alphaCompared = 0;
    let pairCompared = 0;
    let attenuatedChannels = 0;
    for (let body = 0; body < 2; body++) {
      const source = arrays[body]!;
      const candidate = arrays[body + 2]!;
      const reference = arrays[body + 4]!;
      for (let word = 0; word < source.length; word++) {
        if (candidate[word] !== reference[word]) {
          throw new Error(
            'Paired transmission differs from original independent FP16 output at body ' +
              body +
              ' word ' +
              word
          );
        }
        pairCompared++;
        if (word % 4 === 3) {
          if (source[word] !== candidate[word]) {
            throw new Error('Transmission changed original FP16 body alpha.');
          }
          alphaCompared++;
        } else if (source[word] !== candidate[word]) {
          if (candidate[word]! > source[word]!) {
            throw new Error('Transmission increased nonnegative body radiance.');
          }
          attenuatedChannels++;
        }
      }
    }
    return {
      textures,
      alphaCompared,
      pairCompared,
      attenuatedChannels,
      alphaBitsPreserved: true,
      singleVsPairByteIdentical: true,
    };
  }
  /**
   * @returns No value; drop actual test-owned staging/outputs/uniform without touching borrowed product textures.
   */
  destroy(): void {
    for (const item of this._readbacks) {
      this._backend.releaseBufferResource(item.buffer);
    }
    this._readbacks.length = 0;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    this._textures.length = 0;
    if (this._uniform !== undefined) {
      this._backend.releaseBufferResource(this._uniform);
      this._uniform = undefined;
    }
    this._groups.length = 0;
    this._outputs.length = 0;
  }
  /**
   * @private Compile original fixed source independently and copy only actual native data.
   */
  private async _prepare(
    raw: readonly SceneColorSnapshot[],
    output: readonly SceneColorSnapshot[],
    transmittance: GPUTextureView,
    values: AtmosphereUniformValues
  ): Promise<void> {
    const backend = this._backend;
    const device = backend.device;
    const module = device.createShaderModule({ code });
    const packer = new UniformPacker({
      members: [
        ...vectorMembers.map((name) => ({ name, type: 'vec4<f32>' })),
        { name: 'inverseProjection', type: 'mat4x4<f32>' },
        { name: 'inverseViewRotation', type: 'mat4x4<f32>' },
      ],
    });
    this._writer = packer.createPreparedWriter(values);
    this._pipeline = await device.createRenderPipelineAsync({
      layout: 'auto',
      vertex: { module, entryPoint: 'displayVertexMain' },
      fragment: { module, entryPoint: 'displayFragmentMain', targets: [{ format: 'rgba16float' }] },
      primitive: { topology: 'triangle-list' },
    });
    this._uniform = backend.createBufferResource({
      label: 'Original transmission reference parameters',
      size: 512,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._uniformGroup = device.createBindGroup({
      layout: this._pipeline.getBindGroupLayout(1),
      entries: [{ binding: 0, resource: { buffer: this._uniform } }],
    });
    this._empty = device.createBindGroup({ layout: this._pipeline.getBindGroupLayout(0), entries: [] });
    for (const source of raw) {
      const texture = backend.createTextureResource({
        label: 'Original independent transmission output',
        size: [source.width, source.height],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
      });
      this._textures.push(texture);
      this._outputs.push(backend.createTextureView(texture));
      this._groups.push(
        device.createBindGroup({
          layout: this._pipeline.getBindGroupLayout(2),
          entries: [
            { binding: 0, resource: source.view },
            { binding: 1, resource: transmittance },
          ],
        })
      );
    }
    for (const texture of [
      ...raw.map((item) => item.texture),
      ...output.map((item) => item.texture),
      ...this._textures,
    ]) {
      const stride = Math.ceil((texture.width * 8) / 256) * 256;
      const buffer = backend.createBufferResource({
        label: 'Transmission actual FP16 readback',
        size: stride * texture.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      this._readbacks.push({ texture, buffer, width: texture.width, height: texture.height, stride });
    }
  }
}
