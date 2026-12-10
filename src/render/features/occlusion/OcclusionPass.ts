import boxProjection from '../virtualGeometry/shaders/nativeOcclusionBox.wgsl';
import classifyPages from '../virtualGeometry/shaders/nativePageOcclusion.wgsl';
import parentBindings from '../virtualGeometry/shaders/nativeParentBindings.wgsl';
import parentCandidates from '../virtualGeometry/shaders/nativeParentCandidates.wgsl';
import recoveryQueue from '../virtualGeometry/shaders/nativeBuildRecoveryQueue.wgsl';
import recoverCandidates from '../virtualGeometry/shaders/nativeRecoverCandidates.wgsl';
import parentCut from '../virtualGeometry/shaders/nativeParentCut.wgsl';
import { Cartesian3, Matrix4, type BoundingSphere } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import { scenePassDefinitions } from '../../pipeline/scenePassDefinitions.js';
import type { SceneDepthSnapshot } from '../../pipeline/contracts/SceneDepth.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import compact from '../virtualGeometry/shaders/nativeClusterCompact.wgsl';
import deferredSlots from '../virtualGeometry/shaders/nativeDeferredSlots.wgsl';
import triangleBounds from '../virtualGeometry/shaders/nativeClusterBounds.wgsl';
import clusterFilter from '../virtualGeometry/shaders/nativeClusterOcclusion.wgsl';
import highLow from '../../gpu/shaderLibrary/translateHighLowRelativeToEye.wgsl';
import reduction from './shaders/reduceDepth.wgsl';
import masking from './shaders/cullIndirect.wgsl';
import testBounds from './shaders/fullyOccluded.wgsl';
import indexedMasking from './shaders/cullPrimitives.wgsl';

interface Level {
  group: GPUBindGroup;
  x: number;
  y: number;
}
export interface OcclusionBatch {
  args: GPUBuffer;
  bounds: GPUBuffer;
  group?: GPUBindGroup;
  pyramid?: GPUTextureView;
}

/** One current-frame pyramid shared by every participating batch in the Scene Worker. */
export class OcclusionPass {
  private readonly _pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private readonly _modules: ShaderModuleHandle[] = [];
  private readonly _levels: Level[] = [];
  private _source: SceneDepthSnapshot | undefined;
  private _texture: GPUTexture | undefined;
  private _pyramid: GPUTextureView | undefined;
  private _clusterPrograms: Promise<void> | undefined;
  private readonly _submittedView = new Matrix4();
  private readonly _submittedEye = new Cartesian3();
  private _hasPredictionHistory = false;
  private _predicted = false;
  private _built = false;
  pyramidSerial = -1;
  historyValid = false;
  private readonly _projected = new Float32Array(8);

  private constructor(private readonly _backend: WebGPUBackend) {}

  static async create(backend: WebGPUBackend): Promise<OcclusionPass> {
    const stage = new OcclusionPass(backend);
    try {
      await stage._prepare();
      return stage;
    } catch (error) {
      stage.destroy();
      throw error;
    }
  }

  /** Ordinary glTF and glass do not compile Nanite's cluster programs on first use. */
  prepareClusterPrograms(): Promise<void> {
    return (this._clusterPrograms ??= this._prepare(true).catch((error) => {
      this._clusterPrograms = undefined;
      throw error;
    }));
  }

  private async _prepare(clusters = false): Promise<void> {
    const b = this._backend;
    const visibility = GPUShaderStage.COMPUTE;
    const sampled = (sampleType: GPUTextureSampleType): GPUBindGroupLayoutEntry => ({
      binding: 0,
      visibility,
      texture: { sampleType },
    });
    const output: GPUBindGroupLayoutEntry = {
      binding: 1,
      visibility,
      storageTexture: { format: 'r32float', access: 'write-only' },
    };
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const buffers = (types: GPUBufferBindingType[], first = 0): GPUBindGroupLayoutEntry[] =>
      types.map((type, i) => ({ binding: first + i, visibility, buffer: { type } }));
    const clusterLists = (recovery: boolean, classified: boolean) => ({
      id: (recovery ? 'nativeRecovery' : 'nativeMain') + (classified ? 'Classified' : ''),
      entry: 'compactClusters',
      code:
        `const recovery = ${recovery};\nconst classified = ${classified};\n` +
        highLow +
        testBounds +
        boxProjection +
        clusterFilter +
        deferredSlots +
        compact,
      entries: [
        sampled('unfilterable-float'),
        ...buffers(
          [
            'read-only-storage',
            'read-only-storage',
            'read-only-storage',
            'read-only-storage',
            'read-only-storage',
            'storage',
            'storage',
            'uniform',
            'uniform',
            'storage',
          ],
          1
        ),
      ],
    });
    const variants = !clusters
      ? [
          { id: 'depth', entry: 'reduceDepth', code: reduction, entries: [sampled('depth'), output] },
          {
            id: 'mip',
            entry: 'reduceDepth',
            code: reduction
              .replace('/*SOURCE_TYPE*/texture_depth_2d', 'texture_2d<f32>')
              .replace('/*SOURCE_CHANNEL*/', '.x'),
            entries: [sampled('unfilterable-float'), output],
          },
          {
            id: 'draws',
            entry: 'maskDraws',
            code: testBounds + masking,
            entries: [
              sampled('unfilterable-float'),
              { binding: 1, visibility, buffer: { type: 'uniform' } },
              { binding: 2, visibility, buffer: { type: 'read-only-storage' } },
              { binding: 3, visibility, buffer: { type: 'storage' } },
            ] satisfies GPUBindGroupLayoutEntry[],
          },
          {
            id: 'indexedPrimitives',
            entry: 'maskPrimitives',
            code: testBounds + indexedMasking,
            entries: [
              sampled('unfilterable-float'),
              { binding: 1, visibility, buffer: { type: 'read-only-storage' } },
              { binding: 2, visibility, buffer: { type: 'storage' } },
            ] satisfies GPUBindGroupLayoutEntry[],
          },
        ]
      : [
          {
            id: 'nativeBounds',
            entry: 'buildClusterBounds',
            code: triangleBounds,
            entries: buffers([
              'read-only-storage',
              'read-only-storage',
              'read-only-storage',
              'read-only-storage',
              'storage',
              'uniform',
              'read-only-storage',
            ]),
          },
          clusterLists(true, false),
          clusterLists(false, false),
          {
            id: 'nativePageVisibility',
            entry: 'classifyPages',
            code: highLow + testBounds + boxProjection + classifyPages,
            entries: [
              sampled('unfilterable-float'),
              ...buffers(['storage', 'read-only-storage', 'read-only-storage', 'uniform'], 1),
            ],
          },
          ...[false, true].map((recovery) => ({
            id: recovery ? 'nativeParentRecovery' : 'nativeParentMain',
            entry: recovery ? 'recoverCandidates' : 'visitParent',
            code:
              highLow +
              testBounds +
              boxProjection +
              parentBindings +
              (recovery ? recoverCandidates : parentCandidates),
            entries: [
              sampled('unfilterable-float'),
              ...buffers(
                [
                  'storage',
                  'read-only-storage',
                  'read-only-storage',
                  'uniform',
                  'read-only-storage',
                  'uniform',
                  recovery ? 'read-only-storage' : 'storage',
                ],
                1
              ),
            ],
          })),
          clusterLists(false, true),
          clusterLists(true, true),
          {
            id: 'nativeParentCut',
            entry: 'markSelectedParents',
            code: parentCut,
            entries: buffers(['storage', 'read-only-storage', 'uniform']),
          },
          {
            id: 'nativeRecovery.finishQueue',
            entry: 'finishQueue',
            code: recoveryQueue,
            entries: buffers(['storage', 'storage']),
          },
        ];
    const initialPipelines = this._pipelines.length;
    const initialModules = this._modules.length;
    try {
      for (const v of variants) {
        const group = await b.bindGroupLayouts.getOrCreate({ entries: v.entries });
        const layout = await b.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
        const module = await b.shaderCompiler.acquireModule({
          source: await createShaderSource({
            id: 'scene.occlusion.' + v.id,
            stage: 'compute',
            entryPoints: [v.entry],
            code: v.code,
          }),
        });
        this._modules.push(module);
        this._pipelines.push(
          await b.pipelineCompiler.acquireCompute({ layout, compute: { module, entryPoint: v.entry } })
        );
      }
    } catch (error) {
      for (const pipeline of this._pipelines.splice(initialPipelines)) {
        b.pipelineCompiler.release(pipeline);
      }
      for (const module of this._modules.splice(initialModules)) {
        b.shaderCompiler.release(module);
      }
      throw error;
    }
  }

  /** The previous pyramid predicts main-pass visibility. Fresh textures start at Reverse-Z far depth. */
  beginPrediction(
    encoder: GPUCommandEncoder,
    depth: SceneDepthSnapshot,
    view: FrameView
  ): GPUComputePassEncoder {
    if (this._source !== depth) {
      this._resize(depth);
    }
    // UE's ordinary view-state reset uses 75 degrees or 10,000 cm of displacement.
    this.historyValid =
      this._hasPredictionHistory &&
      Cartesian3.distanceSquared(view.positionWC, this._submittedEye) <= 100 * 100;
    for (let axis = 0; this.historyValid && axis < 3; axis++) {
      const a = view.viewMatrix;
      const b = this._submittedView;
      const dot = a[axis]! * b[axis]! + a[axis + 4]! * b[axis + 4]! + a[axis + 8]! * b[axis + 8]!;
      this.historyValid = dot >= 0.25881904510252074;
    }
    this._predicted = true;
    return encoder.beginComputePass({ label: 'Nanite historical HZB classification' });
  }

  /** Advance the view only if the matching pyramid actually reached the device queue. */
  settlePrediction(submitted: boolean, view: FrameView | undefined, reused = false): void {
    if (submitted) {
      this._hasPredictionHistory = this._predicted || (reused && this._hasPredictionHistory);
      if (this._built && view) {
        this.pyramidSerial = this._backend.frameSubmissionSerial;
        Matrix4.clone(view.viewMatrix, this._submittedView);
        Cartesian3.clone(view.positionWC, this._submittedEye);
      }
    }
    this._predicted = false;
    this._built = false;
  }

  /** Rebuild numeric depth every frame; views and bindings last for the attachment generation. */
  begin(encoder: GPUCommandEncoder, depth: SceneDepthSnapshot): GPUComputePassEncoder {
    if (this._source !== depth) {
      this._resize(depth);
    }
    const pass = encoder.beginComputePass({ label: scenePassDefinitions.occlusion.label });
    this._built = true;
    for (let i = 0; i < this._levels.length; i++) {
      const level = this._levels[i]!;
      if (i < 2) {
        pass.setPipeline(this._pipelines[i]!.pipeline!);
      }
      pass.setBindGroup(0, level.group);
      pass.dispatchWorkgroups(level.x, level.y);
    }
    return pass;
  }

  private _resize(depth: SceneDepthSnapshot): void {
    this.releaseScreen();
    const b = this._backend;
    let width = Math.max(1, Math.floor(depth.width / 4));
    let height = Math.max(1, Math.floor(depth.height / 4));
    const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height)));
    const texture = b.createTextureResource({
      label: 'Opaque Reverse-Z minima',
      size: [width, height],
      mipLevelCount,
      format: 'r32float',
      usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING,
    });
    this._texture = texture;
    this._pyramid = b.createTextureView(texture);
    let input = depth.view;
    for (let mip = 0; mip < mipLevelCount; mip++) {
      const output = b.getTextureMipView(texture, mip);
      const group = b.device.createBindGroup({
        layout: this._pipelines[Math.min(mip, 1)]!.pipeline!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: input },
          { binding: 1, resource: output },
        ],
      });
      this._levels.push({ group, x: Math.ceil(width / 8), y: Math.ceil(height / 8) });
      input = output;
      width = Math.max(1, width >> 1);
      height = Math.max(1, height >> 1);
    }
    this._source = depth;
  }

  /** Borrowed raster-space bounds. The eight corners of the enclosing cube conservatively bound the projected sphere. */
  project(sphere: BoundingSphere, view: FrameView): Float32Array<ArrayBuffer> {
    const out = this._projected;
    const m = view.relativeViewProjection;
    const r = sphere.radius;
    const cx = sphere.center.x - view.positionWC.x;
    const cy = sphere.center.y - view.positionWC.y;
    const cz = sphere.center.z - view.positionWC.z;
    let left = 1;
    let top = 1;
    let right = 0;
    let bottom = 0;
    let closest = 0;
    for (let i = 0; i < 8; i++) {
      const x = cx + (i & 1 ? r : -r);
      const y = cy + (i & 2 ? r : -r);
      const z = cz + (i & 4 ? r : -r);
      const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
      const d = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
      if (w <= 0 || d >= w) {
        out[4] = 1;
        return out;
      }
      const u = 0.5 + (0.5 * (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!)) / w;
      const v = 0.5 - (0.5 * (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!)) / w;
      left = Math.min(left, u);
      right = Math.max(right, u);
      top = Math.min(top, v);
      bottom = Math.max(bottom, v);
      closest = Math.max(closest, d / w);
    }
    // Expand towards visibility for raster rounding, including equality at a coplanar surface.
    out[0] = left - 1 / this._source!.width;
    out[1] = top - 1 / this._source!.height;
    out[2] = right + 1 / this._source!.width;
    out[3] = bottom + 1 / this._source!.height;
    out[4] = closest + Math.max(1e-7, closest * 1e-5);
    return out;
  }

  mask(
    pass: GPUComputePassEncoder,
    source: GPUBuffer,
    batch: OcclusionBatch,
    projected: Float32Array<ArrayBuffer>
  ): void {
    const b = this._backend;
    if (batch.pyramid !== this._pyramid) {
      batch.group = b.device.createBindGroup({
        layout: this._pipelines[2]!.pipeline!.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this._pyramid! },
          { binding: 1, resource: { buffer: batch.bounds } },
          { binding: 2, resource: { buffer: source } },
          { binding: 3, resource: { buffer: batch.args } },
        ],
      });
      batch.pyramid = this._pyramid!;
    }
    pass.setPipeline(this._pipelines[2]!.pipeline!);
    b.device.queue.writeBuffer(batch.bounds, 0, projected);
    pass.setBindGroup(0, batch.group!);
    pass.dispatchWorkgroups(1);
  }

  maskPrimitives(pass: GPUComputePassEncoder, batch: OcclusionBatch, rows: Float32Array<ArrayBuffer>): void {
    const pipeline = this._pipelines[3]!.pipeline!;
    if (batch.pyramid !== this._pyramid) {
      batch.group = this._backend.device.createBindGroup({
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: this._pyramid! },
          { binding: 1, resource: { buffer: batch.bounds } },
          { binding: 2, resource: { buffer: batch.args } },
        ],
      });
      batch.pyramid = this._pyramid!;
    }
    this._backend.device.queue.writeBuffer(batch.bounds, 0, rows);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, batch.group!);
    pass.dispatchWorkgroups(Math.ceil(rows.length / (8 * 64)));
  }

  get pageVisibilityPipeline(): GPUComputePipeline {
    return this._pipelines[7]!.pipeline!;
  }
  parentCandidatePipeline(recovery: boolean): GPUComputePipeline {
    return this._pipelines[recovery ? 9 : 8]!.pipeline!;
  }
  classifiedListPipeline(recovery: boolean): GPUComputePipeline {
    return this._pipelines[recovery ? 11 : 10]!.pipeline!;
  }
  get finishRecoveryQueuePipeline(): GPUComputePipeline {
    return this._pipelines[13]!.pipeline!;
  }
  get parentCutPipeline(): GPUComputePipeline {
    return this._pipelines[12]!.pipeline!;
  }
  get clusterBoundsPipeline(): GPUComputePipeline {
    return this._pipelines[4]!.pipeline!;
  }
  get clusterFilterPipeline(): GPUComputePipeline {
    return this._pipelines[5]!.pipeline!;
  }
  get clusterMainPipeline(): GPUComputePipeline {
    return this._pipelines[6]!.pipeline!;
  }
  get pyramidView(): GPUTextureView {
    return this._pyramid!;
  }

  releaseScreen(): void {
    this._hasPredictionHistory = false;
    if (this._texture) {
      this._backend.releaseTextureResource(this._texture);
    }
    this._texture = undefined;
    this._pyramid = undefined;
    this._source = undefined;
    this._levels.length = 0;
  }

  destroy(): void {
    this.releaseScreen();
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }
}
