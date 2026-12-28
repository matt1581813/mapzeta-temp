import type { BoundingSphere, Matrix4 } from '@cesium/core';
import type { WebGPUBackend } from '../../gpu/WebGPUBackend.js';
import type { FrameView } from '../../pipeline/contracts/FrameView.js';
import type { ShaderModuleHandle } from '../../gpu/shaders/ShaderModuleHandle.js';
import type { PipelineHandle } from '../../gpu/shaders/PipelineHandle.js';
import { createShaderSource } from '../../gpu/shaders/ShaderSource.js';
import featureTransformMathCode from '../../gpu/shaderLibrary/featureTransformMath.wgsl';
import testBounds from './shaders/fullyOccluded.wgsl';
import indexedMasking from './shaders/cullPrimitives.wgsl';
import dynamicMasking from './shaders/cullDynamicPrimitives.wgsl';

export const DYNAMIC_PRIMITIVE_ROW_FLOATS = 24;

export interface OcclusionBatch {
  /** Double-sized indirect args buffer: [0..n*20) Main args, [n*20..2*n*20) Post args. */
  args: GPUBuffer;
  /** Main pass (History) primitive bounds buffer (`n * 32` bytes). */
  bounds: GPUBuffer;
  /** Post pass (Current) primitive bounds buffer (`n * 32` bytes). */
  postBounds: GPUBuffer;
  /** CPU staging rows for Pass 1 (History projection). */
  rows: Float32Array<ArrayBuffer>;
  /** CPU staging rows for Pass 2 (Current projection). */
  postRows: Float32Array<ArrayBuffer>;
  /** Lazy C3 Glass bounds buffer for rigid translucent draws (`n * 32` bytes). */
  glassBounds?: GPUBuffer;
  glassRows?: Float32Array<ArrayBuffer>;
  /** Lazy GPU-transformed glTF dynamic projection buffers (`n * 96` bytes each). */
  dynMainBuf?: GPUBuffer;
  dynPostBuf?: GPUBuffer;
  dynGlassBuf?: GPUBuffer;
  dynMainRows?: Float32Array<ArrayBuffer>;
  dynPostRows?: Float32Array<ArrayBuffer>;
  dynGlassRows?: Float32Array<ArrayBuffer>;
  /** Owned lazy buffers to release when the glTF model is destroyed. */
  ownedBuffers?: GPUBuffer[];
  mainGroups?: Map<GPUTextureView, GPUBindGroup>;
  postGroups?: Map<GPUTextureView, GPUBindGroup>;
  glassGroups?: Map<GPUTextureView, GPUBindGroup>;
  dynMainGroups?: Map<GPUTextureView, { readonly drawBounds: GPUBuffer; readonly group: GPUBindGroup }>;
  dynPostGroups?: Map<GPUTextureView, { readonly drawBounds: GPUBuffer; readonly group: GPUBindGroup }>;
  dynGlassGroups?: Map<GPUTextureView, { readonly drawBounds: GPUBuffer; readonly group: GPUBindGroup }>;
}

/**
 * Two-Pass Reverse-Z HZB primitive visibility classifier borrowing WebGPUBackend's shared HZB pyramids.
 * Owns zero HZB textures and zero reduction passes.
 */
export class OcclusionPass {
  private readonly _pipelines: PipelineHandle<GPUComputePipeline>[] = [];
  private readonly _modules: ShaderModuleHandle[] = [];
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

  private async _prepare(): Promise<void> {
    const b = this._backend;
    const visibility = GPUShaderStage.COMPUTE;
    const empty = await b.bindGroupLayouts.getOrCreate({ entries: [] });
    const group = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility, texture: { sampleType: 'unfilterable-float' } },
        { binding: 1, visibility, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility, buffer: { type: 'storage' } },
      ],
    });
    const dynGroup = await b.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility, texture: { sampleType: 'unfilterable-float' } },
        { binding: 1, visibility, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility, buffer: { type: 'storage' } },
        { binding: 3, visibility, buffer: { type: 'read-only-storage' } },
      ],
    });
    const layout = await b.pipelineLayouts.getOrCreate([group, empty, empty, empty]);
    const dynLayout = await b.pipelineLayouts.getOrCreate([dynGroup, empty, empty, empty]);
    const mod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'scene.occlusion.indexedPrimitives',
        stage: 'compute',
        entryPoints: ['maskPrimitivesMain', 'maskPrimitivesPost', 'maskPrimitivesGlass'],
        code: testBounds + indexedMasking,
      }),
    });
    this._modules.push(mod);
    const dynMod = await b.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'scene.occlusion.dynamicPrimitives',
        stage: 'compute',
        entryPoints: ['maskDynamicPrimitivesMain', 'maskDynamicPrimitivesPost', 'maskDynamicPrimitivesGlass'],
        code: `${featureTransformMathCode}\n${testBounds}\n${dynamicMasking}`,
      }),
    });
    this._modules.push(dynMod);
    try {
      this._pipelines.push(
        await b.pipelineCompiler.acquireCompute({
          layout,
          compute: { module: mod, entryPoint: 'maskPrimitivesMain' },
        }),
        await b.pipelineCompiler.acquireCompute({
          layout,
          compute: { module: mod, entryPoint: 'maskPrimitivesPost' },
        }),
        await b.pipelineCompiler.acquireCompute({
          layout,
          compute: { module: mod, entryPoint: 'maskPrimitivesGlass' },
        }),
        await b.pipelineCompiler.acquireCompute({
          layout: dynLayout,
          compute: { module: dynMod, entryPoint: 'maskDynamicPrimitivesMain' },
        }),
        await b.pipelineCompiler.acquireCompute({
          layout: dynLayout,
          compute: { module: dynMod, entryPoint: 'maskDynamicPrimitivesPost' },
        }),
        await b.pipelineCompiler.acquireCompute({
          layout: dynLayout,
          compute: { module: dynMod, entryPoint: 'maskDynamicPrimitivesGlass' },
        })
      );
    } catch (error) {
      for (const p of this._pipelines.splice(0)) {
        b.pipelineCompiler.release(p);
      }
      for (const m of this._modules.splice(0)) {
        b.shaderCompiler.release(m);
      }
      throw error;
    }
  }

  /**
   * Project an enclosing cube around `sphere` into clamped viewport UV + Reverse-Z closest depth.
   * Returns `closest = -1` when all 8 corners fall strictly outside a common frustum plane (culled),
   * and `closest = 1` when straddling the near plane or enclosing the camera (always kept in Main).
   */
  project(
    sphere: BoundingSphere,
    view: Pick<FrameView, 'relativeViewProjection' | 'positionWC'>,
    depthWidth: number,
    depthHeight: number,
    relVpOverride?: Matrix4,
    eyeOverride?: { readonly x: number; readonly y: number; readonly z: number }
  ): Float32Array<ArrayBuffer> {
    const out = this._projected;
    const m = relVpOverride ?? view.relativeViewProjection;
    const eye = eyeOverride ?? view.positionWC;
    const r = sphere.radius;
    const cx = sphere.center.x - eye.x;
    const cy = sphere.center.y - eye.y;
    const cz = sphere.center.z - eye.z;
    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let closest = 0;
    let outCodes = 63;
    let crossesNear = false;

    for (let i = 0; i < 8; i++) {
      const x = cx + (i & 1 ? r : -r);
      const y = cy + (i & 2 ? r : -r);
      const z = cz + (i & 4 ? r : -r);
      const clipX = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
      const clipY = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
      const d = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
      const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
      let code = 0;
      if (clipX < -w) {
        code |= 1;
      }
      if (clipX > w) {
        code |= 2;
      }
      if (clipY < -w) {
        code |= 4;
      }
      if (clipY > w) {
        code |= 8;
      }
      if (d < 0) {
        code |= 16;
      }
      if (d > w) {
        code |= 32;
      }
      outCodes &= code;
      if (w <= 0 || d >= w) {
        crossesNear = true;
        continue;
      }
      const invW = 1 / w;
      const u = 0.5 + 0.5 * clipX * invW;
      const v = 0.5 - 0.5 * clipY * invW;
      if (u < left) {
        left = u;
      }
      if (u > right) {
        right = u;
      }
      if (v < top) {
        top = v;
      }
      if (v > bottom) {
        bottom = v;
      }
      const ndcZ = d * invW;
      if (ndcZ > closest) {
        closest = ndcZ;
      }
    }

    if (outCodes !== 0) {
      out[0] = 0;
      out[1] = 0;
      out[2] = 0;
      out[3] = 0;
      out[4] = -1;
      return out;
    }
    if (crossesNear || !Number.isFinite(left)) {
      out[0] = 0;
      out[1] = 0;
      out[2] = 1;
      out[3] = 1;
      out[4] = 1;
      return out;
    }

    const gx = 1 / Math.max(1, depthWidth);
    const gy = 1 / Math.max(1, depthHeight);
    out[0] = Math.max(0, Math.min(1, left - gx));
    out[1] = Math.max(0, Math.min(1, top - gy));
    out[2] = Math.max(0, Math.min(1, right + gx));
    out[3] = Math.max(0, Math.min(1, bottom + gy));
    out[4] = closest + Math.max(1e-7, closest * 1e-5);
    return out;
  }

  /**
   * Project an exact local AABB `[min, max]` transformed by `worldMatrix` into clamped viewport UV + Reverse-Z closest depth.
   * Uses Float64 relative-to-eye translation to maintain sub-millimeter GIS precision at ECEF coordinates.
   */
  projectAabb(
    min: readonly [number, number, number],
    max: readonly [number, number, number],
    worldMatrix: Matrix4,
    view: Pick<FrameView, 'relativeViewProjection' | 'positionWC'>,
    depthWidth: number,
    depthHeight: number,
    relVpOverride?: Matrix4,
    eyeOverride?: { readonly x: number; readonly y: number; readonly z: number }
  ): Float32Array<ArrayBuffer> {
    const out = this._projected;
    const m = relVpOverride ?? view.relativeViewProjection;
    const eye = eyeOverride ?? view.positionWC;
    const ax = worldMatrix[12]! - eye.x;
    const ay = worldMatrix[13]! - eye.y;
    const az = worldMatrix[14]! - eye.z;
    const w0 = worldMatrix[0]!;
    const w1 = worldMatrix[1]!;
    const w2 = worldMatrix[2]!;
    const w4 = worldMatrix[4]!;
    const w5 = worldMatrix[5]!;
    const w6 = worldMatrix[6]!;
    const w8 = worldMatrix[8]!;
    const w9 = worldMatrix[9]!;
    const w10 = worldMatrix[10]!;

    let left = Infinity;
    let top = Infinity;
    let right = -Infinity;
    let bottom = -Infinity;
    let closest = 0;
    let outCodes = 63;
    let crossesNear = false;

    for (let i = 0; i < 8; i++) {
      const lx = i & 1 ? max[0] : min[0];
      const ly = i & 2 ? max[1] : min[1];
      const lz = i & 4 ? max[2] : min[2];
      const x = ax + w0 * lx + w4 * ly + w8 * lz;
      const y = ay + w1 * lx + w5 * ly + w9 * lz;
      const z = az + w2 * lx + w6 * ly + w10 * lz;
      const clipX = m[0]! * x + m[4]! * y + m[8]! * z + m[12]!;
      const clipY = m[1]! * x + m[5]! * y + m[9]! * z + m[13]!;
      const d = m[2]! * x + m[6]! * y + m[10]! * z + m[14]!;
      const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
      let code = 0;
      if (clipX < -w) {
        code |= 1;
      }
      if (clipX > w) {
        code |= 2;
      }
      if (clipY < -w) {
        code |= 4;
      }
      if (clipY > w) {
        code |= 8;
      }
      if (d < 0) {
        code |= 16;
      }
      if (d > w) {
        code |= 32;
      }
      outCodes &= code;
      if (w <= 0 || d >= w) {
        crossesNear = true;
        continue;
      }
      const invW = 1 / w;
      const u = 0.5 + 0.5 * clipX * invW;
      const v = 0.5 - 0.5 * clipY * invW;
      if (u < left) {
        left = u;
      }
      if (u > right) {
        right = u;
      }
      if (v < top) {
        top = v;
      }
      if (v > bottom) {
        bottom = v;
      }
      const ndcZ = d * invW;
      if (ndcZ > closest) {
        closest = ndcZ;
      }
    }

    if (outCodes !== 0) {
      out[0] = 0;
      out[1] = 0;
      out[2] = 0;
      out[3] = 0;
      out[4] = -1;
      return out;
    }
    if (crossesNear || !Number.isFinite(left)) {
      out[0] = 0;
      out[1] = 0;
      out[2] = 1;
      out[3] = 1;
      out[4] = 1;
      return out;
    }

    const gx = 1 / Math.max(1, depthWidth);
    const gy = 1 / Math.max(1, depthHeight);
    out[0] = Math.max(0, Math.min(1, left - gx));
    out[1] = Math.max(0, Math.min(1, top - gy));
    out[2] = Math.max(0, Math.min(1, right + gx));
    out[3] = Math.max(0, Math.min(1, bottom + gy));
    out[4] = closest + Math.max(1e-7, closest * 1e-5);
    return out;
  }

  /** Pass 1 (Main): classify primitives against shared History HZB into Main vs Post Recovery. */
  maskPrimitivesMain(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    rows: Float32Array<ArrayBuffer>
  ): void {
    const pipeline = this._pipelines[0]!.pipeline!;
    let groups = batch.mainGroups;
    if (groups === undefined) {
      groups = new Map();
      batch.mainGroups = groups;
    }
    let group = groups.get(pyramidView);
    if (group === undefined) {
      if (groups.size >= 4) {
        groups.clear();
      }
      group = this._backend.device.createBindGroup({
        label: 'occlusion.primitives.main',
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: pyramidView },
          { binding: 1, resource: { buffer: batch.bounds } },
          { binding: 2, resource: { buffer: batch.args } },
        ],
      });
      groups.set(pyramidView, group);
    }
    this._backend.device.queue.writeBuffer(batch.bounds, 0, rows);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(rows.length / (8 * 64)));
  }

  /** Pass 2 (Post Recovery): re-test History-occluded primitives against shared Current HZB (H1). */
  maskPrimitivesPost(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    postRows: Float32Array<ArrayBuffer>
  ): void {
    const pipeline = this._pipelines[1]!.pipeline!;
    let groups = batch.postGroups;
    if (groups === undefined) {
      groups = new Map();
      batch.postGroups = groups;
    }
    let group = groups.get(pyramidView);
    if (group === undefined) {
      if (groups.size >= 4) {
        groups.clear();
      }
      group = this._backend.device.createBindGroup({
        label: 'occlusion.primitives.post',
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: pyramidView },
          { binding: 1, resource: { buffer: batch.postBounds } },
          { binding: 2, resource: { buffer: batch.args } },
        ],
      });
      groups.set(pyramidView, group);
    }
    this._backend.device.queue.writeBuffer(batch.postBounds, 0, postRows);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(postRows.length / (8 * 64)));
  }

  /** Phase C3 (Rigid Glass): test rigid translucent glTF draws against Final HZB (H2). */
  maskPrimitivesGlass(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    glassRows: Float32Array<ArrayBuffer>
  ): void {
    const pipeline = this._pipelines[2]!.pipeline!;
    if (batch.glassBounds === undefined) {
      batch.glassBounds = this._backend.createBufferResource({
        label: 'glTF primitive glass screen bounds',
        size: glassRows.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      (batch.ownedBuffers ??= []).push(batch.glassBounds);
    }
    let groups = batch.glassGroups;
    if (groups === undefined) {
      groups = new Map();
      batch.glassGroups = groups;
    }
    let group = groups.get(pyramidView);
    if (group === undefined) {
      if (groups.size >= 4) {
        groups.clear();
      }
      group = this._backend.device.createBindGroup({
        label: 'occlusion.primitives.glass',
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: pyramidView },
          { binding: 1, resource: { buffer: batch.glassBounds } },
          { binding: 2, resource: { buffer: batch.args } },
        ],
      });
      groups.set(pyramidView, group);
    }
    this._backend.device.queue.writeBuffer(batch.glassBounds, 0, glassRows);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(glassRows.length / (8 * 64)));
  }

  /**
   * Pack one GPU-transformed glTF draw's Float64-relative clip projection basis (origin + col0..col2)
   * so `cullDynamicPrimitives.wgsl` projects the GPU-reduced local AABB directly in clip space.
   */
  packDynamicRow(
    outFloats: Float32Array<ArrayBuffer>,
    outWords: Uint32Array<ArrayBuffer>,
    drawIdx: number,
    relVp: Matrix4,
    eye: { readonly x: number; readonly y: number; readonly z: number },
    world: Matrix4,
    depthWidth: number,
    depthHeight: number,
    indexCount: number,
    firstIndex: number,
    flags: number,
    boundsWordOffset: number
  ): void {
    const at = drawIdx * DYNAMIC_PRIMITIVE_ROW_FLOATS;
    if (indexCount === 0) {
      outWords[at + 16] = 0;
      outWords[at + 17] = firstIndex >>> 0;
      outWords[at + 18] = 0;
      outWords[at + 19] = 0;
      return;
    }
    const ax = world[12]! - eye.x;
    const ay = world[13]! - eye.y;
    const az = world[14]! - eye.z;
    // origin = relVp * [ax, ay, az, 1]
    outFloats[at] = relVp[0]! * ax + relVp[4]! * ay + relVp[8]! * az + relVp[12]!;
    outFloats[at + 1] = relVp[1]! * ax + relVp[5]! * ay + relVp[9]! * az + relVp[13]!;
    outFloats[at + 2] = relVp[2]! * ax + relVp[6]! * ay + relVp[10]! * az + relVp[14]!;
    outFloats[at + 3] = relVp[3]! * ax + relVp[7]! * ay + relVp[11]! * az + relVp[15]!;
    // col0 = relVp * [w0, w1, w2, 0]
    const c0x = world[0]!;
    const c0y = world[1]!;
    const c0z = world[2]!;
    outFloats[at + 4] = relVp[0]! * c0x + relVp[4]! * c0y + relVp[8]! * c0z;
    outFloats[at + 5] = relVp[1]! * c0x + relVp[5]! * c0y + relVp[9]! * c0z;
    outFloats[at + 6] = relVp[2]! * c0x + relVp[6]! * c0y + relVp[10]! * c0z;
    outFloats[at + 7] = relVp[3]! * c0x + relVp[7]! * c0y + relVp[11]! * c0z;
    // col1 = relVp * [w4, w5, w6, 0]
    const c1x = world[4]!;
    const c1y = world[5]!;
    const c1z = world[6]!;
    outFloats[at + 8] = relVp[0]! * c1x + relVp[4]! * c1y + relVp[8]! * c1z;
    outFloats[at + 9] = relVp[1]! * c1x + relVp[5]! * c1y + relVp[9]! * c1z;
    outFloats[at + 10] = relVp[2]! * c1x + relVp[6]! * c1y + relVp[10]! * c1z;
    outFloats[at + 11] = relVp[3]! * c1x + relVp[7]! * c1y + relVp[11]! * c1z;
    // col2 = relVp * [w8, w9, w10, 0]
    const c2x = world[8]!;
    const c2y = world[9]!;
    const c2z = world[10]!;
    outFloats[at + 12] = relVp[0]! * c2x + relVp[4]! * c2y + relVp[8]! * c2z;
    outFloats[at + 13] = relVp[1]! * c2x + relVp[5]! * c2y + relVp[9]! * c2z;
    outFloats[at + 14] = relVp[2]! * c2x + relVp[6]! * c2y + relVp[10]! * c2z;
    outFloats[at + 15] = relVp[3]! * c2x + relVp[7]! * c2y + relVp[11]! * c2z;
    outWords[at + 16] = indexCount >>> 0;
    outWords[at + 17] = firstIndex >>> 0;
    outWords[at + 18] = flags >>> 0;
    outWords[at + 19] = boundsWordOffset >>> 0;
    outFloats[at + 20] = 1 / Math.max(1, depthWidth);
    outFloats[at + 21] = 1 / Math.max(1, depthHeight);
    outFloats[at + 22] = 0;
    outFloats[at + 23] = 0;
  }

  /** Pass 1 (Main) for GPU-transformed glTF draws reading GPU-reduced local AABBs. */
  maskDynamicPrimitivesMain(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    drawBoundsBuffer: GPUBuffer,
    rows: Float32Array<ArrayBuffer>
  ): void {
    this._dispatchDynamic(pass, 3, 'occlusion.dynPrimitives.main', pyramidView, batch, 'main', drawBoundsBuffer, rows);
  }

  /** Pass 2 (Post Recovery) for GPU-transformed glTF draws against Current HZB (H1). */
  maskDynamicPrimitivesPost(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    drawBoundsBuffer: GPUBuffer,
    rows: Float32Array<ArrayBuffer>
  ): void {
    this._dispatchDynamic(pass, 4, 'occlusion.dynPrimitives.post', pyramidView, batch, 'post', drawBoundsBuffer, rows);
  }

  /** Phase C3 (Glass) for GPU-transformed translucent glTF draws against Final HZB (H2). */
  maskDynamicPrimitivesGlass(
    pass: GPUComputePassEncoder,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    drawBoundsBuffer: GPUBuffer,
    rows: Float32Array<ArrayBuffer>
  ): void {
    this._dispatchDynamic(pass, 5, 'occlusion.dynPrimitives.glass', pyramidView, batch, 'glass', drawBoundsBuffer, rows);
  }

  private _dispatchDynamic(
    pass: GPUComputePassEncoder,
    pipelineIndex: 3 | 4 | 5,
    label: string,
    pyramidView: GPUTextureView,
    batch: OcclusionBatch,
    kind: 'main' | 'post' | 'glass',
    drawBoundsBuffer: GPUBuffer,
    rows: Float32Array<ArrayBuffer>
  ): void {
    const pipeline = this._pipelines[pipelineIndex]!.pipeline!;
    let inputBuf = kind === 'main' ? batch.dynMainBuf : kind === 'post' ? batch.dynPostBuf : batch.dynGlassBuf;
    if (inputBuf === undefined) {
      inputBuf = this._backend.createBufferResource({
        label: `glTF dynamic primitive ${kind} bounds`,
        size: rows.byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      if (kind === 'main') {
        batch.dynMainBuf = inputBuf;
      } else if (kind === 'post') {
        batch.dynPostBuf = inputBuf;
      } else {
        batch.dynGlassBuf = inputBuf;
      }
      (batch.ownedBuffers ??= []).push(inputBuf);
    }
    let groups =
      kind === 'main' ? batch.dynMainGroups : kind === 'post' ? batch.dynPostGroups : batch.dynGlassGroups;
    if (groups === undefined) {
      groups = new Map();
      if (kind === 'main') {
        batch.dynMainGroups = groups;
      } else if (kind === 'post') {
        batch.dynPostGroups = groups;
      } else {
        batch.dynGlassGroups = groups;
      }
    }
    let cached = groups.get(pyramidView);
    if (cached === undefined || cached.drawBounds !== drawBoundsBuffer) {
      if (groups.size >= 4) {
        groups.clear();
      }
      const group = this._backend.device.createBindGroup({
        label,
        layout: pipeline.getBindGroupLayout(0),
        entries: [
          { binding: 0, resource: pyramidView },
          { binding: 1, resource: { buffer: inputBuf } },
          { binding: 2, resource: { buffer: batch.args } },
          { binding: 3, resource: { buffer: drawBoundsBuffer } },
        ],
      });
      cached = { drawBounds: drawBoundsBuffer, group };
      groups.set(pyramidView, cached);
    }
    this._backend.device.queue.writeBuffer(inputBuf, 0, rows);
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, cached.group);
    pass.dispatchWorkgroups(Math.ceil(rows.length / (DYNAMIC_PRIMITIVE_ROW_FLOATS * 64)));
  }

  releaseBatch(batch: OcclusionBatch | undefined): void {
    if (batch?.ownedBuffers === undefined) {
      return;
    }
    for (const buf of batch.ownedBuffers) {
      this._backend.releaseBufferResource(buf);
    }
    batch.ownedBuffers.length = 0;
  }

  releaseScreen(): void {
    /* Shared HZB textures are owned exclusively by WebGPUBackend. */
  }

  destroy(): void {
    for (const p of this._pipelines) {
      this._backend.pipelineCompiler.release(p);
    }
    for (const m of this._modules) {
      this._backend.shaderCompiler.release(m);
    }
  }
}
