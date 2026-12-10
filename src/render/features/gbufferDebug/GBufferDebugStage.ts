// Adapted from SceneWebGPUMrtDebugStage (Apache-2.0,CesiumJS Contributors).
// Frozen code/tests: artifacts/migration/mrtInspection/reference/manifest.json.
import { Matrix4 } from '@cesium/core';
import { GBufferManager } from '../../gpu/GBufferManager.js';
import type { GBufferSnapshot } from '../../gpu/GBufferManager.js';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import { DrawBindingCompiler } from '../../gpu/shaders/DrawBindingCompiler.js';
import type { PreparedDrawBindings } from '../../gpu/shaders/DrawBindingCompiler.js';
import { UniformPacker } from '../../gpu/uniforms/UniformPacker.js';
import type { UniformPageSet, UniformPageSlot } from '../../gpu/UniformPageSet.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import type { PipelineLayoutRecord } from '../../gpu/shaders/PipelineLayoutCache.js';
import type { SceneFrameInspection } from '../../pipeline/contracts/SceneFrameEffect.js';
import type { SceneFrameInputs } from '../../pipeline/contracts/FrameView.js';
import { FrameGraph } from '../../pipeline/frameGraph/FrameGraph.js';
import { FrameGraphExecutor } from '../../pipeline/frameGraph/FrameGraphExecutor.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import { GBufferDebugView } from './GBufferDebugView.js';
import highLowCode from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import parametersCode from './shaders/parameters.wgsl';
import geometryCode from './shaders/geometry.wgsl';
import materialCode from './shaders/material.wgsl';
import forwardCode from './shaders/forward.wgsl';
import inspectionCode from './shaders/inspection.wgsl';

type Mode = 'forward' | 'mrt';
type PresentationAttachment = Omit<GPURenderPassColorAttachment, 'view'> & {
  view: GPURenderPassColorAttachment['view'] | undefined;
};
interface TargetRecord {
  readonly snapshot: GBufferSnapshot;
  readonly display: PreparedDrawBindings;
  readonly forward: FrameGraphExecutor<GPURenderPassColorAttachment['view']>;
  readonly mrt: FrameGraphExecutor<GPURenderPassColorAttachment['view']>;
}

/** Explicit development material plane inside the sole Scene frame. Not a full-scene deferred lighting implementation. */
export class GBufferDebugStage implements SceneFrameInspection {
  readonly gBuffer: GBufferManager;
  private readonly _view: GBufferDebugView;
  private readonly _generation: number;
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _pipelines: PipelineHandle<GPURenderPipeline>[] = [];
  private _geometryLayout: PipelineLayoutRecord | undefined;
  private _debugLayout: PipelineLayoutRecord | undefined;
  private _geometryCompiler: DrawBindingCompiler | undefined;
  private _debugCompiler: DrawBindingCompiler | undefined;
  private _geometry: PreparedDrawBindings | undefined;
  private _vertex: GPUBuffer | undefined;
  private _pages: UniformPageSet | undefined;
  private _slot: UniformPageSlot | undefined;
  private _forwardPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _mrtPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _debugPipeline: PipelineHandle<GPURenderPipeline> | undefined;
  private _active: TargetRecord | undefined;
  private _pending: TargetRecord | undefined;
  private _requestedMode: Mode = 'forward';
  private _mode: Mode = 'forward';
  private _committedMode: Mode | undefined;
  private _encoded = false;
  private _preparing = false;
  private _ready = false;
  private _destroyed = false;

  /**
   * @param _backend Existing Scene GPU owner,never a new device.
   * @param modelMatrix Local XY plane to ECEF; captured and admitted once.
   * @throws RangeError for nonfinite/nonaffine model or insufficient native attachment limits.
   */
  constructor(
    private readonly _backend: WebGPUBackend,
    modelMatrix: Matrix4
  ) {
    for (let i = 0; i < 16; i++) {
      if (!Number.isFinite(modelMatrix[i])) {
        throw new RangeError('Material inspection requires a finite affine matrix.');
      }
    }
    if (modelMatrix[3] !== 0 || modelMatrix[7] !== 0 || modelMatrix[11] !== 0 || modelMatrix[15] !== 1) {
      throw new RangeError('Material inspection requires an affine ECEF transform.');
    }
    this._generation = _backend.deviceGeneration;
    this.gBuffer = new GBufferManager(_backend);
    this._view = new GBufferDebugView(modelMatrix);
  }
  /** Last encoded development path; installing the consumer is explicit and separate. */
  get mode(): Mode {
    return this._mode;
  }
  /**
   * @param mode Requested path,applied at the next frame.
   * @param attachment 0base,1normal,2material,3emissive,4motion,5depth; default0.
   * @returns No value; no resource/pipeline preparation.
   * @throws RangeError for unknown input at this control boundary.
   */
  setMode(mode: Mode, attachment = 0): void {
    if (
      (mode !== 'forward' && mode !== 'mrt') ||
      !Number.isInteger(attachment) ||
      attachment < 0 ||
      attachment > 5
    ) {
      throw new RangeError('Unknown MRT development mode or attachment.');
    }
    this._requestedMode = mode;
    this._view.values.options[0] = attachment;
  }
  /** Prepare a complete target and its actual native reader before atomic next-frame publication.
   * @param width Internal physical width.
   * @param height Internal physical height.
   * @returns Complete candidate ready to encode; published storage remains unchanged until the next frame.
   * @throws Native compilation/allocation error,overlapping preparation or owner retirement. A failed resize keeps current targets.
   */
  async prepare(width: number, height: number): Promise<void> {
    this._assertAlive();
    if (this._preparing) {
      throw new Error('Await current MRT preparation before requesting another extent.');
    }
    this._preparing = true;
    let display: PreparedDrawBindings | undefined;
    try {
      if (!this._ready) {
        await this._initialize();
      }
      this._assertAlive();
      if (
        this._pending !== undefined &&
        (this._pending.snapshot.width !== width || this._pending.snapshot.height !== height)
      ) {
        this._releaseRecord(this._pending);
        this._pending = undefined;
        this.gBuffer.discardPrepared();
      }
      const snapshot = this.gBuffer.prepare({ width, height });
      if (snapshot === this._active?.snapshot || snapshot === this._pending?.snapshot) {
        return;
      }
      const resources: Record<string, { resource: ReturnType<WebGPUBackend['resources']['get']> }> =
        Object.create(null) as Record<string, { resource: ReturnType<WebGPUBackend['resources']['get']> }>;
      for (let index = 0; index < 6; index++) {
        resources['target' + index] = {
          resource: this._backend.resources.get(snapshot.textures[index]!.view),
        };
      }
      display = await this._debugCompiler!.prepare({
        uniforms: { parameters: { pages: this._pages!, slot: this._slot!, values: this._view.values } },
        resources,
      });
      this._assertAlive();
      this._pending = this._createRecord(snapshot, display);
      display = undefined;
    } catch (error) {
      if (display !== undefined) {
        this._debugCompiler?.release(display);
      }
      this.gBuffer.discardPrepared();
      if (!this._ready || this._destroyed) {
        this.destroy();
      }
      throw error;
    } finally {
      this._preparing = false;
    }
  }

  /** Encode one selected path with retained resources and current borrowed view; the Backend owns failure/submit settlement.
   * @param encoder Active sole Scene encoder.
   * @param inputs Current Camera loan.
   * @param presentation Current canvas view,cleared from descriptors before return.
   * @returns No value; one forward pass or one material plus one dependent display pass.
   * @throws Actual resource/pass/uniform failure. No user parameters are revalidated in this frame path.
   */
  encode(
    encoder: GPUCommandEncoder,
    inputs: SceneFrameInputs,
    presentation: GPURenderPassColorAttachment['view']
  ): void {
    if (this._pending !== undefined) {
      this._releaseRecord(this._active);
      this.gBuffer.publish(this._pending.snapshot);
      this._active = this._pending;
      this._pending = undefined;
      this._view.invalidate();
    }
    this._view.update(inputs.view!, this._committedMode !== this._requestedMode);
    this._mode = this._requestedMode;
    this._geometry!.writeUniforms();
    this._encoded = true;
    (this._mode === 'mrt' ? this._active!.mrt : this._active!.forward).encode(encoder, presentation);
  }
  /**
   * @param submitted Actual native serial advancement.
   * @returns No value; discarded frames leave accepted history untouched.
   */
  endFrame(submitted: boolean): void {
    if (this._encoded && submitted) {
      this._view.commit();
      this._committedMode = this._mode;
    }
    this._encoded = false;
  }
  /**
   * @returns No value; detach this identity and release readers before parents,including native acquisitions arriving after cancellation.
   */
  destroy(): void {
    this._destroyed = true;
    this._ready = false;
    this._backend.clearFrameInspection(this);
    this._releaseRecord(this._pending);
    this._pending = undefined;
    this._releaseRecord(this._active);
    this._active = undefined;
    this._geometryCompiler?.destroy();
    this._debugCompiler?.destroy();
    this._geometryCompiler = undefined;
    this._debugCompiler = undefined;
    this._geometry = undefined;
    if (this._pages !== undefined && !this._backend.destroyed) {
      this._backend.releaseUniformPageSet(this._pages);
    }
    this._pages = undefined;
    this._slot = undefined;
    if (this._vertex !== undefined && !this._backend.destroyed) {
      this._backend.releaseBufferResource(this._vertex);
    }
    this._vertex = undefined;
    for (const pipeline of this._pipelines) {
      this._backend.pipelineCompiler.release(pipeline);
    }
    this._pipelines.length = 0;
    for (const module of this._modules) {
      this._backend.shaderCompiler.release(module);
    }
    this._modules.length = 0;
    this._forwardPipeline = undefined;
    this._mrtPipeline = undefined;
    this._debugPipeline = undefined;
    this.gBuffer.destroy();
  }

  /**
   * @private Prepare fixed geometry/modules/pipelines/four-group bindings once; cancellation can cross any actual native await.
   */
  private async _initialize(): Promise<void> {
    const backend = this._backend;
    const geometry = parametersCode + highLowCode + geometryCode;
    const debug = parametersCode + inspectionCode;
    for (const [id, stage, code, entry] of [
      ['geometry', 'vertex', geometry, 'vertexMain'],
      ['forward', 'fragment', geometry + forwardCode, 'fragmentMain'],
      ['material', 'fragment', geometry + materialCode, 'fragmentMain'],
      ['inspectionVertex', 'vertex', debug, 'vertexMain'],
      ['inspectionFragment', 'fragment', debug, 'fragmentMain'],
    ] as const) {
      const source = await createShaderSource({
        id: 'gbufferDebug.' + id,
        stage,
        code,
        entryPoints: [entry],
      });
      this._assertAlive();
      this._modules.push(await backend.shaderCompiler.acquireModule({ source }));
      this._assertAlive();
    }
    const packer = new UniformPacker({
      members: [
        { name: 'currentMvp', type: 'mat4x4<f32>' },
        { name: 'previousMvp', type: 'mat4x4<f32>' },
        { name: 'currentViewProjection', type: 'mat4x4<f32>' },
        { name: 'previousViewProjection', type: 'mat4x4<f32>' },
        { name: 'anchorHigh', type: 'vec4<f32>' },
        { name: 'anchorLow', type: 'vec4<f32>' },
        { name: 'currentCameraHigh', type: 'vec4<f32>' },
        { name: 'currentCameraLow', type: 'vec4<f32>' },
        { name: 'previousCameraHigh', type: 'vec4<f32>' },
        { name: 'previousCameraLow', type: 'vec4<f32>' },
        { name: 'options', type: 'vec4<f32>' },
      ],
    });
    const size = packer.getLayout().blockSize;
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    this._assertAlive();
    const uniform = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        {
          binding: 0,
          visibility: 3,
          buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: size },
        },
      ],
    });
    this._assertAlive();
    const textures = await backend.bindGroupLayouts.getOrCreate({
      entries: Array.from({ length: 6 }, (_, binding) => ({
        binding,
        visibility: 2,
        texture: { sampleType: binding === 5 ? 'depth' : 'float', viewDimension: '2d' },
      })),
    });
    this._assertAlive();
    this._geometryLayout = await backend.pipelineLayouts.getOrCreate([empty, uniform, empty, empty]);
    this._assertAlive();
    this._debugLayout = await backend.pipelineLayouts.getOrCreate([empty, uniform, textures, empty]);
    this._assertAlive();
    this._geometryCompiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: empty, bindings: [] },
        { layout: uniform, bindings: [{ binding: 0, name: 'parameters', packer }] },
        { layout: empty, bindings: [] },
        { layout: empty, bindings: [] },
      ],
    });
    this._assertAlive();
    this._debugCompiler = await DrawBindingCompiler.create(backend, {
      groups: [
        { layout: empty, bindings: [] },
        { layout: uniform, bindings: [{ binding: 0, name: 'parameters', packer }] },
        {
          layout: textures,
          bindings: Array.from({ length: 6 }, (_, binding) => ({ binding, name: 'target' + binding })),
        },
        { layout: empty, bindings: [] },
      ],
    });
    this._assertAlive();
    this._pages = backend.createUniformPageSet({
      layout: uniform.layout,
      blockSize: size,
      pageSlots: 16,
      label: 'Material inspection parameters',
    });
    this._slot = this._pages.allocate();
    this._geometry = await this._geometryCompiler.prepare({
      uniforms: { parameters: { pages: this._pages, slot: this._slot, values: this._view.values } },
    });
    this._assertAlive();
    const vertices = new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]);
    this._vertex = backend.createBufferResource({
      size: vertices.byteLength,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
    backend.device.queue.writeBuffer(this._vertex, 0, vertices);
    for (const kind of ['forward', 'mrt', 'debug'] as const) {
      const inspection = kind === 'debug';
      const pipeline = await backend.pipelineCompiler.acquireRender({
        layout: inspection ? this._debugLayout : this._geometryLayout,
        vertex: {
          module: this._modules[inspection ? 3 : 0],
          entryPoint: 'vertexMain',
          buffers: [{ arrayStride: 8, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x2' }] }],
        },
        fragment: {
          module: this._modules[inspection ? 4 : kind === 'mrt' ? 2 : 1],
          entryPoint: 'fragmentMain',
          targets: (kind === 'mrt' ? this.gBuffer.layout.colorFormats : [backend.format]).map((format) => ({
            format,
          })),
        },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        ...(inspection
          ? {}
          : { depthStencil: { format: 'depth32float', depthWriteEnabled: true, depthCompare: 'greater' } }),
      });
      this._pipelines.push(pipeline);
      if (kind === 'forward') {
        this._forwardPipeline = pipeline;
      } else if (kind === 'mrt') {
        this._mrtPipeline = pipeline;
      } else {
        this._debugPipeline = pipeline;
      }
      this._assertAlive();
    }
    this._ready = true;
  }
  /**
   * @private Build the exact native attachment descriptors and retained logical write/read order once for an extent.
   */
  private _createRecord(snapshot: GBufferSnapshot, display: PreparedDrawBindings): TargetRecord {
    const output: PresentationAttachment = {
      view: undefined,
      loadOp: 'clear',
      storeOp: 'store',
      clearValue: { r: 0, g: 0, b: 0, a: 1 },
    };
    const forwardPass: GPURenderPassDescriptor = {
      colorAttachments: [output as GPURenderPassColorAttachment],
      depthStencilAttachment: snapshot.attachments.depthStencil,
    };
    const displayPass: GPURenderPassDescriptor = {
      colorAttachments: [output as GPURenderPassColorAttachment],
    };
    const forwardGraph = new FrameGraph();
    const presentation = forwardGraph.addResource({
      id: 'inspection.presentation',
      resourceType: 'texture',
      lifetime: 'presentation',
    });
    const depth = forwardGraph.addResource({
      id: 'inspection.depth',
      resourceType: 'texture',
      lifetime: 'persistent',
    });
    const forward = forwardGraph.addPass({
      name: scenePassDefinitions.forwardOpaque.label + ' inspection',
      attachments: {
        colors: [{ resource: presentation, loadOp: 'clear', storeOp: 'store' }],
        depthStencil: { resource: depth, depthLoadOp: 'clear', depthStoreOp: 'store' },
      },
    });
    const mrtGraph = new FrameGraph();
    const mrtPresentation = mrtGraph.addResource({
      id: 'inspection.presentation',
      resourceType: 'texture',
      lifetime: 'presentation',
    });
    const targets = snapshot.resources.map((resource) => mrtGraph.addResource(resource));
    const material = mrtGraph.addPass({
      name: scenePassDefinitions.gBuffer.label + ' inspection',
      attachments: {
        colors: targets.slice(0, 5).map((resource) => ({ resource, loadOp: 'clear', storeOp: 'store' })),
        depthStencil: { resource: targets[5]!, depthLoadOp: 'clear', depthStoreOp: 'store' },
      },
    });
    const inspection = mrtGraph.addPass({
      name: scenePassDefinitions.displayOutput.label + ' material inspection',
      reads: targets,
      attachments: { colors: [{ resource: mrtPresentation, loadOp: 'clear', storeOp: 'store' }] },
    });
    return {
      snapshot,
      display,
      forward: new FrameGraphExecutor(forwardGraph.compile(), [
        {
          pass: forward,
          /** Encode current forward presentation loan and clear it on either native exit. */ encode: (
            encoder,
            view
          ) => {
            output.view = view;
            try {
              this._draw(encoder, forwardPass, this._forwardPipeline!.pipeline!, this._geometry!);
            } finally {
              output.view = undefined;
            }
          },
        },
      ]),
      mrt: new FrameGraphExecutor(mrtGraph.compile(), [
        {
          pass: material,
          /** Write all five native outputs and native Reverse-Z depth. */ encode: (encoder) =>
            this._draw(encoder, snapshot.renderPass, this._mrtPipeline!.pipeline!, this._geometry!),
        },
        {
          pass: inspection,
          /** Sample those same actual outputs only after their native render pass ends. */ encode: (
            encoder,
            view
          ) => {
            output.view = view;
            try {
              this._draw(encoder, displayPass, this._debugPipeline!.pipeline!, display);
            } finally {
              output.view = undefined;
            }
          },
        },
      ]),
    };
  }
  /**
   * @private One necessary native pass,using prepared pipeline,bindings and immutable geometry.
   */
  private _draw(
    encoder: GPUCommandEncoder,
    descriptor: GPURenderPassDescriptor,
    pipeline: GPURenderPipeline,
    bindings: PreparedDrawBindings
  ): void {
    const pass = encoder.beginRenderPass(descriptor);
    try {
      pass.setPipeline(pipeline);
      bindings.setBindGroups(pass);
      pass.setVertexBuffer(0, this._vertex!);
      pass.draw(6);
    } finally {
      pass.end();
    }
  }
  /**
   * @private Release the actual reader lease before GBufferManager retires its parents.
   */
  private _releaseRecord(record: TargetRecord | undefined): void {
    if (record !== undefined) {
      this._debugCompiler?.release(record.display);
    }
  }
  /**
   * @private Real async native acquisition can outlive this owner/device; check at those boundaries only.
   */
  private _assertAlive(): void {
    if (this._destroyed || this._backend.destroyed || this._backend.deviceGeneration !== this._generation) {
      throw new Error('MRT inspection owner is destroyed or stale.');
    }
  }
}
