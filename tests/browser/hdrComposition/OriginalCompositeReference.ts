/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import code from './originalCelestial.wgsl';

/** Independent original vertex-buffer FP32 composition; parameter packing and program setup do not use the product consumer. */
export class OriginalCompositeReference {
  private _pipeline: GPURenderPipeline | undefined;
  private _vertex: GPUBuffer | undefined;
  private _uniform: GPUBuffer | undefined;
  private readonly _groups: GPUBindGroup[] = [];
  private readonly _values = new Float32Array(4);
  /**
   * @param backend Actual native parent owner.
   * @param views Registered source/Sun/Moon inputs, borrowed until this reference retires.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _views: readonly GPUTextureView[]
  ) {}
  /**
   * @returns Real unmodified original shader/native pipeline and16-byte uniform binding.
   * @throws Actual compilation/allocation errors.
   */
  async prepare(): Promise<void> {
    const b = this._backend;
    const d = b.device;
    const empty = d.createBindGroupLayout({ entries: [] });
    const uniform = d.createBindGroupLayout({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', minBindingSize: 16 },
        },
      ],
    });
    const texture = d.createBindGroupLayout({
      entries: this._views.map((_, binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float' as const, viewDimension: '2d' as const },
      })),
    });
    const layout = d.createPipelineLayout({ bindGroupLayouts: [empty, uniform, texture, empty] });
    const module = d.createShaderModule({ code });
    this._pipeline = await d.createRenderPipelineAsync({
      layout,
      vertex: {
        module,
        entryPoint: 'displayVertexMain',
        buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
      },
      fragment: { module, entryPoint: 'displayFragmentMain', targets: [{ format: 'rgba32float' }] },
      primitive: { topology: 'triangle-list' },
    });
    this._vertex = b.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.VERTEX,
    });
    this._uniform = b.createBufferResource({
      size: 16,
      usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.UNIFORM,
    });
    d.queue.writeBuffer(this._vertex, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
    const blank = d.createBindGroup({ layout: empty, entries: [] });
    this._groups.push(
      blank,
      d.createBindGroup({ layout: uniform, entries: [{ binding: 0, resource: { buffer: this._uniform } }] }),
      d.createBindGroup({
        layout: texture,
        entries: this._views.map((view, binding) => ({ binding, resource: view })),
      }),
      blank
    );
  }
  /**
   * @param exposure Independent literal[x,y,z,mode] from original expected storage conversions.
   * @returns No value; writes original16-byte input, not product values.
   */
  configure(exposure: readonly number[]): void {
    this._values.set(exposure);
    this._backend.device.queue.writeBuffer(this._uniform!, 0, this._values);
  }
  /**
   * @param encoder Original current Scene encoder.
   * @param output Distinct FP32 output.
   * @returns No value; no extra submission.
   */
  encode(encoder: GPUCommandEncoder, output: GPUTextureView): void {
    const pass = encoder.beginRenderPass({
      label: 'Independent original HDR composition',
      colorAttachments: [
        { view: output, loadOp: 'clear', storeOp: 'store', clearValue: { r: 0, g: 0, b: 0, a: 0 } },
      ],
    });
    try {
      pass.setPipeline(this._pipeline!);
      pass.setVertexBuffer(0, this._vertex!);
      for (let i = 0; i < 4; i++) {
        pass.setBindGroup(i, this._groups[i]!);
      }
      pass.draw(3);
    } finally {
      pass.end();
    }
  }
  /**
   * @returns No value; release independent consumers/buffers before borrowed texture parents.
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
