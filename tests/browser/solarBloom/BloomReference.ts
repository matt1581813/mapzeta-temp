/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { FrameView } from '../../../src/render/pipeline/contracts/FrameView.js';
import type { SolarView } from '../../../src/render/features/environment/celestial/SolarViewState.js';
import code from '../../../src/render/features/postProcess/bloom/shaders/sunBloom.wgsl';

interface ReferenceStage {
  readonly pipeline: GPURenderPipeline;
  readonly groups: readonly GPUBindGroup[];
  readonly output: GPUTextureView;
}
interface Readback {
  readonly texture: GPUTexture;
  readonly buffer: GPUBuffer;
  readonly stride: number;
}
/** Replay the production kernels with independently prepared inputs, dimensions and parameter addresses. */
export class BloomReference {
  private readonly _textures: GPUTexture[] = [];
  private readonly _buffers: GPUBuffer[] = [];
  private readonly _stages: ReferenceStage[] = [];
  private readonly _readbacks: Readback[] = [];
  private readonly _attachment: GPURenderPassColorAttachment = {
    view: undefined as unknown as GPUTextureView,
    loadOp: 'clear',
    storeOp: 'store',
    clearValue: { r: 0, g: 0, b: 0, a: 0 },
  };
  private readonly _pass: GPURenderPassDescriptor = {
    label: 'Original reference solar bloom',
    colorAttachments: [this._attachment],
  };
  /**
   * @param backend Existing Scene native owner, without another device or frame driver.
   */
  private constructor(private readonly _backend: WebGPUBackend) {}
  /**
   * @param backend Existing Backend.
   * @param source Actual raw/transmitted solar input.
   * @param candidate Four actual product outputs.
   * @param view Actual Camera matrices.
   * @param solar Actual physical solar view.
   * @param ev Current admitted EV.
   * @returns Prepared reference bindings and full FP16 copy destinations.
   * @throws Native failure or mismatched reduced dimensions.
   */
  static async create(
    backend: WebGPUBackend,
    source: SceneColorSnapshot,
    candidate: readonly SceneColorSnapshot[],
    view: FrameView,
    solar: SolarView,
    ev: number
  ): Promise<BloomReference> {
    const owner = new BloomReference(backend);
    try {
      await owner._prepare(source, candidate, view, solar, ev);
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /**
   * @param encoder Original Scene encoder after product Bloom.
   * @returns No value; four manually bound draws and eight copies on the caller's encoder.
   */
  encode(encoder: GPUCommandEncoder): void {
    for (const stage of this._stages) {
      this._attachment.view = stage.output;
      const pass = encoder.beginRenderPass(this._pass);
      try {
        pass.setPipeline(stage.pipeline);
        for (let index = 0; index < 4; index++) {
          pass.setBindGroup(index, stage.groups[index]!);
        }
        pass.draw(3);
      } finally {
        pass.end();
      }
    }
    for (const item of this._readbacks) {
      encoder.copyTextureToBuffer(
        { texture: item.texture },
        { buffer: item.buffer, bytesPerRow: item.stride },
        { width: item.texture.width, height: item.texture.height }
      );
    }
  }
  /**
   * @returns Every unpadded output hash and total exactly compared FP16 words.
   * @throws Any replay mismatch, non-finite output or mapping failure.
   */
  async read() {
    const values: Uint16Array[] = [];
    const textures = [];
    for (const item of this._readbacks) {
      await item.buffer.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(item.buffer.getMappedRange());
      const packed = new Uint8Array(item.texture.width * item.texture.height * 8);
      for (let row = 0; row < item.texture.height; row++) {
        packed.set(
          bytes.subarray(row * item.stride, row * item.stride + item.texture.width * 8),
          row * item.texture.width * 8
        );
      }
      item.buffer.unmap();
      values.push(new Uint16Array(packed.buffer));
      let hash = '';
      for (const byte of new Uint8Array(await crypto.subtle.digest('SHA-256', packed))) {
        hash += byte.toString(16).padStart(2, '0');
      }
      textures.push({ width: item.texture.width, height: item.texture.height, sha256: hash });
    }
    let halfWords = 0;
    for (let stage = 0; stage < 4; stage++) {
      const product = values[stage]!;
      const reference = values[stage + 4]!;
      if (product.length !== reference.length) {
        throw new Error('Original Bloom output extent mismatch.');
      }
      for (let word = 0; word < product.length; word++) {
        if ((product[word]! & 0x7c00) === 0x7c00) {
          throw new Error('Non-finite Bloom value at stage ' + stage + ' word ' + word);
        }
        if (product[word] !== reference[word]) {
          throw new Error(
            'Original Bloom FP16 mismatch at stage ' +
              stage +
              ' word ' +
              word +
              ': ' +
              product[word] +
              ' vs ' +
              reference[word]
          );
        }
        halfWords++;
      }
    }
    return { textures, halfWords, allFourStagesByteIdentical: true };
  }
  /**
   * @returns No value; retire test-owned data only; real source/candidate remain borrowed.
   */
  destroy(): void {
    for (const buffer of this._buffers) {
      this._backend.releaseBufferResource(buffer);
    }
    this._buffers.length = 0;
    for (const texture of this._textures) {
      this._backend.releaseTextureResource(texture);
    }
    this._textures.length = 0;
    this._readbacks.length = 0;
    this._stages.length = 0;
  }
  /**
   * @private Exercise the production WGSL against separate reference textures and parameter buffers.
   */
  private async _prepare(
    source: SceneColorSnapshot,
    candidate: readonly SceneColorSnapshot[],
    view: FrameView,
    solar: SolarView,
    ev: number
  ): Promise<void> {
    const backend = this._backend;
    const device = backend.device;
    const module = device.createShaderModule({ code });
    const empty = device.createBindGroupLayout({ entries: [] });
    const uniform = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: 48 },
        },
      ],
    });
    const material = device.createBindGroupLayout({
      entries: [0, 1].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      })),
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [empty, uniform, material, empty] });
    const reducedWidth = Math.floor((source.width + 7) / 8);
    const reducedHeight = Math.floor((source.height + 7) / 8);
    const outputs = [];
    for (let stage = 0; stage < 4; stage++) {
      const width = stage === 3 ? source.width : reducedWidth;
      const height = stage === 3 ? source.height : reducedHeight;
      if (candidate[stage]!.width !== width || candidate[stage]!.height !== height) {
        throw new Error('Solar Bloom targets differ from the independent rectangular extent.');
      }
      const texture = backend.createTextureResource({
        size: [width, height],
        format: 'rgba16float',
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC,
      });
      this._textures.push(texture);
      outputs.push(backend.createTextureView(texture));
    }
    const stride =
      Math.ceil(48 / device.limits.minUniformBufferOffsetAlignment) *
      device.limits.minUniformBufferOffsetAlignment;
    const parameters = backend.createBufferResource({
      size: stride * 4,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._buffers.push(parameters);
    const d = solar.values.directionCosRadius;
    const v = view.viewMatrix;
    const p = view.projection;
    const x = v[0]! * d[0]! + v[4]! * d[1]! + v[8]! * d[2]!;
    const y = v[1]! * d[0]! + v[5]! * d[1]! + v[9]! * d[2]!;
    const z = v[2]! * d[0]! + v[6]! * d[1]! + v[10]! * d[2]!;
    const center = [
      (((p[0]! * x) / -z - p[8]! + 1) * source.width) / 2,
      ((1 - ((p[5]! * y) / -z - p[9]!)) * source.height) / 2,
    ];
    const radius = z < 0 ? Math.tan(solar.angularRadius) * p[5]! * source.height * 15 : 0;
    const exposure = 2 ** -ev / (1.2 * (1 / 65536) * solar.values.radianceScale[3]!);
    const emptyGroup = device.createBindGroup({ layout: empty, entries: [] });
    const inputs = [
      [source.view, source.view],
      [outputs[0]!, outputs[0]!],
      [outputs[1]!, outputs[1]!],
      [source.view, outputs[2]!],
    ];
    const entries = ['bloomBrightMain', 'bloomBlurMain', 'bloomBlurMain', 'bloomCompositeMain'];
    for (let stage = 0; stage < 4; stage++) {
      const full = stage === 3;
      const width = full ? source.width : reducedWidth;
      const height = full ? source.height : reducedHeight;
      const values = new Float32Array([
        1 / width,
        1 / height,
        stage === 1 ? source.width / reducedWidth : 0,
        stage === 2 ? source.height / reducedHeight : 0,
        exposure,
        1 / exposure,
        0.25,
        0.1,
        center[0]!,
        center[1]!,
        radius,
        0.5,
      ]);
      device.queue.writeBuffer(parameters, stride * stage, values);
      const pipeline = await device.createRenderPipelineAsync({
        layout,
        vertex: {
          module,
          entryPoint: 'bloomVertexMain',
        },
        fragment: { module, entryPoint: entries[stage]!, targets: [{ format: 'rgba16float' }] },
        primitive: { topology: 'triangle-list' },
      });
      this._stages.push({
        pipeline,
        output: outputs[stage]!,
        groups: [
          emptyGroup,
          device.createBindGroup({
            layout: uniform,
            entries: [{ binding: 0, resource: { buffer: parameters, offset: stride * stage, size: 48 } }],
          }),
          device.createBindGroup({
            layout: material,
            entries: [
              { binding: 0, resource: inputs[stage]![0]! },
              { binding: 1, resource: inputs[stage]![1]! },
            ],
          }),
          emptyGroup,
        ],
      });
    }
    for (const texture of [...candidate.map((item) => item.texture), ...this._textures]) {
      const stride = Math.ceil((texture.width * 8) / 256) * 256;
      const buffer = backend.createBufferResource({
        size: stride * texture.height,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,
      });
      this._buffers.push(buffer);
      this._readbacks.push({ texture, buffer, stride });
    }
  }
}
