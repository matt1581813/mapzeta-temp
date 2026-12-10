/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { HdrDisplayAtmosphere } from '../../../src/render/features/postProcess/hdr/HdrDisplayConsumer.js';
import code from './originalDisplay.wgsl';

/** Test-only independent original vertex-buffer shader/pipeline; it does not reuse the product consumer or its parameter writer. */
export class OriginalDisplayReference {
  private _pipeline: GPURenderPipeline | undefined;
  private _vertex: GPUBuffer | undefined;
  private _uniform: GPUBuffer | undefined;
  private readonly _groups: GPUBindGroup[] = [];
  private readonly _data = new Float32Array(16);
  /**
   * @param backend Existing native registry/retirement owner.
   * @param source Actual borrowed FP32 common HDR.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _source: SceneColorSnapshot
  ) {}
  /**
   * @returns Actual independent original vertex-buffer pipeline and64-byte input binding.
   * @throws Native shader/allocation failure.
   */
  async prepare(): Promise<void> {
    const backend = this._backend;
    const device = backend.device;
    const empty = device.createBindGroupLayout({ entries: [] });
    const uniform = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: 64 },
        },
      ],
    });
    const texture = device.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
        },
      ],
    });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [empty, uniform, texture, empty] });
    const module = device.createShaderModule({ code });
    this._pipeline = await device.createRenderPipelineAsync({
      layout,
      vertex: {
        module,
        entryPoint: 'displayVertexMain',
        buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
      },
      fragment: { module, entryPoint: 'displayFragmentMain', targets: [{ format: backend.format }] },
      primitive: { topology: 'triangle-list' },
    });
    this._vertex = backend.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    this._uniform = backend.createBufferResource({
      size: 64,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(this._vertex, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
    const blank = device.createBindGroup({ layout: empty, entries: [] });
    this._groups.push(
      blank,
      device.createBindGroup({
        layout: uniform,
        entries: [{ binding: 0, resource: { buffer: this._uniform } }],
      }),
      device.createBindGroup({ layout: texture, entries: [{ binding: 0, resource: this._source.view }] }),
      blank
    );
  }
  /**
   * @param atmosphere Original compatibility balance/saturation/contrast; absent means its original neutral no-atmosphere branch.
   * @returns No value; writes the independent original64-byte parameter input.
   */
  configure(atmosphere: HdrDisplayAtmosphere | undefined): void {
    const values = this._data;
    values.fill(0);
    values.set(atmosphere?.colorBalance ?? [1, 1, 1, 1], 0);
    values[4] = atmosphere?.displayOptions[0] ?? 1;
    values[5] = atmosphere === undefined ? 0 : 1;
    values[8] = 1;
    values[9] = 1 / 2.2;
    values[12] = 1;
    values[13] = 1;
    values[14] = 1;
    this._backend.device.queue.writeBuffer(this._uniform!, 0, values);
  }
  /**
   * @param encoder Actual same Scene encoder as product.
   * @param output Actual distinct UNORM reference destination.
   * @returns No value; encode the original native vertex-buffer draw with no submit.
   */
  encode(encoder: GPUCommandEncoder, output: GPUTextureView): void {
    const pass = encoder.beginRenderPass({
      label: 'Independent original Cesium display',
      colorAttachments: [
        { view: output, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
      ],
    });
    try {
      pass.setPipeline(this._pipeline!);
      pass.setVertexBuffer(0, this._vertex!);
      for (let index = 0; index < 4; index++) {
        pass.setBindGroup(index, this._groups[index]!);
      }
      pass.draw(3);
    } finally {
      pass.end();
    }
  }
  /**
   * @returns No value; release only independent owned buffers and native references, before the borrowed source retires.
   */
  destroy(): void {
    this._groups.length = 0;
    this._pipeline = undefined;
    if (this._vertex !== undefined) {
      this._backend.releaseBufferResource(this._vertex);
      this._vertex = undefined;
    }
    if (this._uniform !== undefined) {
      this._backend.releaseBufferResource(this._uniform);
      this._uniform = undefined;
    }
  }
}
