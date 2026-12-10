/// <reference types="@webgpu/types" />
import type { WebGPUBackend } from '../../../src/render/gpu/WebGPUBackend.js';
import type {
  AtmosphereViewFrame,
  AtmosphereViewRenderer,
} from '../../../src/render/features/environment/atmosphere/AtmosphereViewRenderer.js';
import type { SceneColorSnapshot } from '../../../src/render/gpu/SceneColorTarget.js';
import type { SceneDepthSnapshot } from '../../../src/render/pipeline/contracts/SceneDepth.js';
import code from './originalAtmosphere.wgsl';
import horizonCode from './originalAtmosphereHorizon.wgsl';

/** Original native pipeline and independently packed512byte block. It never reads product consumer private values/writers. */
export class OriginalAtmosphereReference {
  private _pipeline: GPURenderPipeline | undefined;
  private _uniform: GPUBuffer | undefined;
  private _vertex: GPUBuffer | undefined;
  private _empty: GPUBindGroup | undefined;
  private _uniformGroup: GPUBindGroup | undefined;
  private readonly _groups: GPUBindGroup[] = [];
  private readonly _values = new Float32Array(128);
  /**
   * @param backend Real existing Scene owner.
   * @param view Actual prepared four-combination View.
   * @param inputs Independent surface/Sun/Moon storage.
   * @param depth Borrowed actual Scene depth.
   * @param high Original extra-horizon structure.
   */
  constructor(
    private readonly backend: WebGPUBackend,
    private readonly view: AtmosphereViewRenderer,
    private readonly inputs: readonly SceneColorSnapshot[],
    private readonly depth: SceneDepthSnapshot,
    private readonly high: boolean
  ) {}
  /** Create the untouched vertex-buffer reference on the existing real native device. */
  async prepare(): Promise<void> {
    const b = this.backend;
    const d = b.device;
    const empty = d.createBindGroupLayout({ entries: [] });
    const uniform = d.createBindGroupLayout({
      entries: [{ binding: 0, visibility: 2, buffer: { type: 'uniform', minBindingSize: 512 } }],
    });
    const entries: GPUBindGroupLayoutEntry[] = [];
    for (let binding = 0; binding < 6; binding++) {
      entries.push({
        binding,
        visibility: 2,
        texture: {
          sampleType: binding === 5 ? 'depth' : binding === 4 ? 'float' : 'unfilterable-float',
          viewDimension: binding === 4 ? '3d' : '2d',
        },
      });
    }
    entries.push({ binding: 6, visibility: 2, sampler: { type: 'filtering' } });
    if (this.high) {
      entries.push({ binding: 7, visibility: 2, texture: { sampleType: 'float', viewDimension: '3d' } });
    }
    const material = d.createBindGroupLayout({ entries });
    const module = d.createShaderModule({ code: this.high ? horizonCode : code });
    const layout = d.createPipelineLayout({ bindGroupLayouts: [empty, uniform, material, empty] });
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
    this._uniform = b.createBufferResource({
      size: 512,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    this._vertex = b.createBufferResource({
      size: 24,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    d.queue.writeBuffer(this._vertex, 0, new Float32Array([-1, -1, 3, -1, -1, 3]));
    this._empty = d.createBindGroup({ layout: empty, entries: [] });
    this._uniformGroup = d.createBindGroup({
      layout: uniform,
      entries: [{ binding: 0, resource: { buffer: this._uniform } }],
    });
    for (const output of this.view.outputs) {
      const bindings: GPUBindGroupEntry[] = [
        { binding: 0, resource: this.inputs[0]!.view },
        { binding: 1, resource: this.inputs[1]!.view },
        { binding: 2, resource: this.inputs[2]!.view },
        { binding: 3, resource: output.sky.view },
        { binding: 4, resource: output.aerial.view },
        { binding: 5, resource: this.depth.view },
        { binding: 6, resource: output.sampler },
      ];
      if (output.horizon !== undefined) {
        bindings.push({ binding: 7, resource: output.horizon.view });
      }
      this._groups.push(d.createBindGroup({ layout: material, entries: bindings }));
    }
  }
  /** Independent original ABI names/order and literal control values from the frozen originalRenderer.
   * @param frame Actual current physical View values.
   * @param mode Original0physical/1compatibility/2nominal/3native physical.
   * @param background Independent expected already converted RGB/alpha.
   * @returns No value; native512byte packing bypasses product UniformPacker/writer.
   */
  configure(frame: AtmosphereViewFrame, mode: number, background: readonly number[]): void {
    let offset = 0;
    for (const name of [
      'radii',
      'rayleigh',
      'mieScatter',
      'mieExtinction',
      'absorption',
      'ozone',
      'groundAlbedo',
      'observer',
      'mapScale',
      'localUp',
      'localX',
      'localY',
      'sunDirectionLux',
      'sunColor',
      'moonDirectionLux',
      'moonColor',
      'viewport',
      'dispatch',
      'display',
      'colorBalance',
      'displayOptions',
      'background',
      'solarGlow',
      'aerialPerspective',
      'inverseProjection',
      'inverseViewRotation',
    ] as const) {
      const value = frame.values[name];
      this._values.set(value, offset);
      offset += value.length;
    }
    this._values.set([0.5, 0.25, 0.75, mode], 72);
    this._values[81] = 1;
    this._values[83] = 0.5;
    this._values.set(background, 84);
    this.backend.device.queue.writeBuffer(this._uniform!, 0, this._values);
  }
  /** Same-encoder original vertex-buffer render; only the actual View combination changes. */
  encode(encoder: GPUCommandEncoder, frame: AtmosphereViewFrame, output: GPUTextureView): void {
    const pass = encoder.beginRenderPass({
      label: 'Independent original atmospheric common HDR',
      colorAttachments: [{ view: output, loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
    });
    try {
      pass.setPipeline(this._pipeline!);
      pass.setVertexBuffer(0, this._vertex!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, this._uniformGroup!);
      pass.setBindGroup(2, this._groups[frame.output.index]!);
      pass.setBindGroup(3, this._empty!);
      pass.draw(3);
    } finally {
      pass.end();
    }
  }
  /** Retire reference consumers/buffers before borrowed physical textures. */
  destroy(): void {
    this._groups.length = 0;
    this._empty = undefined;
    this._uniformGroup = undefined;
    this._pipeline = undefined;
    if (this._uniform !== undefined) {
      this.backend.releaseBufferResource(this._uniform);
    }
    if (this._vertex !== undefined) {
      this.backend.releaseBufferResource(this._vertex);
    }
    this._uniform = undefined;
    this._vertex = undefined;
  }
}
