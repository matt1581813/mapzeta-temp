import type { Matrix4 } from '@cesium/core';
import type { NormalizedModelExplodeOptions } from '../../../../shared/protocol/ModelStyleProtocol.js';
import type { WebGPUBackend } from '../../../gpu/WebGPUBackend.js';
import type { GpuBufferManager, ManagedBufferBacking } from '../../../gpu/buffers/GpuBufferManager.js';
import { encodePositionHighLow } from '../../../gpu/coordinates/encodePositionHighLow.js';
import type { BindGroupLayoutRecord } from '../../../gpu/shaders/BindGroupLayoutCache.js';
import type { PipelineHandle } from '../../../gpu/shaders/PipelineHandle.js';
import type { ShaderModuleHandle } from '../../../gpu/shaders/ShaderModuleHandle.js';
import { createShaderSource } from '../../../gpu/shaders/ShaderSource.js';
import { explodeModeIndex } from '../../featureTransform/CustomTransformProgramController.js';
import type { NaniteInstanceHandle, NaniteSceneTable } from './NaniteSceneTable.js';
import featureTransformMathCode from '../../../gpu/shaderLibrary/featureTransformMath.wgsl';
import pcgHashCode from '../../../gpu/shaderLibrary/pcgHash.wgsl';
import instanceExplodeCode from './shaders/naniteInstanceExplode.wgsl';

const UNIFORM_BYTES = 256;
const UNIFORM_DATA_WORDS = 16; // 4 x vec4 = 64 B
const BASE_FLOATS_PER_INSTANCE = 28; // 7 x vec4f = 112 B

export interface InstanceExplodeItemInput {
  readonly handle: NaniteInstanceHandle;
  readonly modelMatrix: Matrix4;
  readonly featureLocalId: number;
}

interface ExplodeTileBufferState {
  readonly modelId: number;
  readonly handles: readonly NaniteInstanceHandle[];
  readonly tileOriginEcef: readonly [number, number, number];
  readonly baseDataBacking: ManagedBufferBacking;
  readonly activeIdxBacking: ManagedBufferBacking;
  readonly activeIdxCpu: Uint32Array<ArrayBuffer>;
  readonly uniformBacking: ManagedBufferBacking;
  readonly uniformBytes: ArrayBuffer;
  readonly uniformWords: Uint32Array;
  readonly uniformFloats: Float32Array;
  lastActiveRevision: number;
  lastBindingRevision: number;
  lastInstanceWriteSerial: number;
  lastTransformBase: number;
  lastParamsSignature: string;
  cachedBindGroup: GPUBindGroup | undefined;
  cachedCullBuf: GPUBuffer | undefined;
  cachedInstBuf: GPUBuffer | undefined;
  cachedLinBuf: GPUBuffer | undefined;
}

/**
 * Pure-GPU compute pass exploding shared-mesh (`FeatureScope::Instance`) Nanite instances
 * directly into `NaniteSceneTable`'s GPU buffers right before `NaniteTransformUpdater`.
 * Zero per-frame CPU matrix work, rigid multi-material grouping by `featureLocalId`, and
 * exact parity with `naniteFeatureTransformCompute.wgsl` (radial/layered/spiral + spin + scale).
 */
export class NaniteInstanceExplodePass {
  private readonly _tiles = new Map<number, ExplodeTileBufferState>();
  private _totalExplodingInstances = 0;
  private _destroyed = false;

  private constructor(
    private readonly _backend: WebGPUBackend,
    private readonly _manager: GpuBufferManager,
    private readonly _layout: BindGroupLayoutRecord,
    private readonly _module: ShaderModuleHandle,
    private readonly _pipeline: PipelineHandle<GPUComputePipeline>
  ) {}

  static async create(backend: WebGPUBackend): Promise<NaniteInstanceExplodePass> {
    const manager = backend.buffers;
    if (manager === undefined) {
      throw new Error('NaniteInstanceExplodePass requires an initialized Backend buffer manager.');
    }
    const layout = await backend.bindGroupLayouts.getOrCreate({
      entries: [
        { binding: 0, visibility: 4, buffer: { type: 'uniform', minBindingSize: UNIFORM_DATA_WORDS * 4 } },
        { binding: 1, visibility: 4, buffer: { type: 'read-only-storage' } },
        { binding: 2, visibility: 4, buffer: { type: 'read-only-storage' } },
        { binding: 3, visibility: 4, buffer: { type: 'storage' } },
        { binding: 4, visibility: 4, buffer: { type: 'storage' } },
        { binding: 5, visibility: 4, buffer: { type: 'storage' } },
      ],
    });
    const empty = await backend.bindGroupLayouts.getOrCreate({ entries: [] });
    const pipelineLayout = await backend.pipelineLayouts.getOrCreate([layout, empty, empty, empty]);
    const module = await backend.shaderCompiler.acquireModule({
      source: await createShaderSource({
        id: 'naniteUnified.instanceExplode',
        stage: 'compute',
        entryPoints: ['computeInstancedExplode'],
        code: `${pcgHashCode}\n${featureTransformMathCode}\n${instanceExplodeCode}`,
      }),
    });
    let pipeline: PipelineHandle<GPUComputePipeline>;
    try {
      pipeline = await backend.pipelineCompiler.acquireCompute({
        layout: pipelineLayout,
        compute: { module, entryPoint: 'computeInstancedExplode' },
      });
    } catch (error) {
      backend.shaderCompiler.release(module);
      throw error;
    }
    return new NaniteInstanceExplodePass(backend, manager, layout, module, pipeline);
  }

  get activeTileCount(): number {
    return this._tiles.size;
  }

  get totalExplodingInstances(): number {
    return this._totalExplodingInstances;
  }

  hasTile(modelId: number): boolean {
    return this._tiles.has(modelId);
  }

  /**
   * Build and upload compact static base pose + multi-material joint world centroids for one model.
   * Called once when explode activates on an instanced tile; subsequent frame updates cost 0 allocations.
   */
  ensureTile(
    modelId: number,
    items: readonly InstanceExplodeItemInput[],
    scene: NaniteSceneTable
  ): void {
    if (this._destroyed || items.length === 0) {
      return;
    }
    if (this._tiles.has(modelId)) {
      return;
    }

    const count = items.length;
    // 1. Compute exact Float64 world AABB center per instance and average by featureLocalId
    //    so multi-material components sharing one featureId move/spin rigidly without cracks.
    const groupSum = new Map<number, [number, number, number, number]>();
    let tileCx = 0;
    let tileCy = 0;
    let tileCz = 0;
    const itemCenter = new Float64Array(count * 3);
    for (let i = 0; i < count; i++) {
      const it = items[i]!;
      const m = it.modelMatrix;
      const lc = scene.getResourceLocalCenter(it.handle.resource);
      const wx = m[0]! * lc[0] + m[4]! * lc[1] + m[8]! * lc[2] + m[12]!;
      const wy = m[1]! * lc[0] + m[5]! * lc[1] + m[9]! * lc[2] + m[13]!;
      const wz = m[2]! * lc[0] + m[6]! * lc[1] + m[10]! * lc[2] + m[14]!;
      itemCenter[i * 3] = wx;
      itemCenter[i * 3 + 1] = wy;
      itemCenter[i * 3 + 2] = wz;
      tileCx += wx;
      tileCy += wy;
      tileCz += wz;
      const g = groupSum.get(it.featureLocalId);
      if (g !== undefined) {
        g[0] += wx;
        g[1] += wy;
        g[2] += wz;
        g[3] += 1;
      } else {
        groupSum.set(it.featureLocalId, [wx, wy, wz, 1]);
      }
    }
    tileCx /= count;
    tileCy /= count;
    tileCz /= count;

    // 2. Pack compact 7 x vec4f (112 B) per instance.
    const baseAb = new ArrayBuffer(count * BASE_FLOATS_PER_INSTANCE * 4);
    const baseF = new Float32Array(baseAb);
    const baseW = new Uint32Array(baseAb);
    const activeIdxCpu = new Uint32Array(new ArrayBuffer(count * 4));
    const handles: NaniteInstanceHandle[] = new Array(count);
    const hi: [number, number, number, number] = [0, 0, 0, 0];
    const lo: [number, number, number, number] = [0, 0, 0, 0];

    for (let i = 0; i < count; i++) {
      const it = items[i]!;
      const m = it.modelMatrix;
      handles[i] = it.handle;
      activeIdxCpu[i] = scene.getInstanceActiveIndex(it.handle) >>> 0;

      encodePositionHighLow(m[12]!, m[13]!, m[14]!, hi, lo);
      const sx = Math.hypot(m[0]!, m[1]!, m[2]!);
      const sy = Math.hypot(m[4]!, m[5]!, m[6]!);
      const sz = Math.hypot(m[8]!, m[9]!, m[10]!);
      const minScale = Math.min(sx, sy, sz);
      const maxScale = Math.max(sx, sy, sz);

      const g = groupSum.get(it.featureLocalId);
      const gx = g !== undefined ? g[0] / g[3] : itemCenter[i * 3]!;
      const gy = g !== undefined ? g[1] / g[3] : itemCenter[i * 3 + 1]!;
      const gz = g !== undefined ? g[2] / g[3] : itemCenter[i * 3 + 2]!;

      const o = i * BASE_FLOATS_PER_INSTANCE;
      // [0]: baseAnchorHigh.xyz, instanceId
      baseF[o] = hi[0];
      baseF[o + 1] = hi[1];
      baseF[o + 2] = hi[2];
      baseW[o + 3] = it.handle.instanceId >>> 0;
      // [1]: baseAnchorLow.xyz, maxScale
      baseF[o + 4] = lo[0];
      baseF[o + 5] = lo[1];
      baseF[o + 6] = lo[2];
      baseF[o + 7] = maxScale;
      // [2]: baseCol0.xyz, minScale
      baseF[o + 8] = m[0]!;
      baseF[o + 9] = m[1]!;
      baseF[o + 10] = m[2]!;
      baseF[o + 11] = minScale;
      // [3]: baseCol1.xyz, featureSeed
      baseF[o + 12] = m[4]!;
      baseF[o + 13] = m[5]!;
      baseF[o + 14] = m[6]!;
      baseW[o + 15] = (it.featureLocalId + 1) >>> 0;
      // [4]: baseCol2.xyz, 0
      baseF[o + 16] = m[8]!;
      baseF[o + 17] = m[9]!;
      baseF[o + 18] = m[10]!;
      baseF[o + 19] = 0;
      // [5]: groupCenterMinusTileOrigin.xyz, 0
      baseF[o + 20] = gx - tileCx;
      baseF[o + 21] = gy - tileCy;
      baseF[o + 22] = gz - tileCz;
      baseF[o + 23] = 0;
      // [6]: baseAnchorMinusGroupCenter.xyz, 0
      baseF[o + 24] = m[12]! - gx;
      baseF[o + 25] = m[13]! - gy;
      baseF[o + 26] = m[14]! - gz;
      baseF[o + 27] = 0;
    }

    const baseRes = this._manager.tryCreateBacking({
      label: `nanite inst explode base m${modelId}`,
      size: baseAb.byteLength,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in baseRes) {
      throw new RangeError(`NaniteInstanceExplodePass base buffer rejected: ${baseRes.reason}`, {
        cause: baseRes,
      });
    }
    const activeRes = this._manager.tryCreateBacking({
      label: `nanite inst explode active m${modelId}`,
      size: Math.max(16, activeIdxCpu.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in activeRes) {
      this._manager.releaseBacking(baseRes);
      throw new RangeError(`NaniteInstanceExplodePass active buffer rejected: ${activeRes.reason}`, {
        cause: activeRes,
      });
    }
    const uniRes = this._manager.tryCreateBacking({
      label: `nanite inst explode uniform m${modelId}`,
      size: UNIFORM_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    if ('reason' in uniRes) {
      this._manager.releaseBacking(activeRes);
      this._manager.releaseBacking(baseRes);
      throw new RangeError(`NaniteInstanceExplodePass uniform rejected: ${uniRes.reason}`, {
        cause: uniRes,
      });
    }

    const queue = this._backend.device.queue;
    queue.writeBuffer(baseRes.resource.resource!, 0, baseAb);
    queue.writeBuffer(activeRes.resource.resource!, 0, activeIdxCpu);

    const uniformBytes = new ArrayBuffer(UNIFORM_DATA_WORDS * 4);
    this._tiles.set(modelId, {
      modelId,
      handles,
      tileOriginEcef: [tileCx, tileCy, tileCz],
      baseDataBacking: baseRes,
      activeIdxBacking: activeRes,
      activeIdxCpu,
      uniformBacking: uniRes,
      uniformBytes,
      uniformWords: new Uint32Array(uniformBytes),
      uniformFloats: new Float32Array(uniformBytes),
      lastActiveRevision: scene.activeInstanceRevision,
      lastBindingRevision: -1,
      lastInstanceWriteSerial: -1,
      lastTransformBase: -1,
      lastParamsSignature: '',
      cachedBindGroup: undefined,
      cachedCullBuf: undefined,
      cachedInstBuf: undefined,
      cachedLinBuf: undefined,
    });
    this._totalExplodingInstances += count;
    scene.setGpuExplodeTransformCount(this._totalExplodingInstances);
  }

  removeTile(modelId: number, scene: NaniteSceneTable): boolean {
    const state = this._tiles.get(modelId);
    if (state === undefined) {
      return false;
    }
    this._tiles.delete(modelId);
    this._totalExplodingInstances = Math.max(0, this._totalExplodingInstances - state.handles.length);
    this._manager.releaseBacking(state.baseDataBacking);
    this._manager.releaseBacking(state.activeIdxBacking);
    this._manager.releaseBacking(state.uniformBacking);
    scene.setGpuExplodeTransformCount(this._totalExplodingInstances);
    if (this._tiles.size === 0) {
      scene.restoreStaticInstanceBuffers();
    }
    return true;
  }

  clearAll(scene: NaniteSceneTable): boolean {
    if (this._tiles.size === 0) {
      return false;
    }
    for (const state of this._tiles.values()) {
      this._manager.releaseBacking(state.baseDataBacking);
      this._manager.releaseBacking(state.activeIdxBacking);
      this._manager.releaseBacking(state.uniformBacking);
    }
    this._tiles.clear();
    this._totalExplodingInstances = 0;
    scene.setGpuExplodeTransformCount(0);
    scene.restoreStaticInstanceBuffers();
    return true;
  }

  /**
   * Dispatch GPU compute instance explode right after CPU scene flush and right before
   * `NaniteTransformUpdater`. Returns true if any tile dispatched new exploded transforms.
   */
  encode(
    encoder: GPUCommandEncoder,
    scene: NaniteSceneTable,
    explode: NormalizedModelExplodeOptions | undefined,
    originEcef: readonly [number, number, number],
    upEcef: readonly [number, number, number],
    layerScale: number
  ): boolean {
    if (this._destroyed || this._tiles.size === 0 || explode === undefined || !explode.enabled) {
      return false;
    }
    const modeIdx = explodeModeIndex(explode.mode);
    const effOrigin = explode.origin ?? originEcef;
    const safeLayer = Math.max(0.5, layerScale);
    const paramsSig = `${modeIdx}|${explode.progress}|${explode.radius}|${explode.spin}|${explode.scale}|${effOrigin[0]}|${effOrigin[1]}|${effOrigin[2]}|${upEcef[0]}|${upEcef[1]}|${upEcef[2]}|${safeLayer}`;

    const cullBuf = scene.instanceCullsBuffer;
    const instBuf = scene.instancesBuffer;
    const linBuf = scene.linearTransformsBuffer;
    const activeRev = scene.activeInstanceRevision;
    const bindingRev = scene.bindingRevision;
    const writeSerial = scene.instanceDataWriteSerial;
    const queue = this._backend.device.queue;

    let cursorSlot = scene.gpuExplodeTransformBase;
    let anyDispatched = false;
    let pass: GPUComputePassEncoder | undefined;

    for (const state of this._tiles.values()) {
      const tileBaseSlot = cursorSlot;
      cursorSlot += state.handles.length;

      const activeChanged = state.lastActiveRevision !== activeRev;
      if (activeChanged) {
        const arr = state.activeIdxCpu;
        for (let i = 0; i < state.handles.length; i++) {
          arr[i] = scene.getInstanceActiveIndex(state.handles[i]!) >>> 0;
        }
        queue.writeBuffer(state.activeIdxBacking.resource.resource!, 0, arr);
        state.lastActiveRevision = activeRev;
      }

      const needsDispatch =
        activeChanged ||
        state.lastParamsSignature !== paramsSig ||
        state.lastTransformBase !== tileBaseSlot ||
        state.lastBindingRevision !== bindingRev ||
        state.lastInstanceWriteSerial !== writeSerial;
      if (!needsDispatch) {
        continue;
      }

      const w = state.uniformWords;
      const f = state.uniformFloats;
      w[0] = state.handles.length >>> 0;
      w[1] = tileBaseSlot >>> 0;
      w[2] = modeIdx >>> 0;
      w[3] = (state.modelId * 747796405 + 2891336453) >>> 0;
      f[4] = explode.progress;
      f[5] = explode.radius;
      f[6] = explode.spin;
      f[7] = explode.scale;
      f[8] = state.tileOriginEcef[0] - effOrigin[0];
      f[9] = state.tileOriginEcef[1] - effOrigin[1];
      f[10] = state.tileOriginEcef[2] - effOrigin[2];
      f[11] = safeLayer;
      f[12] = upEcef[0];
      f[13] = upEcef[1];
      f[14] = upEcef[2];
      f[15] = 0;
      queue.writeBuffer(state.uniformBacking.resource.resource!, 0, state.uniformBytes);

      if (
        state.cachedBindGroup === undefined ||
        state.cachedCullBuf !== cullBuf ||
        state.cachedInstBuf !== instBuf ||
        state.cachedLinBuf !== linBuf
      ) {
        state.cachedBindGroup = this._backend.device.createBindGroup({
          label: `nanite.instExplode.bg.m${state.modelId}`,
          layout: this._layout.layout,
          entries: [
            { binding: 0, resource: { buffer: state.uniformBacking.resource.resource! } },
            { binding: 1, resource: { buffer: state.baseDataBacking.resource.resource! } },
            { binding: 2, resource: { buffer: state.activeIdxBacking.resource.resource! } },
            { binding: 3, resource: { buffer: cullBuf } },
            { binding: 4, resource: { buffer: instBuf } },
            { binding: 5, resource: { buffer: linBuf } },
          ],
        });
        state.cachedCullBuf = cullBuf;
        state.cachedInstBuf = instBuf;
        state.cachedLinBuf = linBuf;
      }

      if (pass === undefined) {
        pass = encoder.beginComputePass({ label: 'nanite.instExplode' });
        pass.setPipeline(this._pipeline.pipeline!);
      }
      pass.setBindGroup(0, state.cachedBindGroup);
      pass.dispatchWorkgroups(Math.ceil(state.handles.length / 64));

      state.lastParamsSignature = paramsSig;
      state.lastTransformBase = tileBaseSlot;
      state.lastBindingRevision = bindingRev;
      state.lastInstanceWriteSerial = writeSerial;
      anyDispatched = true;
    }

    if (pass !== undefined) {
      pass.end();
    }
    return anyDispatched;
  }

  destroy(): void {
    if (this._destroyed) {
      return;
    }
    this._destroyed = true;
    for (const state of this._tiles.values()) {
      this._manager.releaseBacking(state.baseDataBacking);
      this._manager.releaseBacking(state.activeIdxBacking);
      this._manager.releaseBacking(state.uniformBacking);
    }
    this._tiles.clear();
    this._totalExplodingInstances = 0;
    this._backend.pipelineCompiler.release(this._pipeline);
    this._backend.shaderCompiler.release(this._module);
  }
}
