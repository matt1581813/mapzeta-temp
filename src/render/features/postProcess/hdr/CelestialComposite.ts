// Original non-atmospheric celestial compatibility composition, adapted from Cesium (Apache-2.0).
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { SceneColorSnapshot } from '../../../gpu/SceneColorTarget.js';
import type { CelestialTargets } from '../../environment/celestial/CelestialTargets.js';
import type { AtmosphereDisplayInput } from './AtmosphereComposite.js';
import type { UniformPageSet, UniformPageSlot } from '../../../gpu/UniformPageSet.js';
import { UniformPacker } from '../../../gpu/uniforms/UniformPacker.js';
import type { PreparedUniformWriter } from '../../../gpu/uniforms/createPreparedUniformWriter.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { BindGroupRecord } from '../../../gpu/shaders/BindGroupCache.js';
import code from './shaders/celestialComposite.wgsl';

export interface CelestialCompositeOptions {
  readonly backend: WebGPUBackend;
  readonly source: SceneColorSnapshot;
  readonly bodies: CelestialTargets;
  readonly bloom?: SceneColorSnapshot | undefined;
  readonly physical?: boolean;
  readonly linearSdr?: boolean;
  readonly signal: AbortSignal;
}
/** Same-encoder fused compatibility composite/display for a genuinely disabled atmosphere; no substitute LUT is created. */
export class CelestialComposite {
  private readonly _backend: WebGPUBackend;
  private readonly _generation: number;
  private _destroyed = false;
  private readonly _modules: ShaderModuleHandle[] = [];
  private _pipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private readonly _groups: BindGroupRecord[] = [];
  private _blank: GPUTexture | undefined;
  private _empty: GPUBindGroup | undefined;
  private _pages: UniformPageSet | undefined;
  private _slot: UniformPageSlot | undefined;
  private _writer: PreparedUniformWriter | undefined;
  private _write: (() => boolean) | undefined;
  private readonly _values = { exposure: [1, 1, 1, 2] };
  private readonly _offsets = new Uint32Array(1);
  private _revision = -1;
  private readonly _attachment: GPURenderPassColorAttachment;
  private readonly _pass: GPURenderPassDescriptor;
  /**
   * @private Fixed bindings and parameter identities follow one complete surface/layer generation.
   */
  private constructor(private readonly _options: CelestialCompositeOptions) {
    this._backend = _options.backend;
    this._generation = this._backend.deviceGeneration;
    this._values.exposure[3] = _options.physical
      ? 0
      : _options.linearSdr
        ? _options.bodies.layout === 0
          ? 4
          : 1
        : 2;
    this._attachment = {
      view: _options.source.view,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: { r: 0, g: 0, b: 0, a: 0 },
    };
    this._pass = { label: 'Legacy celestial composition and display', colorAttachments: [this._attachment] };
  }
  /**
   * @param options Complete same-device surface/layer storage and local preparation cancellation.
   * @returns Prepared real native consumer.
   * @throws Native/cancellation/lifetime errors with partial ownership retired.
   */
  static async create(options: CelestialCompositeOptions): Promise<CelestialComposite> {
    const owner = new CelestialComposite(options);
    try {
      await owner._prepare();
      return owner;
    } catch (error) {
      owner.destroy();
      throw error;
    }
  }
  /** Encode the prepared celestial display with the current direct or bloomed solar source.
   * 修改信息：Codex，2026-10-30 — select a fixed prepared binding, without recreating native resources per frame.
   * @param encoder Original active Scene encoder.
   * @param presentation Actual current canvas view.
   * @param input Configuration-derived compensation, retained by Scene.
   * @param useBloom Select the prepared solar Bloom binding; false preserves the direct solar source.
   * @returns No value; stable frames create no view/group/resource or uniform upload.
   */
  encode(
    encoder: GPUCommandEncoder,
    presentation: GPURenderPassColorAttachment['view'],
    input: AtmosphereDisplayInput,
    useBloom = false
  ): void {
    if (
      this._revision !== input.revision ||
      this._values.exposure[1] !== input.sunExposureMultiplier ||
      this._values.exposure[2] !== input.moonExposureMultiplier
    ) {
      this._values.exposure[0] = input.surfaceExposureMultiplier ?? input.exposureMultiplier;
      this._values.exposure[1] = input.sunExposureMultiplier;
      this._values.exposure[2] = input.moonExposureMultiplier;
      this._writer!.write();
      this._write!();
      this._revision = input.revision;
    } else {
      this._pages!.markUsed(this._slot!);
    }
    this._attachment.view = presentation;
    const pass = encoder.beginRenderPass(this._pass);
    try {
      pass.setPipeline(this._pipeline!.pipeline!);
      pass.setBindGroup(0, this._empty!);
      pass.setBindGroup(1, this._slot!.bindGroup!, this._offsets);
      pass.setBindGroup(2, this._groups[useBloom ? 1 : 0]!.bindGroup!);
      pass.setBindGroup(3, this._empty!);
      pass.draw(3);
    } finally {
      pass.end();
    }
  }
  /**
   * @returns No value; retire bindings before their owned placeholder texture/pages. Actual surface and layers remain borrowed.
   */
  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const group of this._groups) {
      this._backend.bindGroups.release(group);
      if (this._backend.bindGroups.getReferenceCount(group.key) === 0) {
        this._backend.bindGroups.invalidate(group.key);
      }
    }
    this._groups.length = 0;
    if (!this._backend.destroyed) {
      if (this._pages !== undefined) {
        this._backend.releaseUniformPageSet(this._pages);
      }
      if (this._blank !== undefined) {
        this._backend.releaseTextureResource(this._blank);
      }
    }
    if (this._pipeline !== undefined) {
      this._backend.pipelineCompiler.release(this._pipeline);
    }
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
  }
  /**
   * @private Native preparation captures material/layout/program once, outside encoding.
   */
  private async _prepare(): Promise<void> {
    const backend = this._backend;
    const options = this._options;
    this._check();
    for (const stage of ['vertex', 'fragment'] as const) {
      const source = await createShaderSource({
        id: 'mapzeta/celestial/legacyComposite/' + stage,
        stage,
        code,
        entryPoints: [stage === 'vertex' ? 'displayVertexMain' : 'displayFragmentMain'],
      });
      this._check();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._check();
    }
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._check();
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: GPUShaderStage.FRAGMENT,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: 16 },
        },
      ],
    });
    this._check();
    const material = await backend.bindGroupLayouts.getOrCreate({
      entries: [0, 1, 2].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: 'unfilterable-float', viewDimension: '2d' },
      })),
    });
    this._check();
    const layout = await backend.pipelineLayouts.getOrCreate([empty, uniform, material, empty]);
    this._check();
    this._pipeline = await backend.pipelineCompiler.acquireRender({
      layout,
      vertex: { module: this._modules[0], entryPoint: 'displayVertexMain' },
      fragment: {
        module: this._modules[1],
        entryPoint: 'displayFragmentMain',
        targets: [{ format: backend.format }],
      },
      primitive: { topology: 'triangle-list' },
    });
    this._check();
    this._empty = await backend.createBindGroup({ layout: empty.layout, entries: [] });
    this._check();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: 16,
      pageSlots: 1,
      label: 'Celestial compatibility display',
    });
    this._slot = this._pages.allocate();
    this._offsets[0] = this._slot.offset;
    this._writer = new UniformPacker({
      members: [{ name: 'exposure', type: 'vec4<f32>' }],
    }).createPreparedWriter(this._values);
    this._write = this._pages.prepareWriteAndUse(this._slot, this._writer.bytes);
    let blank: GPUTextureView | undefined;
    if (options.bodies.layout !== 3) {
      this._blank = backend.createTextureResource({
        label: 'Absent celestial layer',
        size: [1, 1],
        format: 'rgba16float',
        usage: GPUTextureUsage.TEXTURE_BINDING,
      });
      blank = backend.createTextureView(this._blank);
    }
    const solarViews = [options.bodies.sun?.view ?? blank!];
    if (options.bloom !== undefined) {
      solarViews.push(options.bloom.view);
    }
    for (const sun of solarViews) {
      this._groups.push(
        await backend.bindGroups.getOrCreate({
          layout: material,
          bindings: [
            { binding: 0, resource: backend.resources.get(options.source.view) },
            { binding: 1, resource: backend.resources.get(sun) },
            { binding: 2, resource: backend.resources.get(options.bodies.moon?.view ?? blank!) },
          ],
        })
      );
      this._check();
    }
  }
  /**
   * @private Awaited native completion must still belong to the same live device and unrevoked record.
   */
  private _check(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('Celestial composite owner is retired.');
    }
    if (this._options.signal.aborted) {
      throw new DOMException('Celestial composition superseded.', 'AbortError');
    }
  }
}
